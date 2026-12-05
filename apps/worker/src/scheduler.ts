/**
 * Scheduler: turns watch targets and schedules into jobs. Runs once a minute. It writes
 * jobs to the queue; workers pull them.
 */
import type { Capability } from '@hub/connectors';
import { dataTypeFor, intervalMinutes, nextRunAt, type Source, type WatchTargetKind } from '@hub/core';
import { and, asc, eq, isNull, lte, or, sql, places, tenants, watchTargets, withTenant, type Db } from '@hub/db';
import { PRIORITY, type JobQueue } from './queue.js';

export interface SchedulerDeps {
  db: Db;
  queue: JobQueue;
  now: () => Date;
  /** 0..1, for jitter. */
  random: () => number;
}

/** Targets looked at per tenant per tick. The rest wait one minute. */
const BATCH = 500;

/** Every tenant id. The only thing the scheduler can see before choosing a tenant. */
export async function tenantIds(db: Db): Promise<string[]> {
  const res = await db.execute<{ id: string }>(sql`select scheduler_tenant_ids() as id`);
  return res.rows.map((r) => r.id);
}

/**
 * What a target asks a connector to do; null when there is nothing to collect on a schedule.
 * A Google place cannot be collected into storage (only its id may be kept), so place
 * targets on Google produce no jobs: their facts and reviews are fetched live for display.
 */
export function capabilityFor(kind: WatchTargetKind, source: Source): Capability | null {
  switch (kind) {
    case 'hashtag':
      return 'search_hashtag';
    case 'keyword':
      return 'search_keyword';
    case 'account':
      return 'account_feed';
    case 'site':
      return 'site_articles';
    case 'place':
      return source === 'google_places' ? null : 'reviews';
  }
}

export interface TickResult {
  tenants: number;
  enqueued: number;
  /** Due targets that had nothing to collect or were already queued for this slot. */
  skipped: number;
}

export async function runSchedulerTick(deps: SchedulerDeps): Promise<TickResult> {
  const result: TickResult = { tenants: 0, enqueued: 0, skipped: 0 };
  for (const tenantId of await tenantIds(deps.db)) {
    result.tenants++;
    await withTenant(deps.db, tenantId, async (tx) => {
      const now = deps.now();
      const [tenant] = await tx.select({ settings: tenants.settings }).from(tenants).where(eq(tenants.id, tenantId));
      // Locked rows are skipped, so two scheduler processes never queue the same target twice.
      const due = await tx
        .select({
          id: watchTargets.id,
          kind: watchTargets.kind,
          source: watchTargets.source,
          city: watchTargets.city,
          schedule: watchTargets.schedule,
          nextRunAt: watchTargets.nextRunAt,
          placeCity: places.city,
        })
        .from(watchTargets)
        .leftJoin(places, eq(places.id, watchTargets.placeId))
        .where(and(eq(watchTargets.active, true), or(isNull(watchTargets.nextRunAt), lte(watchTargets.nextRunAt, now))))
        .orderBy(sql`${watchTargets.nextRunAt} asc nulls first`, asc(watchTargets.id))
        .limit(BATCH)
        .for('update', { of: watchTargets, skipLocked: true });

      for (const target of due) {
        const minutes = intervalMinutes({
          dataType: dataTypeFor(target.kind, target.source),
          at: now,
          settings: tenant?.settings,
          city: target.city ?? target.placeCity,
          override: target.schedule,
        });
        if (capabilityFor(target.kind, target.source) === null) {
          result.skipped++;
        } else {
          // The slot is part of the job id: queuing the same slot again is a no-op.
          const slot = (target.nextRunAt ?? now).getTime();
          const added = await deps.queue.enqueueCollect(
            { tenantId, targetId: target.id, reason: 'schedule' },
            { jobId: `collect-${target.id}-${slot}`, priority: PRIORITY.scheduled },
          );
          if (added) result.enqueued++;
          else result.skipped++;
        }
        // Counted from now, not from the missed slot: after downtime a target runs once, not once per missed slot.
        await tx
          .update(watchTargets)
          .set({ nextRunAt: nextRunAt(now, minutes, deps.random()) })
          .where(eq(watchTargets.id, target.id));
      }
    });
  }
  return result;
}

/**
 * "Run now": queue the same job with high priority. The regular schedule is untouched.
 * Returns false when the target does not exist in this tenant or has nothing to collect.
 */
export async function runNow(deps: Pick<SchedulerDeps, 'db' | 'queue' | 'now'>, tenantId: string, targetId: string): Promise<boolean> {
  const target = await withTenant(deps.db, tenantId, async (tx) => {
    const [row] = await tx.select({ kind: watchTargets.kind, source: watchTargets.source }).from(watchTargets).where(eq(watchTargets.id, targetId));
    return row;
  });
  if (!target || capabilityFor(target.kind, target.source) === null) return false;
  return deps.queue.enqueueCollect(
    { tenantId, targetId, reason: 'run_now' },
    // One per second at most, so a double click queues one job.
    { jobId: `collect-${targetId}-now-${Math.floor(deps.now().getTime() / 1000)}`, priority: PRIORITY.runNow },
  );
}
