import { createHash } from 'node:crypto';
import type { Source } from '@hub/core';
import type { RetentionRule } from '@hub/connectors';
import type { Queue } from 'bullmq';

export const QUEUES = {
  scheduler: 'hub-scheduler',
  collect: 'hub-collect',
  ingest: 'hub-ingest',
  engagement: 'hub-engagement',
} as const;

/** Lower number runs first. "Run now" jumps the queue. */
export const PRIORITY = { runNow: 1, scheduled: 10 } as const;

export interface CollectPayload {
  tenantId: string;
  targetId: string;
  reason: 'schedule' | 'run_now';
}

/** One raw item on its way into the processing pipeline (consumed from M4). */
export interface IngestPayload {
  tenantId: string;
  targetId: string;
  connectorId: string;
  source: Source;
  externalId: string;
  publishedAt?: string;
  /** What the platform's terms let us keep; the pipeline must obey it. */
  retention: RetentionRule['store'];
  payload: unknown;
  collectedAt: string;
}

/** What the scheduler and the collection job need from a queue. BullMQ in production, in memory in tests. */
export interface JobQueue {
  /** Returns false when a job with this id is already queued (the enqueue was a no-op). */
  enqueueCollect(payload: CollectPayload, options: { jobId: string; priority: number }): Promise<boolean>;
  enqueueIngest(payload: IngestPayload): Promise<void>;
}

/** Same item, same id, so a retry or fallback that delivers it twice queues it once. */
export function ingestJobId(p: Pick<IngestPayload, 'tenantId' | 'source' | 'externalId'>): string {
  // BullMQ ids may not contain ":"; external ids can be URLs, so they are hashed.
  return `ingest-${p.tenantId}-${p.source}-${createHash('sha256').update(p.externalId).digest('hex').slice(0, 32)}`;
}

export class InMemoryJobQueue implements JobQueue {
  readonly collect: { payload: CollectPayload; jobId: string; priority: number }[] = [];
  readonly ingest = new Map<string, IngestPayload>();

  async enqueueCollect(payload: CollectPayload, options: { jobId: string; priority: number }): Promise<boolean> {
    if (this.collect.some((j) => j.jobId === options.jobId)) return false;
    this.collect.push({ payload, ...options });
    return true;
  }

  async enqueueIngest(payload: IngestPayload): Promise<void> {
    const id = ingestJobId(payload);
    if (!this.ingest.has(id)) this.ingest.set(id, payload);
  }
}

export class BullJobQueue implements JobQueue {
  constructor(
    private readonly collectQueue: Queue,
    private readonly ingestQueue: Queue,
  ) {}

  async enqueueCollect(payload: CollectPayload, options: { jobId: string; priority: number }): Promise<boolean> {
    const existing = await this.collectQueue.getJob(options.jobId);
    if (existing) return false;
    await this.collectQueue.add('collect', payload, {
      jobId: options.jobId,
      priority: options.priority,
      // The router already retries and falls back; a second attempt covers our own faults (database, Redis).
      attempts: 2,
      backoff: { type: 'exponential', delay: 30_000 },
      // Kept for an hour so the same slot cannot be queued twice; failures stay for the dead-letter view.
      removeOnComplete: { age: 3600, count: 5000 },
      removeOnFail: { age: 7 * 24 * 3600 },
    });
    return true;
  }

  async enqueueIngest(payload: IngestPayload): Promise<void> {
    await this.ingestQueue.add('ingest', payload, {
      jobId: ingestJobId(payload),
      attempts: 5,
      backoff: { type: 'exponential', delay: 10_000 },
      removeOnComplete: { age: 3600, count: 10_000 },
      removeOnFail: { age: 14 * 24 * 3600 },
    });
  }
}
