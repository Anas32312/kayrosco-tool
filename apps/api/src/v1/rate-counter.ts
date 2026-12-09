import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { Redis } from 'ioredis';
import { APP_CONFIG, type AppConfig } from '../config.js';

export interface Hit {
  /** Requests in the current window, this one included. */
  count: number;
  /** Milliseconds until the window ends. */
  resetMs: number;
}

/** Counts requests per key in fixed windows. */
export abstract class RateCounter {
  abstract hit(id: string, windowMs: number): Promise<Hit>;
}

/** Counter inside this process. Correct for one API process; the fallback when Redis is away. */
export class MemoryRateCounter extends RateCounter {
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(private readonly now: () => number = Date.now) {
    super();
  }

  async hit(id: string, windowMs: number): Promise<Hit> {
    const now = this.now();
    const window = this.windows.get(id);
    const current = !window || now - window.start >= windowMs ? { start: now, count: 0 } : window;
    current.count++;
    this.windows.set(id, current);
    if (this.windows.size > 50_000) for (const [k, w] of this.windows) if (now - w.start >= windowMs) this.windows.delete(k);
    return { count: current.count, resetMs: current.start + windowMs - now };
  }
}

/** One atomic step: count this request, start the window's timer on the first one, report the time left. */
const SCRIPT = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]); ttl = tonumber(ARGV[1]) end
return {n, ttl}`;

/** After a Redis error, the in-process counter is used for this long before Redis is tried again. */
const RETRY_AFTER_MS = 10_000;

/**
 * Counter shared through Redis, so several API processes enforce one limit between them.
 * If Redis is not configured or not reachable, each process counts on its own: a request
 * is never refused or failed because Redis is down, and the limit still holds per process.
 */
@Injectable()
export class RedisRateCounter extends RateCounter implements OnModuleDestroy {
  private readonly log = new Logger('RateLimit');
  private readonly local = new MemoryRateCounter();
  private redis: Redis | undefined;
  private downUntil = 0;

  constructor(@Inject(APP_CONFIG) private readonly config: Pick<AppConfig, 'redisUrl'>) {
    super();
  }

  private client(): Redis | undefined {
    if (!this.config.redisUrl) return undefined;
    if (!this.redis) {
      this.redis = new Redis(this.config.redisUrl, { maxRetriesPerRequest: 1, enableOfflineQueue: false, connectTimeout: 2_000, commandTimeout: 1_000 });
      // Without a listener an unreachable Redis would crash the process.
      this.redis.on('error', () => undefined);
    }
    return this.redis;
  }

  async hit(id: string, windowMs: number): Promise<Hit> {
    const redis = this.client();
    // While the connection is still being made (or remade), count here rather than wait or fail.
    if (!redis || redis.status !== 'ready' || Date.now() < this.downUntil) return this.local.hit(id, windowMs);
    try {
      const [count, ttl] = (await redis.eval(SCRIPT, 1, `hub:ratelimit:${id}`, String(windowMs))) as [number, number];
      return { count, resetMs: ttl };
    } catch (err) {
      if (this.downUntil === 0 || Date.now() >= this.downUntil) this.log.warn(`Redis is not reachable (${(err as Error).message}); counting API requests in this process for now`);
      this.downUntil = Date.now() + RETRY_AFTER_MS;
      return this.local.hit(id, windowMs);
    }
  }

  onModuleDestroy(): void {
    this.redis?.disconnect();
  }
}
