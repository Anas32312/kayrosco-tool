import { EMBED_QUEUE, type EmbedJobPayload, type EmbedJobResult } from '@hub/core';
import { Inject, Injectable, ServiceUnavailableException, type OnModuleDestroy } from '@nestjs/common';
import { Queue, QueueEvents, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import { APP_CONFIG, type AppConfig } from '../config.js';

export interface QueryVector {
  /** Vectors from different models cannot be compared: the search only looks at items embedded by this one. */
  model: string;
  vector: number[];
}

/** Turns a search phrase into a vector, with the same model that embedded the content. */
export abstract class QueryEmbedder {
  abstract embed(text: string): Promise<QueryVector>;
}

const WAIT_MS = 15_000;
const CACHE_MS = 10 * 60_000;
const CACHE_ENTRIES = 500;

/**
 * Asks the worker, which already has the embedding model in memory, through the job queue.
 * The API stays small (no model in this process) and there is still no hosted embedding
 * service: the vector is computed on our own machine.
 */
@Injectable()
export class WorkerQueryEmbedder extends QueryEmbedder implements OnModuleDestroy {
  private connections: Redis[] = [];
  private queue: Queue<EmbedJobPayload, EmbedJobResult> | undefined;
  private events: QueueEvents | undefined;
  private readonly cache = new Map<string, { at: number; value: QueryVector }>();

  constructor(@Inject(APP_CONFIG) private readonly config: Pick<AppConfig, 'redisUrl'>) {
    super();
  }

  private open(): { queue: Queue<EmbedJobPayload, EmbedJobResult>; events: QueueEvents } {
    if (!this.config.redisUrl) throw new ServiceUnavailableException('Meaning-based search needs REDIS_URL to be set for the API');
    if (!this.queue || !this.events) {
      const connect = (blocking: boolean) => {
        const redis = new Redis(this.config.redisUrl!, blocking ? { maxRetriesPerRequest: null } : { maxRetriesPerRequest: 2, enableOfflineQueue: false });
        // Without a listener an unreachable Redis would crash the process.
        redis.on('error', () => undefined);
        this.connections.push(redis);
        return redis;
      };
      this.queue = new Queue(EMBED_QUEUE, { connection: connect(false) });
      this.queue.on('error', () => undefined);
      this.events = new QueueEvents(EMBED_QUEUE, { connection: connect(true) });
      this.events.on('error', () => undefined);
    }
    return { queue: this.queue, events: this.events };
  }

  async embed(text: string): Promise<QueryVector> {
    const key = text.toLowerCase();
    const cached = this.cache.get(key);
    if (cached && Date.now() - cached.at < CACHE_MS) return cached.value;

    const { queue, events } = this.open();
    let result: EmbedJobResult;
    let job: Job<EmbedJobPayload, EmbedJobResult> | undefined;
    try {
      await events.waitUntilReady();
      // Not "remove on completion": a fast answer would be gone before we could read it.
      // We remove the job ourselves below; the age limit covers a crash in between.
      job = await queue.add('embed', { text }, { removeOnComplete: { age: 300, count: 200 }, removeOnFail: { age: 300, count: 200 }, attempts: 1 });
      result = await job.waitUntilFinished(events, WAIT_MS);
    } catch {
      throw new ServiceUnavailableException('Meaning-based search is not available right now: the worker that computes it did not answer. Text search (mode=text) still works.');
    } finally {
      // The phrase should not stay in Redis.
      void job?.remove().catch(() => undefined);
    }
    if (!result.model) throw new ServiceUnavailableException('Meaning-based search is switched off (EMBEDDINGS_PROVIDER=off). Text search (mode=text) still works.');

    const value = { model: result.model, vector: result.vector };
    this.cache.set(key, { at: Date.now(), value });
    if (this.cache.size > CACHE_ENTRIES) this.cache.delete(this.cache.keys().next().value!);
    return value;
  }

  async onModuleDestroy(): Promise<void> {
    await this.events?.close().catch(() => undefined);
    await this.queue?.close().catch(() => undefined);
    for (const c of this.connections) c.disconnect();
  }
}
