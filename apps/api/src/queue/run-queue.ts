import { COLLECT_JOB_OPTIONS, COLLECT_PRIORITY, COLLECT_QUEUE, runNowJobId, type CollectJobPayload } from '@hub/core';
import { Inject, Injectable, ServiceUnavailableException, type OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { APP_CONFIG, type AppConfig } from '../config.js';

/** "Run now": puts a collection job at the front of the worker's queue. */
export abstract class RunQueue {
  /** Returns false when the same target was already queued within this second. */
  abstract runNow(tenantId: string, targetId: string): Promise<boolean>;
}

@Injectable()
export class BullRunQueue extends RunQueue implements OnModuleDestroy {
  private redis: Redis | undefined;
  private queue: Queue | undefined;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    super();
  }

  /** Connects on first use, so the API starts (and its other screens work) without Redis. */
  private open(): Queue {
    if (!this.config.redisUrl) throw new ServiceUnavailableException('Run now needs REDIS_URL to be set for the API');
    this.redis ??= new Redis(this.config.redisUrl, { maxRetriesPerRequest: 2, enableOfflineQueue: false, lazyConnect: false });
    // Without a listener an unreachable Redis would crash the process.
    this.redis.on('error', () => undefined);
    this.queue ??= new Queue(COLLECT_QUEUE, { connection: this.redis });
    this.queue.on('error', () => undefined);
    return this.queue;
  }

  async runNow(tenantId: string, targetId: string): Promise<boolean> {
    const queue = this.open();
    const payload: CollectJobPayload = { tenantId, targetId, reason: 'run_now' };
    const jobId = runNowJobId(targetId, new Date());
    try {
      if (await queue.getJob(jobId)) return false;
      await queue.add('collect', payload, { jobId, priority: COLLECT_PRIORITY.runNow, ...COLLECT_JOB_OPTIONS });
      return true;
    } catch (err) {
      throw new ServiceUnavailableException(`The job queue is not reachable: ${(err as Error).message}`);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue?.close();
    this.redis?.disconnect();
  }
}
