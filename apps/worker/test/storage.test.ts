import { randomUUID } from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InMemoryRawStore, S3RawStore, rawKey } from '../src/pipeline/raw-store.js';
import { listDeadLetters, replayDeadLetters } from '../src/pipeline/replay.js';

describe('raw keys', () => {
  it('are stable per item and separate tenants and sources', () => {
    const a = rawKey({ tenantId: 't1', source: 'youtube', externalId: 'abc' });
    expect(a).toMatch(/^raw\/t1\/youtube\/[0-9a-f]{64}\.json$/);
    expect(rawKey({ tenantId: 't1', source: 'youtube', externalId: 'abc' })).toBe(a);
    expect(rawKey({ tenantId: 't2', source: 'youtube', externalId: 'abc' })).not.toBe(a);
    expect(rawKey({ tenantId: 't1', source: 'tiktok', externalId: 'abc' })).not.toBe(a);
    // External ids can be URLs; they never end up in the key as they are.
    expect(rawKey({ tenantId: 't1', source: 'web', externalId: 'https://x.example/a/../b?c=d' })).toMatch(/^raw\/t1\/web\/[0-9a-f]{64}\.json$/);
  });
});

describe('in-memory raw store', () => {
  it('stores, returns, overwrites and deletes', async () => {
    const store = new InMemoryRawStore();
    await store.put('k', { a: 1 });
    await store.put('k', { a: 2 });
    expect(await store.get('k')).toEqual({ a: 2 });
    await store.delete('k');
    expect(await store.get('k')).toBeUndefined();
  });
});

const s3Configured = Boolean(process.env.S3_ENDPOINT && process.env.S3_ACCESS_KEY && process.env.S3_SECRET_KEY);

/** Needs the local object store (docker compose up s3). Skipped when S3_ENDPOINT is not set; CI sets it. */
describe.skipIf(!s3Configured)('S3 raw store', () => {
  let store: S3RawStore;
  const prefix = `test/${randomUUID()}`;

  beforeAll(async () => {
    store = new S3RawStore({
      endpoint: process.env.S3_ENDPOINT!,
      region: process.env.S3_REGION ?? 'us-east-1',
      bucket: process.env.S3_BUCKET ?? 'hub-raw',
      accessKeyId: process.env.S3_ACCESS_KEY!,
      secretAccessKey: process.env.S3_SECRET_KEY!,
    });
    await store.ensureBucket();
  });
  afterAll(() => store?.close());

  it('creates the bucket once and is happy to be asked again', async () => {
    await expect(store.ensureBucket()).resolves.toBeUndefined();
  });

  it('round-trips a payload, including non-ASCII text', async () => {
    const key = `${prefix}/a.json`;
    const payload = { id: 'abc', title: 'Plazhi i Ksamilit në Sarandë 🌊', nested: { n: [1, 2, 3] } };
    await store.put(key, payload);
    expect(await store.get(key)).toEqual(payload);
    await store.put(key, { id: 'abc', v: 2 });
    expect(await store.get(key)).toEqual({ id: 'abc', v: 2 });
    await store.delete(key);
    expect(await store.get(key)).toBeUndefined();
  });

  it('a missing object is undefined, and deleting it is not an error', async () => {
    expect(await store.get(`${prefix}/never.json`)).toBeUndefined();
    await expect(store.delete(`${prefix}/never.json`)).resolves.toBeUndefined();
  });
});

/** Needs a real Redis. Skipped when REDIS_URL is not set; CI sets it. */
describe.skipIf(!process.env.REDIS_URL)('dead-letter queue', () => {
  let redis: Redis;
  let queue: Queue;

  beforeAll(() => {
    redis = new Redis(process.env.REDIS_URL!, { maxRetriesPerRequest: null });
    queue = new Queue(`test-dlq-${randomUUID()}`, { connection: redis });
  });
  afterAll(async () => {
    await queue?.obliterate({ force: true });
    await queue?.close();
    await redis?.quit();
  });

  it('a job that used all its attempts waits in the dead-letter queue, and replay runs it again', async () => {
    let broken = true;
    const seen: string[] = [];
    const worker = new Worker(
      queue.name,
      async (job) => {
        seen.push(String(job.data.id));
        if (broken) throw new Error('parser bug');
        return 'ok';
      },
      { connection: redis.duplicate() },
    );
    try {
      await queue.add('ingest', { id: 'a' }, { jobId: 'job-a', attempts: 2, backoff: { type: 'fixed', delay: 10 }, removeOnFail: { age: 3600 } });
      await queue.add('ingest', { id: 'b' }, { jobId: 'job-b', attempts: 1, removeOnFail: { age: 3600 } });
      await expect.poll(() => queue.getFailedCount(), { timeout: 10_000 }).toBe(2);

      const dead = await listDeadLetters(queue);
      expect(dead.map((d) => d.id).sort()).toEqual(['job-a', 'job-b']);
      expect(dead.find((d) => d.id === 'job-a')).toMatchObject({ name: 'ingest', failedReason: 'parser bug', attemptsMade: 2, data: { id: 'a' } });

      // The parser is fixed; one job is replayed by id, then the rest.
      broken = false;
      expect(await replayDeadLetters(queue, { jobId: 'job-a' })).toBe(1);
      await expect.poll(() => queue.getFailedCount(), { timeout: 10_000 }).toBe(1);
      expect(await replayDeadLetters(queue)).toBe(1);
      await expect.poll(() => queue.getFailedCount(), { timeout: 10_000 }).toBe(0);
      await expect.poll(() => queue.getCompletedCount(), { timeout: 10_000 }).toBe(2);
      expect(seen.filter((id) => id === 'a')).toHaveLength(3);

      expect(await replayDeadLetters(queue)).toBe(0);
      expect(await replayDeadLetters(queue, { jobId: 'job-a' })).toBe(0);
    } finally {
      await worker.close();
    }
  });
});
