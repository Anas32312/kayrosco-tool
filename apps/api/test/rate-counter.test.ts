import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { MemoryRateCounter, RedisRateCounter } from '../src/v1/rate-counter.js';

describe('rate counter', () => {
  it('in memory: counts within a window and starts again after it', async () => {
    let now = 1_000_000;
    const counter = new MemoryRateCounter(() => now);
    expect(await counter.hit('k', 60_000)).toEqual({ count: 1, resetMs: 60_000 });
    now += 20_000;
    expect(await counter.hit('k', 60_000)).toEqual({ count: 2, resetMs: 40_000 });
    expect((await counter.hit('other', 60_000)).count).toBe(1);
    now += 40_000;
    expect(await counter.hit('k', 60_000)).toEqual({ count: 1, resetMs: 60_000 });
  });

  it('without Redis configured, or with Redis unreachable, still counts in this process and never throws', async () => {
    const none = new RedisRateCounter({ redisUrl: undefined });
    expect((await none.hit('k', 60_000)).count).toBe(1);
    expect((await none.hit('k', 60_000)).count).toBe(2);

    // Nothing listens on port 1.
    const down = new RedisRateCounter({ redisUrl: 'redis://127.0.0.1:1' });
    try {
      expect((await down.hit('k', 60_000)).count).toBe(1);
      expect((await down.hit('k', 60_000)).count).toBe(2);
    } finally {
      down.onModuleDestroy();
    }
  });

  /** Needs a real Redis. Skipped when REDIS_URL is not set; CI sets it. */
  describe.skipIf(!process.env.REDIS_URL)('with Redis', () => {
    it('two API processes share one count, and the window expires', async () => {
      const a = new RedisRateCounter({ redisUrl: process.env.REDIS_URL });
      const b = new RedisRateCounter({ redisUrl: process.env.REDIS_URL });
      const id = `test-${randomUUID()}`;
      try {
        // The first call opens the connection; until it is ready each process counts on its own.
        // Shared once b sees a's count: b's number is exactly one more than a's.
        await expect.poll(async () => (await a.hit(`${id}-probe`, 1_000)).count + 1 === (await b.hit(`${id}-probe`, 1_000)).count, { timeout: 5_000, interval: 100 }).toBe(true);
        expect((await a.hit(id, 400)).count).toBe(1);
        expect((await b.hit(id, 400)).count).toBe(2);
        const third = await a.hit(id, 400);
        expect(third.count).toBe(3);
        expect(third.resetMs).toBeGreaterThan(0);
        expect(third.resetMs).toBeLessThanOrEqual(400);
        await new Promise((r) => setTimeout(r, 450));
        expect((await b.hit(id, 400)).count).toBe(1);
      } finally {
        a.onModuleDestroy();
        b.onModuleDestroy();
      }
    });
  });
});
