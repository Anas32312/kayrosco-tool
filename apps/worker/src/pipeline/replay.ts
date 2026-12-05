/**
 * Dead-letter queue. A job that has used all its attempts stays in the queue's failed
 * set (for 14 days) with its error. Replay puts those jobs back to be tried again,
 * which is safe because every pipeline step is idempotent and the raw payload is still
 * in object storage.
 */
import type { Queue } from 'bullmq';

export interface DeadLetter {
  id: string;
  name: string;
  failedReason: string;
  attemptsMade: number;
  failedAt?: number;
  data: unknown;
}

export async function listDeadLetters(queue: Queue, limit = 100): Promise<DeadLetter[]> {
  const jobs = await queue.getFailed(0, Math.max(0, limit - 1));
  return jobs.map((job) => ({
    id: job.id ?? '',
    name: job.name,
    failedReason: job.failedReason ?? '',
    attemptsMade: job.attemptsMade,
    ...(job.finishedOn && { failedAt: job.finishedOn }),
    data: job.data as unknown,
  }));
}

/** Retries failed jobs. Returns how many were put back. */
export async function replayDeadLetters(queue: Queue, options: { limit?: number; jobId?: string } = {}): Promise<number> {
  if (options.jobId) {
    const job = await queue.getJob(options.jobId);
    if (!job || !(await job.isFailed())) return 0;
    await job.retry('failed');
    return 1;
  }
  const jobs = await queue.getFailed(0, Math.max(0, (options.limit ?? 1000) - 1));
  let replayed = 0;
  for (const job of jobs) {
    await job.retry('failed');
    replayed++;
  }
  return replayed;
}
