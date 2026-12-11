/**
 * What the API and the worker must agree on to queue a collection job. The worker owns
 * the queue; the API only adds "Run now" jobs to it.
 */
import type { Source, WatchTargetKind } from './domain.js';

export const COLLECT_QUEUE = 'hub-collect';
export const COLLECT_PRIORITY = { runNow: 1, scheduled: 10 } as const;

export interface CollectJobPayload {
  tenantId: string;
  targetId: string;
  reason: 'schedule' | 'run_now';
}

/**
 * Options every collection job is queued with. The router already retries and falls
 * back; the second attempt covers our own faults (database, Redis). Finished jobs are
 * kept for an hour so the same slot cannot be queued twice; failures stay a week as
 * the dead-letter queue.
 */
export const COLLECT_JOB_OPTIONS = {
  attempts: 2,
  backoff: { type: 'exponential', delay: 30_000 },
  removeOnComplete: { age: 3600, count: 5000 },
  removeOnFail: { age: 7 * 24 * 3600 },
} as const;

/** One per target per second at most, so a double click queues one job. */
export function runNowJobId(targetId: string, at: Date): string {
  return `collect-${targetId}-now-${Math.floor(at.getTime() / 1000)}`;
}

/**
 * Whether a target produces collection jobs at all. Place targets on Google do not:
 * their facts and reviews are fetched live for display and never stored.
 */
export function targetCollects(kind: WatchTargetKind, source: Source): boolean {
  return !(kind === 'place' && source === 'google_places');
}

/**
 * Meaning-based search: the API asks the worker (which holds the embedding model) to turn
 * a search phrase into a vector, and waits for the answer.
 */
export const EMBED_QUEUE = 'hub-embed';
export interface EmbedJobPayload {
  text: string;
}
/** `model` is null when embeddings are switched off in the worker. */
export type EmbedJobResult = { model: string; vector: number[] } | { model: null };
