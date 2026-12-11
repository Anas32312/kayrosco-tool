import { randomUUID } from 'node:crypto';
import { COLLECT_QUEUE } from '@hub/core';
import { ServiceUnavailableException } from '@nestjs/common';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config.js';
import { BullRunQueue } from '../src/queue/run-queue.js';

const config = (redisUrl: string | undefined): AppConfig => ({ env: 'test', databaseUrl: 'postgres://x', jwtSecret: 'x'.repeat(32), jwtTtl: '8h', port: 0, logLevel: 'silent', redisUrl, paidServicesEnabled: false, allowPrivateWebhooks: false, telegramConfigured: false, trustedProxies: [], emailConfigured: false });

describe('Run now queue', () => {
  it('says so when the API has no Redis configured, without crashing', async () => {
    await expect(new BullRunQueue(config(undefined)).runNow('t', 'x')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  /** Needs a real Redis. Skipped when REDIS_URL is not set; CI sets it. */
  describe.skipIf(!process.env.REDIS_URL)('with Redis', () => {
    const runQueue = new BullRunQueue(config(process.env.REDIS_URL));
    const redis = process.env.REDIS_URL ? new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: null }) : undefined;
    const queue = redis ? new Queue(COLLECT_QUEUE, { connection: redis }) : undefined;
    const targetId = randomUUID();

    afterAll(async () => {
      for (const job of (await queue?.getJobs(['prioritized', 'waiting'])) ?? []) if (job.data.targetId === targetId) await job.remove();
      await queue?.close();
      await redis?.quit();
      await runQueue.onModuleDestroy();
    });

    it('adds the job the worker expects, ahead of scheduled ones, once per second per target', async () => {
      const results = [await runQueue.runNow('tenant-1', targetId), await runQueue.runNow('tenant-1', targetId)];
      const jobs = ((await queue!.getJobs(['prioritized', 'waiting'])) ?? []).filter((j) => j.data.targetId === targetId);
      // Two calls can straddle a second boundary; within one second the second is a no-op.
      expect(jobs.length).toBe(results.filter(Boolean).length);
      expect(results[0]).toBe(true);
      expect(jobs[0]).toMatchObject({ name: 'collect', data: { tenantId: 'tenant-1', targetId, reason: 'run_now' }, opts: { priority: 1, attempts: 2 } });
      expect(jobs[0]!.id!.startsWith(`collect-${targetId}-now-`)).toBe(true);
    });
  });
});
