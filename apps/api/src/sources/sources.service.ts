import { CONNECTOR_CATALOGUE, DATA_TYPES, DEFAULT_SCHEDULE, MIN_INTERVAL_MINUTES, connectorInfo, type DataType, type TenantSettings } from '@hub/core';
import { collectionRuns, connectors, tenants, watchTargets, type Tx } from '@hub/db';
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { desc, eq, sql } from '@hub/db';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/decorators.js';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { Database } from '../db/database.js';

export interface SourcePatch {
  enabled?: boolean | undefined;
  dailyBudgetCents?: number | null | undefined;
  monthlyBudgetCents?: number | null | undefined;
  rateLimitPerMinute?: number | null | undefined;
}

export interface SettingsPatch {
  /** Minutes between runs per data type; null puts the default back. */
  intervals?: Partial<Record<DataType, { normalMinutes?: number | null | undefined; highSeasonMinutes?: number | null | undefined }>> | undefined;
  budget?: { dailyCents?: number | null | undefined; monthlyCents?: number | null | undefined } | undefined;
}

const RECENT_RUNS = 5;

@Injectable()
export class SourcesService {
  constructor(
    private readonly database: Database,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Every connector in the code has a row for the tenant, switched off until someone turns it on. */
  private async sync(tx: Tx, tenantId: string): Promise<void> {
    await tx
      .insert(connectors)
      .values(CONNECTOR_CATALOGUE.map((c) => ({ tenantId, key: c.id, source: c.source, tier: c.tier, enabled: false })))
      .onConflictDoNothing({ target: [connectors.tenantId, connectors.key] });
  }

  async list(actor: AuthUser) {
    return this.database.withTenant(actor.tenantId, async (tx) => {
      await this.sync(tx, actor.tenantId);
      const rows = await tx.select().from(connectors).orderBy(connectors.tier, connectors.key);

      const spend = await tx.execute<{ connector_id: string; today_cents: string; month_cents: string; runs_24h: number; failed_24h: number; items_24h: number }>(sql`
        select connector_id,
               coalesce(sum(cost_cents) filter (where started_at >= date_trunc('day', now() at time zone 'Europe/Tirane') at time zone 'Europe/Tirane'), 0) as today_cents,
               coalesce(sum(cost_cents) filter (where started_at >= date_trunc('month', now() at time zone 'Europe/Tirane') at time zone 'Europe/Tirane'), 0) as month_cents,
               (count(*) filter (where started_at >= now() - interval '24 hours'))::int as runs_24h,
               (count(*) filter (where started_at >= now() - interval '24 hours' and status = 'failed'))::int as failed_24h,
               coalesce(sum(items_found) filter (where started_at >= now() - interval '24 hours'), 0)::int as items_24h
        from collection_runs
        where started_at >= now() - interval '32 days'
        group by connector_id`);
      const spendBy = new Map(spend.rows.map((r) => [r.connector_id, r]));

      const recent = await tx.execute<{ connector_id: string; id: string; status: string; started_at: Date; finished_at: Date | null; items_found: number; cost_cents: string; error: string | null; kind: string; value: string }>(sql`
        select r.connector_id, r.id, r.status, r.started_at, r.finished_at, r.items_found, r.cost_cents, r.error, t.kind, t.value
        from (select *, row_number() over (partition by connector_id order by started_at desc) as n from collection_runs) r
        join watch_targets t on t.id = r.target_id
        where r.n <= ${RECENT_RUNS}
        order by r.started_at desc`);

      const targets = await tx.select({ source: watchTargets.source, active: sql<number>`(count(*) filter (where ${watchTargets.active}))::int`, total: sql<number>`count(*)::int` }).from(watchTargets).groupBy(watchTargets.source);
      const targetsBy = new Map(targets.map((t) => [t.source, t]));
      const [tenant] = await tx.select({ settings: tenants.settings }).from(tenants).where(eq(tenants.id, actor.tenantId));

      return {
        paidServicesEnabled: this.config.paidServicesEnabled,
        connectors: rows.map((row) => {
          const info = connectorInfo(row.key);
          const s = spendBy.get(row.id);
          const billing = info?.billing ?? 'paid';
          return {
            key: row.key,
            name: info?.name ?? row.key,
            source: row.source,
            tier: row.tier,
            billing,
            needs: info?.needs ?? null,
            /** False for a paid connector while PAID_SERVICES_ENABLED is false: it cannot run whatever "enabled" says. */
            allowed: billing === 'free' || this.config.paidServicesEnabled,
            enabled: row.enabled,
            dailyBudgetCents: row.dailyBudgetCents,
            monthlyBudgetCents: row.monthlyBudgetCents,
            rateLimitPerMinute: row.rateLimitPerMinute,
            circuitState: row.circuitState,
            circuitOpenedAt: row.circuitOpenedAt,
            score: row.score,
            spentTodayCents: Number(s?.today_cents ?? 0),
            spentMonthCents: Number(s?.month_cents ?? 0),
            runs24h: s?.runs_24h ?? 0,
            failed24h: s?.failed_24h ?? 0,
            items24h: s?.items_24h ?? 0,
            targets: targetsBy.get(row.source) ?? { source: row.source, active: 0, total: 0 },
            lastRuns: recent.rows
              .filter((r) => r.connector_id === row.id)
              .map((r) => ({ id: r.id, status: r.status, startedAt: r.started_at, finishedAt: r.finished_at, itemsFound: r.items_found, costCents: Number(r.cost_cents), error: r.error, target: `${r.kind}: ${r.value}` })),
          };
        }),
        settings: this.settingsView(tenant?.settings ?? {}),
      };
    });
  }

  private settingsView(settings: TenantSettings) {
    return {
      /** Minutes between runs per data type: the default and the tenant's own value, if any. */
      intervals: DATA_TYPES.map((dataType) => ({
        dataType,
        defaultNormalMinutes: DEFAULT_SCHEDULE[dataType].normalMinutes,
        defaultHighSeasonMinutes: DEFAULT_SCHEDULE[dataType].highSeasonMinutes,
        normalMinutes: settings.intervals?.[dataType]?.normalMinutes ?? null,
        highSeasonMinutes: settings.intervals?.[dataType]?.highSeasonMinutes ?? null,
      })),
      budget: { dailyCents: settings.budget?.dailyCents ?? null, monthlyCents: settings.budget?.monthlyCents ?? null },
      cityWeights: settings.cityWeights ?? {},
    };
  }

  async update(actor: AuthUser, key: string, patch: SourcePatch, ip: string | undefined) {
    const info = connectorInfo(key);
    if (!info) throw new NotFoundException('Unknown connector');
    // Zero spend: a paid connector cannot be switched on from the panel while the global flag is off.
    if (patch.enabled === true && info.billing === 'paid' && !this.config.paidServicesEnabled) {
      throw new ConflictException(`PAID_SERVICES_ENABLED is false: refused to enable the paid connector ${info.id}. Nothing was changed and nothing was spent.`);
    }
    return this.database.withTenant(actor.tenantId, async (tx) => {
      await this.sync(tx, actor.tenantId);
      const [before] = await tx.select().from(connectors).where(eq(connectors.key, key)).for('update');
      if (!before) throw new NotFoundException('Unknown connector');
      const [after] = await tx
        .update(connectors)
        .set({
          ...(patch.enabled !== undefined && { enabled: patch.enabled }),
          ...(patch.dailyBudgetCents !== undefined && { dailyBudgetCents: patch.dailyBudgetCents }),
          ...(patch.monthlyBudgetCents !== undefined && { monthlyBudgetCents: patch.monthlyBudgetCents }),
          ...(patch.rateLimitPerMinute !== undefined && { rateLimitPerMinute: patch.rateLimitPerMinute }),
        })
        .where(eq(connectors.id, before.id))
        .returning();
      const view = (r: typeof before) => ({ key: r.key, enabled: r.enabled, dailyBudgetCents: r.dailyBudgetCents, monthlyBudgetCents: r.monthlyBudgetCents, rateLimitPerMinute: r.rateLimitPerMinute });
      await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'source.update', entity: 'connector', entityId: key, before: view(before), after: view(after!) });
      return view(after!);
    });
  }

  /** Frequency per data type and the tenant's money caps. Other settings are left as they are. */
  async updateSettings(actor: AuthUser, patch: SettingsPatch, ip: string | undefined) {
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const [row] = await tx.select({ settings: tenants.settings }).from(tenants).where(eq(tenants.id, actor.tenantId)).for('update');
      if (!row) throw new NotFoundException('Tenant not found');
      const before = row.settings;
      const next: TenantSettings = structuredClone(before);

      for (const [dataType, rule] of Object.entries(patch.intervals ?? {}) as [DataType, { normalMinutes?: number | null; highSeasonMinutes?: number | null }][]) {
        const current = { ...next.intervals?.[dataType] };
        for (const field of ['normalMinutes', 'highSeasonMinutes'] as const) {
          const value = rule[field];
          if (value === undefined) continue;
          if (value === null) delete current[field];
          else if (value < MIN_INTERVAL_MINUTES) throw new BadRequestException(`The shortest interval is ${MIN_INTERVAL_MINUTES} minutes`);
          else current[field] = value;
        }
        next.intervals = { ...next.intervals };
        if (Object.keys(current).length) next.intervals[dataType] = current;
        else delete next.intervals[dataType];
      }
      if (patch.budget) {
        const budget = { ...next.budget };
        for (const field of ['dailyCents', 'monthlyCents'] as const) {
          const value = patch.budget[field];
          if (value === undefined) continue;
          if (value === null) delete budget[field];
          else budget[field] = value;
        }
        next.budget = budget;
      }

      await tx.update(tenants).set({ settings: next }).where(eq(tenants.id, actor.tenantId));
      await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'settings.update', entity: 'tenant', entityId: actor.tenantId, before, after: next });
      return this.settingsView(next);
    });
  }

  /** The last runs of one connector, newest first. */
  async runs(actor: AuthUser, key: string, limit: number) {
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const [row] = await tx.select({ id: connectors.id }).from(connectors).where(eq(connectors.key, key));
      if (!row) return [];
      return tx
        .select({ id: collectionRuns.id, status: collectionRuns.status, startedAt: collectionRuns.startedAt, finishedAt: collectionRuns.finishedAt, itemsFound: collectionRuns.itemsFound, itemsNew: collectionRuns.itemsNew, costCents: collectionRuns.costCents, quotaUnits: collectionRuns.quotaUnits, error: collectionRuns.error, targetKind: watchTargets.kind, targetValue: watchTargets.value })
        .from(collectionRuns)
        .innerJoin(watchTargets, eq(watchTargets.id, collectionRuns.targetId))
        .where(eq(collectionRuns.connectorId, row.id))
        .orderBy(desc(collectionRuns.startedAt))
        .limit(limit);
    });
  }
}
