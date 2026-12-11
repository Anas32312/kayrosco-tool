/**
 * The API asks the worker for a search phrase's vector through the real job queue in
 * Redis. The worker side here is the worker's own job function with the hash embedder.
 */
import { EMBED_QUEUE, type EmbedJobPayload, type EmbedJobResult } from '@hub/core';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkerQueryEmbedder } from '../src/v1/query-embedder.js';
import { HashEmbedder, processEmbedJob, type Embedder } from '../../worker/src/pipeline/embeddings.js';

const url = process.env.REDIS_URL;

describe.skipIf(!url)('query embedder through the job queue', () => {
  let redis: Redis;
  let worker: Worker<EmbedJobPayload, EmbedJobResult>;
  let embedder: Embedder | undefined = new HashEmbedder();
  let jobs = 0;
  const api = new WorkerQueryEmbedder({ redisUrl: url });

  beforeAll(async () => {
    redis = new Redis(url!, { maxRetriesPerRequest: null });
    await new Queue(EMBED_QUEUE, { connection: redis }).obliterate({ force: true }).catch(() => undefined);
    worker = new Worker<EmbedJobPayload, EmbedJobResult>(EMBED_QUEUE, (job) => (jobs++, processEmbedJob(embedder, job.data)), { connection: redis });
    await worker.waitUntilReady();
  });
  afterAll(async () => {
    await api.onModuleDestroy();
    await worker?.close();
    redis?.disconnect();
  });

  it('returns the vector and the model that made it; the phrase does not stay in Redis', async () => {
    const got = await api.embed('plazh i qetë në Ksamil');
    expect(got.model).toBe('hash-bow-1024');
    expect(got.vector).toHaveLength(1024);
    expect(got.vector).toEqual((await new HashEmbedder().embed(['plazh i qetë në Ksamil'], 'query'))[0]);
    await new Promise((r) => setTimeout(r, 200));
    const left = await redis.keys(`bull:${EMBED_QUEUE}:*`);
    const dump = (await Promise.all(left.map((k) => redis.type(k).then((t) => (t === 'hash' ? redis.hgetall(k) : null))))).map((v) => JSON.stringify(v)).join('');
    expect(dump).not.toContain('Ksamil');
  });

  it('asks once for the same phrase', async () => {
    const before = jobs;
    await api.embed('Berat castle');
    await api.embed('berat CASTLE');
    expect(jobs - before).toBe(1);
  });

  it('says clearly when embeddings are switched off in the worker', async () => {
    embedder = undefined;
    await expect(api.embed('anything at all')).rejects.toThrow(/switched off/);
    embedder = new HashEmbedder();
  });

  it('without Redis configured it answers 503 instead of hanging', async () => {
    await expect(new WorkerQueryEmbedder({ redisUrl: undefined }).embed('x')).rejects.toThrow(/REDIS_URL/);
  });
});
