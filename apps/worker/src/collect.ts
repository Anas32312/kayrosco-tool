/**
 * One collection job: load the target, let the router pick and run a connector, hand
 * every item to the pipeline queue, then record the run, the cursor and connector health.
 *
 * No database transaction is held open while a provider is being called.
 */
import {
  BudgetTracker,
  EMPTY_STATS,
  SCORE_WINDOW_MS,
  SmartRouter,
  connectorScope,
  scoreConnector,
  tenantScope,
  type BudgetLevel,
  type CollectionJob,
  type Connector,
  type ConnectorStats,
  type Cursor,
  type RouterStore,
  type RunRecord,
  type Sleep,
} from '@hub/connectors';
import type { SpendPolicy } from '@hub/core';
import { and, eq, sql, collectionRuns, connectors as connectorRows, cursors, places, tenants, watchTargets, withTenant, type Db, type Tx } from '@hub/db';
import type { Metrics } from './metrics.js';
import type { CollectPayload, JobQueue } from './queue.js';
import { saveState, type SharedRouterState, type StateStorage } from './router-state.js';
import { rawKey, type RawStore } from './pipeline/raw-store.js';
import { capabilityFor } from './scheduler.js';

export interface CollectDeps {
  db: Db;
  queue: JobQueue;
  /** Where provider payloads are stored before anything parses them. */
  raw: RawStore;
  connectors: Connector[];
  shared: SharedRouterState;
  storage?: StateStorage;
  /** Keeps router state in step with other worker processes. */
  sync?: { pull(): Promise<void>; push(): Promise<void> };
  metrics?: Metrics;
  now: () => number;
  sleep?: Sleep;
  random?: () => number;
  /** PAID_SERVICES_ENABLED. Default: refuse anything that costs money. */
  spend?: SpendPolicy;
  /** Items asked for per run. */
  maxItems: number;
  /** Whether a connector seen for the first time starts switched on for the tenant. */
  enableNewConnectors: boolean;
}

export type CollectOutcome =
  | { status: 'skipped'; reason: 'target_gone' | 'target_inactive' | 'nothing_to_collect' }
  | {
      status: 'succeeded' | 'failed';
      connectorId?: string;
      items: number;
      costCents: number;
      attempts: number;
      /** "warn" at 80% of the tenant budget, "exhausted" at 100%. */
      tenantBudget: BudgetLevel;
      excluded: { connectorId: string; reason: string }[];
    };

const iso = (ms: number) => new Date(ms).toISOString();

/** Make sure the tenant has a row for every connector this process can run. */
async function syncConnectorRows(tx: Tx, tenantId: string, registry: Connector[], enableNew: boolean) {
  for (const c of registry) {
    await tx
      .insert(connectorRows)
      .values({ tenantId, key: c.id, source: c.source, tier: c.tier, enabled: enableNew })
      .onConflictDoNothing({ target: [connectorRows.tenantId, connectorRows.key] });
  }
  return tx.select().from(connectorRows);
}

async function statsFor(tx: Tx, connectorRowId: string, sinceMs: number): Promise<ConnectorStats> {
  const res = await tx.execute<{ runs: number; successes: number; items: number; cost: number; latency: number }>(sql`
    select count(*)::int as runs,
           count(*) filter (where status = 'succeeded')::int as successes,
           coalesce(sum(items_found), 0)::int as items,
           coalesce(sum(cost_cents), 0)::float8 as cost,
           coalesce(sum(extract(epoch from (finished_at - started_at)) * 1000), 0)::float8 as latency
    from collection_runs
    where connector_id = ${connectorRowId} and started_at >= ${iso(sinceMs)}::timestamptz`);
  const r = res.rows[0];
  if (!r) return EMPTY_STATS;
  // Quality feedback arrives with the pipeline (M4); until then it stays neutral.
  return { ...EMPTY_STATS, runs: r.runs, successes: r.successes, items: r.items, costCents: r.cost, latencyMsTotal: r.latency };
}

export async function processCollectJob(deps: CollectDeps, payload: CollectPayload): Promise<CollectOutcome> {
  const { tenantId, targetId } = payload;
  const startedAt = deps.now();

  // ---- 1. Load everything the router needs, in one short transaction.
  const loaded = await withTenant(deps.db, tenantId, async (tx) => {
    const [target] = await tx
      .select({
        id: watchTargets.id,
        kind: watchTargets.kind,
        source: watchTargets.source,
        value: watchTargets.value,
        active: watchTargets.active,
        googlePlaceId: places.googlePlaceId,
      })
      .from(watchTargets)
      .leftJoin(places, eq(places.id, watchTargets.placeId))
      .where(eq(watchTargets.id, targetId));
    if (!target) return undefined;

    const [tenant] = await tx.select({ settings: tenants.settings }).from(tenants).where(eq(tenants.id, tenantId));
    const rows = await syncConnectorRows(tx, tenantId, deps.connectors, deps.enableNewConnectors);
    const cursorRows = await tx.select().from(cursors).where(eq(cursors.targetId, targetId));

    // Spend comes from the recorded runs, so budgets survive restarts and hold across processes.
    const day = new Date(startedAt);
    const dayStart = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate());
    const monthStart = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), 1);
    const spend = await tx.execute<{ connector_id: string; daily: number; monthly: number }>(sql`
      select connector_id,
             coalesce(sum(cost_cents) filter (where started_at >= ${iso(dayStart)}::timestamptz), 0)::float8 as daily,
             coalesce(sum(cost_cents), 0)::float8 as monthly
      from collection_runs
      where started_at >= ${iso(monthStart)}::timestamptz
      group by connector_id`);
    return { target, settings: tenant?.settings ?? {}, rows, cursorRows, spend: spend.rows };
  });

  if (!loaded) return { status: 'skipped', reason: 'target_gone' };
  const { target, settings, rows } = loaded;
  // A paused target is not collected on schedule, but "Run now" still works on it.
  if (!target.active && payload.reason === 'schedule') return { status: 'skipped', reason: 'target_inactive' };
  const capability = capabilityFor(target.kind, target.source);
  if (!capability) return { status: 'skipped', reason: 'nothing_to_collect' };

  const rowByKey = new Map(rows.map((r) => [r.key, r]));
  const rowId = (connectorId: string) => rowByKey.get(connectorId)?.id;

  // ---- 2. Budgets for this tenant, rebuilt from recorded spend.
  const budgets = new BudgetTracker(deps.now);
  budgets.setCaps(tenantScope(tenantId), { dailyCents: settings.budget?.dailyCents, monthlyCents: settings.budget?.monthlyCents });
  let tenantDaily = 0;
  let tenantMonthly = 0;
  const keyById = new Map(rows.map((r) => [r.id, r.key]));
  for (const s of loaded.spend) {
    tenantDaily += s.daily;
    tenantMonthly += s.monthly;
    const key = keyById.get(s.connector_id);
    if (key) budgets.setUsage(connectorScope(key, tenantId), { dailyCents: s.daily, monthlyCents: s.monthly });
  }
  budgets.setUsage(tenantScope(tenantId), { dailyCents: tenantDaily, monthlyCents: tenantMonthly });
  for (const row of rows) {
    budgets.setCaps(connectorScope(row.key, tenantId), {
      dailyCents: row.dailyBudgetCents ?? undefined,
      monthlyCents: row.monthlyBudgetCents ?? undefined,
    });
  }

  // What other worker processes have used and learned since our last job.
  await deps.sync?.pull();

  // The operator's rate limit from the panel. Limiters are shared by every tenant in
  // this process (one API key, one IP), so in v1 the last tenant's setting applies.
  for (const row of rowByKey.values()) deps.shared.limiters.setCeiling(row.key, row.rateLimitPerMinute ?? undefined);

  // ---- 3. Route and run. Runs are buffered and written in step 4.
  const recorded: RunRecord[] = [];
  const store: RouterStore = {
    recordRun: (run) => void recorded.push(run),
    recordQuality: () => {},
    stats: (connectorId, since) => {
      const id = rowId(connectorId);
      return id ? withTenant(deps.db, tenantId, (tx) => statsFor(tx, id, since)) : EMPTY_STATS;
    },
  };
  const router = new SmartRouter({
    connectors: deps.connectors,
    breakers: deps.shared.breakers,
    limiters: deps.shared.limiters,
    quotas: deps.shared.quotas,
    budgets,
    store,
    // Switched on per tenant from the panel. Unknown connectors are off.
    isEnabled: (connectorId) => rowByKey.get(connectorId)?.enabled === true,
    now: deps.now,
    ...(deps.spend && { spend: deps.spend }),
    ...(deps.sleep && { sleep: deps.sleep }),
    ...(deps.random && { random: deps.random }),
  });

  const job: CollectionJob = {
    tenantId,
    targetId,
    source: target.source,
    capability,
    query: target.kind === 'place' ? (target.googlePlaceId ?? target.value) : target.value,
    maxItems: deps.maxItems,
    region: 'AL',
  };
  const cursorByRow = new Map(loaded.cursorRows.map((c) => [c.connectorId, c]));
  const connectorById = new Map(deps.connectors.map((c) => [c.id, c]));

  const result = await router.run(job, {
    cursorFor: (connectorId): Cursor | undefined => {
      const row = cursorByRow.get(rowId(connectorId) ?? '');
      if (!row) return undefined;
      return {
        ...(row.lastSeenId && { lastSeenId: row.lastSeenId }),
        ...(row.lastSeenAt && { lastSeenAt: row.lastSeenAt.toISOString() }),
      };
    },
    onItem: async (item, connector) => {
      // Terms allow keeping only the id (Google Places): nothing is stored or processed.
      if (connector.retention.store === 'id_only') return;
      // Store raw first, parse second. The queue carries the pointer, not the payload.
      const key = rawKey({ tenantId, source: connector.source, externalId: item.externalId });
      await deps.raw.put(key, item.payload);
      await deps.queue.enqueueIngest({
        tenantId,
        targetId,
        connectorId: connector.id,
        source: connector.source,
        externalId: item.externalId,
        ...(item.publishedAt && { publishedAt: item.publishedAt }),
        retention: connector.retention.store,
        rawKey: key,
        collectedAt: iso(deps.now()),
      });
    },
  });

  // ---- 4. Record what happened.
  const finishedAt = deps.now();
  await withTenant(deps.db, tenantId, async (tx) => {
    for (const run of recorded) {
      const connectorRowId = rowId(run.connectorId);
      if (!connectorRowId) continue;
      await tx.insert(collectionRuns).values({
        tenantId,
        targetId,
        connectorId: connectorRowId,
        status: run.ok ? 'succeeded' : 'failed',
        startedAt: new Date(run.at - run.latencyMs),
        finishedAt: new Date(run.at),
        itemsFound: run.items,
        // New relative to the cursor. The pipeline's dedupe has the final word (M4).
        itemsNew: run.ok ? run.items : 0,
        costCents: run.costCents.toFixed(4),
        error: run.error ?? null,
      });
    }

    if (result.ok && result.connectorId) {
      const connectorRowId = rowId(result.connectorId);
      if (connectorRowId && result.nextCursor) {
        const values = {
          lastSeenId: result.nextCursor.lastSeenId ?? null,
          lastSeenAt: result.nextCursor.lastSeenAt ? new Date(result.nextCursor.lastSeenAt) : null,
          updatedAt: new Date(finishedAt),
        };
        await tx
          .insert(cursors)
          .values({ tenantId, targetId, connectorId: connectorRowId, ...values })
          .onConflictDoUpdate({ target: [cursors.targetId, cursors.connectorId], set: values });
      }
      await tx.update(watchTargets).set({ lastRunAt: new Date(finishedAt) }).where(eq(watchTargets.id, targetId));
    }

    // Health and score of every connector that was tried, for the Sources screen.
    for (const connectorId of new Set(recorded.map((r) => r.connectorId))) {
      const connectorRowId = rowId(connectorId);
      const connector = connectorById.get(connectorId);
      if (!connectorRowId || !connector) continue;
      const stats = await statsFor(tx, connectorRowId, finishedAt - SCORE_WINDOW_MS);
      const patch: Partial<typeof connectorRows.$inferInsert> = {
        score: scoreConnector(stats, stats.runs ? stats.items / stats.runs : 0).total,
      };
      // Web connectors keep one circuit per site, so there is no single state to show for them.
      if (!connector.scopeKey) {
        const snapshot = deps.shared.breakers.for(connectorId).snapshot();
        patch.circuitState = deps.shared.breakers.for(connectorId).state();
        patch.circuitOpenedAt = snapshot.openedAt === null ? null : new Date(snapshot.openedAt);
      }
      await tx.update(connectorRows).set(patch).where(and(eq(connectorRows.id, connectorRowId)));
    }
  });

  if (deps.storage) await saveState(deps.shared, deps.storage);
  await deps.sync?.push();

  const tenantBudget = budgets.level(tenantScope(tenantId));
  for (const a of result.attempts) {
    const run = recorded.find((r) => r.connectorId === a.connectorId && r.ok === a.ok && r.items === a.items);
    deps.metrics?.attempt(a.connectorId, a.ok, a.items, run?.costCents ?? 0, a.errorKind);
  }
  deps.metrics?.job(result.ok ? 'succeeded' : 'failed');
  deps.metrics?.budgetLevel(tenantId, tenantBudget);

  return {
    status: result.ok ? 'succeeded' : 'failed',
    ...(result.connectorId && { connectorId: result.connectorId }),
    items: result.items,
    costCents: result.cost.cents,
    attempts: result.attempts.length,
    tenantBudget,
    excluded: result.plan.excluded,
  };
}
