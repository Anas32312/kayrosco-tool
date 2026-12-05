import { can, connectorInfo } from '@hub/core';
import { connectors, tenants } from '@hub/db';
import { Controller, Get, Inject } from '@nestjs/common';
import { eq, sql } from '@hub/db';
import { Authenticated, CurrentUser, type AuthUser } from '../auth/decorators.js';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { Database } from '../db/database.js';

/** Days start at midnight in Albania, whatever the server's time zone. */
const TODAY = sql`(date_trunc('day', now() at time zone 'Europe/Tirane') at time zone 'Europe/Tirane')`;
const MONTH = sql`(date_trunc('month', now() at time zone 'Europe/Tirane') at time zone 'Europe/Tirane')`;

@Controller('admin/dashboard')
export class DashboardController {
  constructor(
    private readonly database: Database,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Every signed-in user sees content numbers. Money and connector health need "sources:read". */
  @Authenticated()
  @Get()
  async get(@CurrentUser() actor: AuthUser) {
    const seesSources = can(actor.role, 'sources:read');
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const content = await tx.execute<{ collected_today: number; in_review: number; published: number; published_today: number; processing: number; rejected: number; without_place: number }>(sql`
        select (count(*) filter (where created_at >= ${TODAY}))::int as collected_today,
               (count(*) filter (where status = 'in_review'))::int as in_review,
               (count(*) filter (where status = 'published'))::int as published,
               (count(*) filter (where status = 'published' and updated_at >= ${TODAY}))::int as published_today,
               (count(*) filter (where status = 'processing'))::int as processing,
               (count(*) filter (where status = 'rejected'))::int as rejected,
               (count(*) filter (where status = 'in_review' and place_id is null))::int as without_place
        from content_items`);
      const c = content.rows[0]!;

      const perDay = await tx.execute<{ day: string; items: number }>(sql`
        select to_char(d.day, 'YYYY-MM-DD') as day, coalesce(n.items, 0)::int as items
        from generate_series((now() at time zone 'Europe/Tirane')::date - 13, (now() at time zone 'Europe/Tirane')::date, interval '1 day') as d(day)
        left join (
          select (created_at at time zone 'Europe/Tirane')::date as day, count(*) as items
          from content_items where created_at >= now() - interval '15 days' group by 1
        ) n on n.day = d.day::date
        order by d.day`);

      const base = {
        collectedToday: c.collected_today,
        inReview: c.in_review,
        inReviewWithoutPlace: c.without_place,
        published: c.published,
        publishedToday: c.published_today,
        processing: c.processing,
        rejected: c.rejected,
        collectedPerDay: perDay.rows,
        paidServicesEnabled: this.config.paidServicesEnabled,
      };
      if (!seesSources) return { ...base, cost: null, connectors: null };

      const [tenant] = await tx.select({ settings: tenants.settings }).from(tenants).where(eq(tenants.id, actor.tenantId));
      const cost = await tx.execute<{ month_cents: string; today_cents: string; runs_today: number; failed_today: number }>(sql`
        select coalesce(sum(cost_cents) filter (where started_at >= ${MONTH}), 0) as month_cents,
               coalesce(sum(cost_cents) filter (where started_at >= ${TODAY}), 0) as today_cents,
               (count(*) filter (where started_at >= ${TODAY}))::int as runs_today,
               (count(*) filter (where started_at >= ${TODAY} and status = 'failed'))::int as failed_today
        from collection_runs where started_at >= now() - interval '32 days'`);
      const k = cost.rows[0]!;

      // Failing: the circuit is not closed, or the last runs (up to three) in the past day all failed.
      const health = await tx.execute<{ connector_id: string; last_error: string | null; last_failed_at: Date | null; recent_failures: number; recent_runs: number }>(sql`
        select connector_id,
               (array_agg(error order by started_at desc) filter (where status = 'failed'))[1] as last_error,
               max(started_at) filter (where status = 'failed') as last_failed_at,
               (count(*) filter (where status = 'failed'))::int as recent_failures,
               count(*)::int as recent_runs
        from (
          select *, row_number() over (partition by connector_id order by started_at desc) as n
          from collection_runs where started_at >= now() - interval '24 hours'
        ) r
        where n <= 3
        group by connector_id`);
      const healthBy = new Map(health.rows.map((h) => [h.connector_id, h]));
      const rows = await tx.select().from(connectors);
      const failing = rows.flatMap((row) => {
        const h = healthBy.get(row.id);
        const allFailed = h !== undefined && h.recent_runs > 0 && h.recent_failures === h.recent_runs;
        if (row.circuitState === 'closed' && !allFailed) return [];
        return [{ key: row.key, name: connectorInfo(row.key)?.name ?? row.key, circuitState: row.circuitState, lastError: h?.last_error ?? null, lastFailedAt: h?.last_failed_at ?? null }];
      });

      const monthlyBudgetCents = tenant?.settings.budget?.monthlyCents ?? null;
      const monthCents = Number(k.month_cents);
      return {
        ...base,
        cost: {
          monthCents,
          todayCents: Number(k.today_cents),
          monthlyBudgetCents,
          /** "warn" from 80% of the monthly budget, "exhausted" at 100%, as the router applies it. */
          level: monthlyBudgetCents === null ? 'ok' : monthCents >= monthlyBudgetCents ? 'exhausted' : monthCents >= monthlyBudgetCents * 0.8 ? 'warn' : 'ok',
        },
        connectors: { enabled: rows.filter((r) => r.enabled).length, total: rows.length, runsToday: k.runs_today, failedToday: k.failed_today, failing },
      };
    });
  }
}
