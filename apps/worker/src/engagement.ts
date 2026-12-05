/**
 * Engagement refresh: a separate, lighter job that re-reads counts (views, likes,
 * comments) for items already stored. It collects nothing new.
 *
 * Only items under 30 days old are refreshed: every 3 days, daily in high season.
 */
import { isTierAllowed, toConnectorError, type Connector, type EngagementCounts, type Money } from '@hub/connectors';
import { ENGAGEMENT_MAX_AGE_DAYS, ZERO_SPEND, intervalMinutes, type Source, type SpendPolicy } from '@hub/core';
import { and, eq, gt, inArray, isNull, lte, or, sql, contentItems, engagementSnapshots, tenants, withTenant, type Db } from '@hub/db';
import type { Metrics } from './metrics.js';
import type { SharedRouterState } from './router-state.js';
import { tenantIds } from './scheduler.js';

export interface EngagementDeps {
  db: Db;
  connectors: Connector[];
  shared: SharedRouterState;
  metrics?: Metrics;
  /** PAID_SERVICES_ENABLED. Default: only free connectors refresh. */
  spend?: SpendPolicy;
  now: () => number;
  /** Items refreshed per tenant per tick. */
  batchLimit?: number;
  /** Only these tenants. Default: every tenant. */
  onlyTenants?: readonly string[];
}

export interface EngagementResult {
  refreshed: number;
  /** Asked for, but the provider no longer returns them (deleted or made private). */
  missing: number;
  /** Due, but no connector could refresh them right now. */
  deferred: number;
}

export async function runEngagementTick(deps: EngagementDeps): Promise<EngagementResult> {
  const total: EngagementResult = { refreshed: 0, missing: 0, deferred: 0 };
  const limit = deps.batchLimit ?? 500;
  // The router registers these too, but this job may run before any collection job has.
  for (const c of deps.connectors) if (c.quotaLimits) deps.shared.quotas.setLimits(c.id, c.quotaLimits);

  for (const tenantId of deps.onlyTenants ?? (await tenantIds(deps.db))) {
    const now = new Date(deps.now());
    const due = await withTenant(deps.db, tenantId, async (tx) => {
      const [tenant] = await tx.select({ settings: tenants.settings }).from(tenants).where(eq(tenants.id, tenantId));
      const minutes = intervalMinutes({ dataType: 'engagement', at: now, settings: tenant?.settings });
      const refreshBefore = new Date(now.getTime() - minutes * 60_000);
      const youngerThan = new Date(now.getTime() - ENGAGEMENT_MAX_AGE_DAYS * 24 * 60 * 60_000);
      return tx
        .select({ id: contentItems.id, source: contentItems.source, externalId: contentItems.externalId })
        .from(contentItems)
        .where(
          and(
            // Rejected, unpublished and taken-down items are not refreshed.
            inArray(contentItems.status, ['processing', 'in_review', 'published']),
            gt(contentItems.publishedAt, youngerThan),
            or(isNull(contentItems.engagementRefreshedAt), lte(contentItems.engagementRefreshedAt, refreshBefore)),
          ),
        )
        .orderBy(sql`${contentItems.engagementRefreshedAt} asc nulls first`)
        .limit(limit);
    });
    if (due.length === 0) continue;

    const bySource = new Map<Source, typeof due>();
    for (const item of due) bySource.set(item.source, [...(bySource.get(item.source) ?? []), item]);

    for (const [source, items] of bySource) {
      const paidAllowed = (deps.spend ?? ZERO_SPEND).paidServicesEnabled;
      const connector = deps.connectors.find((c) => c.source === source && c.refreshEngagement && isTierAllowed(c.source, c.tier) && (paidAllowed || c.billing === 'free'));
      const breaker = connector && deps.shared.breakers.for(connector.id);
      const outOfQuota = connector?.quotaLimits?.some((l) => deps.shared.quotas.remaining(connector.id, l.bucket) <= 0);
      if (!connector?.refreshEngagement || outOfQuota || !breaker?.tryAcquire()) {
        total.deferred += items.length;
        continue;
      }

      let counts: EngagementCounts[];
      try {
        await deps.shared.limiters.for(connector.id).acquire();
        counts = await connector.refreshEngagement(
          items.map((i) => i.externalId),
          { onUsage: (cost: Money) => deps.shared.quotas.consume(connector.id, cost.quota) },
        );
        breaker.onSuccess();
        deps.shared.limiters.for(connector.id).onSuccess();
      } catch (err) {
        // Try again at the next tick; the items stay due.
        const error = toConnectorError(err);
        breaker.onFailure();
        if (error.throttles) deps.shared.limiters.for(connector.id).penalize();
        if (error.kind === 'quota_exhausted') deps.shared.quotas.markExhausted(connector.id, (connector.quotaLimits ?? []).map((l) => l.bucket));
        total.deferred += items.length;
        continue;
      }

      const byExternalId = new Map(counts.map((c) => [c.externalId, c]));
      const found = items.filter((i) => byExternalId.has(i.externalId));
      await withTenant(deps.db, tenantId, async (tx) => {
        if (found.length) {
          await tx.insert(engagementSnapshots).values(
            found.map((item) => {
              const c = byExternalId.get(item.externalId)!;
              return { tenantId, contentItemId: item.id, at: now, views: c.views ?? null, likes: c.likes ?? null, comments: c.comments ?? null, shares: c.shares ?? null };
            }),
          );
          // A refresh also restarts the provider's retention clock (YouTube: 30 days).
          await tx
            .update(contentItems)
            .set({ engagementRefreshedAt: now, refreshedAt: now })
            .where(inArray(contentItems.id, found.map((i) => i.id)));
        }
        const gone = items.filter((i) => !byExternalId.has(i.externalId)).map((i) => i.id);
        // Marked as checked so they do not block the queue. Their retention clock is NOT
        // restarted: the provider no longer vouches for them.
        if (gone.length) await tx.update(contentItems).set({ engagementRefreshedAt: now }).where(inArray(contentItems.id, gone));
      });
      total.refreshed += found.length;
      total.missing += items.length - found.length;
    }
  }
  deps.metrics?.engagementRefreshed(total.refreshed, total.missing);
  return total;
}
