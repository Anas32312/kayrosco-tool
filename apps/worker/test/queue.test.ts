import { randomUUID } from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BullJobQueue, InMemoryJobQueue, PRIORITY, ingestJobId, type CollectPayload, type IngestPayload } from '../src/queue.js';
import { RedisSharedStore, RedisStateStorage, RouterSync, createSharedState, loadState, saveState } from '../src/router-state.js';

const ingest = (externalId: string, over: Partial<IngestPayload> = {}): IngestPayload => ({
  tenantId: 't1',
  targetId: 'target',
  connectorId: 'youtube.api',
  source: 'youtube',
  externalId,
  retention: 'metadata_and_link',
  rawKey: `raw/t1/youtube/${externalId}.json`,
  collectedAt: '2026-07-15T12:00:00.000Z',
  ...over,
});

describe('ingest job ids', () => {
  it('are the same for the same item and differ by tenant, source and id', () => {
    expect(ingestJobId(ingest('a'))).toBe(ingestJobId(ingest('a', { connectorId: 'other', collectedAt: 'later' })));
    expect(ingestJobId(ingest('a'))).not.toBe(ingestJobId(ingest('b')));
    expect(ingestJobId(ingest('a'))).not.toBe(ingestJobId(ingest('a', { tenantId: 't2' })));
    expect(ingestJobId(ingest('a'))).not.toBe(ingestJobId(ingest('a', { source: 'tiktok' })));
  });
  it('contain no colon, which BullMQ forbids, even when the external id is a URL', () => {
    expect(ingestJobId(ingest('https://blog.example.al/post?a=1:2'))).toMatch(/^ingest-[\w-]+$/);
  });
});

describe('in-memory queue', () => {
  it('refuses a second job with the same id', async () => {
    const q = new InMemoryJobQueue();
    const payload: CollectPayload = { tenantId: 't', targetId: 'x', reason: 'schedule' };
    expect(await q.enqueueCollect(payload, { jobId: 'j1', priority: 10 })).toBe(true);
    expect(await q.enqueueCollect(payload, { jobId: 'j1', priority: 10 })).toBe(false);
    await q.enqueueIngest(ingest('a'));
    await q.enqueueIngest(ingest('a'));
    expect(q.ingest.size).toBe(1);
  });
});

/** Needs a real Redis (docker compose up redis). Skipped when REDIS_URL is not set; CI sets it. */
describe.skipIf(!process.env.REDIS_URL)('BullMQ on Redis', () => {
  const suffix = randomUUID();
  let redis: Redis;
  let collectQueue: Queue;
  let ingestQueue: Queue;
  let queue: BullJobQueue;

  beforeAll(() => {
    redis = new Redis(process.env.REDIS_URL!, { maxRetriesPerRequest: null });
    collectQueue = new Queue(`test-collect-${suffix}`, { connection: redis });
    ingestQueue = new Queue(`test-ingest-${suffix}`, { connection: redis });
    queue = new BullJobQueue(collectQueue, ingestQueue);
  });
  afterAll(async () => {
    await collectQueue?.obliterate({ force: true });
    await ingestQueue?.obliterate({ force: true });
    await collectQueue?.close();
    await ingestQueue?.close();
    await redis?.del(`test:router-state:${suffix}`);
    await redis?.quit();
  });

  it('queues a slot once, and an item once', async () => {
    const payload: CollectPayload = { tenantId: 't', targetId: 'a', reason: 'schedule' };
    expect(await queue.enqueueCollect(payload, { jobId: 'collect-a-1', priority: PRIORITY.scheduled })).toBe(true);
    expect(await queue.enqueueCollect(payload, { jobId: 'collect-a-1', priority: PRIORITY.scheduled })).toBe(false);
    expect(await collectQueue.getJobCountByTypes('prioritized', 'waiting')).toBe(1);

    await queue.enqueueIngest(ingest('v1'));
    await queue.enqueueIngest(ingest('v1'));
    await queue.enqueueIngest(ingest('https://blog.example.al/a:b'));
    expect(await ingestQueue.getJobCountByTypes('waiting')).toBe(2);
    const job = await ingestQueue.getJob(ingestJobId(ingest('v1')));
    expect(job?.data).toMatchObject({ externalId: 'v1', retention: 'metadata_and_link' });
  });

  it('"Run now" is processed before jobs that were queued earlier on schedule', async () => {
    for (const id of ['b', 'c']) await queue.enqueueCollect({ tenantId: 't', targetId: id, reason: 'schedule' }, { jobId: `collect-${id}-1`, priority: PRIORITY.scheduled });
    await queue.enqueueCollect({ tenantId: 't', targetId: 'urgent', reason: 'run_now' }, { jobId: 'collect-urgent-now', priority: PRIORITY.runNow });

    const order: string[] = [];
    const worker = new Worker<CollectPayload>(collectQueue.name, async (job) => void order.push(job.data.targetId), { connection: redis.duplicate(), concurrency: 1 });
    try {
      await expect.poll(() => order.length, { timeout: 10_000 }).toBe(4);
    } finally {
      await worker.close();
    }
    expect(order[0]).toBe('urgent');
    expect(order.slice(1)).toEqual(['a', 'b', 'c']);
  });

  it('router state round-trips through Redis', async () => {
    const storage = new RedisStateStorage(redis, `test:router-state:${suffix}`);
    const now = () => Date.UTC(2026, 6, 15, 12);
    const before = createSharedState(now);
    expect(await loadState(before, storage)).toBe(false);
    for (let i = 0; i < 5; i++) before.breakers.for('flaky').onFailure();
    before.limiters.for('slow').penalize();
    before.quotas.setLimits('metered', [{ bucket: 'units', perDay: 10, resetTimeZone: 'America/Los_Angeles' }]);
    before.quotas.consume('metered', [{ bucket: 'units', units: 7 }]);
    await saveState(before, storage);

    const after = createSharedState(now);
    after.quotas.setLimits('metered', [{ bucket: 'units', perDay: 10, resetTimeZone: 'America/Los_Angeles' }]);
    expect(await loadState(after, storage)).toBe(true);
    expect(after.breakers.for('flaky').state()).toBe('open');
    expect(after.quotas.remaining('metered', 'units')).toBe(3);
    expect(after.limiters.snapshot()).toEqual(before.limiters.snapshot());
  });

  it('two worker processes share quota, circuits and call pacing through the real Redis', async () => {
    const prefix = `test:router-sync:${suffix}`;
    const limits = [{ bucket: 'units', perDay: 100, resetTimeZone: 'America/Los_Angeles' }];
    const slept: number[] = [];
    const make = () => {
      const state = createSharedState(Date.now, async (ms) => void slept.push(ms));
      state.quotas.setLimits('metered', limits);
      return { state, sync: new RouterSync(state, new RedisSharedStore(redis), Date.now, prefix) };
    };
    const a = make();
    const b = make();
    try {
      a.state.quotas.consume('metered', [{ bucket: 'units', units: 60 }]);
      b.state.quotas.consume('metered', [{ bucket: 'units', units: 30 }]);
      for (let i = 0; i < 5; i++) a.state.breakers.for('flaky').onFailure();
      await a.sync.push();
      await new Promise((r) => setTimeout(r, 100));
      await b.sync.pull();
      await a.sync.pull();
      expect(a.sync.errors + b.sync.errors).toBe(0);
      expect(b.state.quotas.remaining('metered', 'units')).toBe(10);
      expect(a.state.quotas.remaining('metered', 'units')).toBe(10);
      expect(b.state.breakers.for('flaky').state()).toBe('open');

      b.state.quotas.markExhausted('metered', ['units']);
      await new Promise((r) => setTimeout(r, 100));
      await a.sync.pull();
      expect(a.state.quotas.remaining('metered', 'units')).toBe(0);

      // One call every 2 seconds for this key, whichever process makes it.
      a.state.limiters.configure('paced', { maxPerMinute: 30 });
      b.state.limiters.configure('paced', { maxPerMinute: 30 });
      await a.state.limiters.for('paced').acquire();
      await b.state.limiters.for('paced').acquire();
      await a.state.limiters.for('paced').acquire();
      expect(slept).toHaveLength(2);
      expect(slept[0]).toBeGreaterThan(1_800);
      expect(slept[0]).toBeLessThanOrEqual(2_000);
      expect(slept[1]).toBeGreaterThan(3_800);
    } finally {
      const keys = await redis.keys(`${prefix}:*`);
      if (keys.length) await redis.del(...keys);
    }
  });

  it('an unreadable snapshot means a clean start, not a crash', async () => {
    const key = `test:router-state:${suffix}`;
    await redis.set(key, '{not json');
    const state = createSharedState();
    expect(await loadState(state, new RedisStateStorage(redis, key))).toBe(false);
    expect(state.breakers.for('flaky').state()).toBe('closed');
  });
});
