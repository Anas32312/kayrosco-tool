/**
 * The whole chain in one test, across the worker and the API, with fakes and no network:
 *
 *   watch target "#ksamil" -> collect (fake connector) -> raw store -> ingest -> enrich
 *   -> review queue (admin API) -> approve -> GET /v1/places/{id}/content
 *   -> same job again: no duplicate
 *   -> webhooks delivered, signed
 *   -> takedown: gone from the API, raw payload purged, collecting again brings nothing back
 *
 * The worker's code is imported from its source: both processes share only the database,
 * exactly as in production.
 */
import { createHmac } from 'node:crypto';
import { FakeConnector, fakeClock } from '@hub/connectors/testing';
import { authors, contentItems, createDb, eq, places, watchTargets, webhookDeliveries, type DbHandle } from '@hub/db';
import { TestFixtures, dbTestsEnabled, type TestTenant, type TestUser } from '@hub/db/testing';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { processCollectJob } from '../../worker/src/collect.js';
import { HashEmbedder } from '../../worker/src/pipeline/embeddings.js';
import { processEnrichJob } from '../../worker/src/pipeline/enrich.js';
import { FakeEnrichmentProvider } from '../../worker/src/pipeline/enrichment.js';
import { processIngestJob, type IngestOutcome } from '../../worker/src/pipeline/ingest.js';
import { InMemoryRawStore, rawKey } from '../../worker/src/pipeline/raw-store.js';
import { runPurgeTick } from '../../worker/src/purge.js';
import { InMemoryJobQueue } from '../../worker/src/queue.js';
import { createSharedState } from '../../worker/src/router-state.js';
import { runWebhookTick } from '../../worker/src/webhooks.js';
import { youtubeVideo } from '../../worker/test/samples.js';
import { AppModule } from '../src/app.module.js';

describe.skipIf(!dbTestsEnabled())('#ksamil from collection to the content API', () => {
  let app: INestApplication;
  let fx: TestFixtures;
  let worker: DbHandle;
  let tenant: TestTenant;
  let owner: TestUser, moderator: TestUser;
  let targetId: string;
  let ksamilId: string;
  let key: string;
  let hookSecret: string;
  const tokens = new Map<string, string>();
  const clock = fakeClock();
  const raw = new InMemoryRawStore();
  const queue = new InMemoryJobQueue();
  const received: { event: string; signature: string; body: string }[] = [];

  const http = () => request(app.getHttpServer());
  const as = (u: TestUser) => ({ Authorization: `Bearer ${tokens.get(u.id)!}` });
  const api = (path: string) => http().get(path).set('X-API-Key', key);
  const stored = () => fx.admin.db.select().from(contentItems).where(eq(contentItems.tenantId, tenant.id));

  /** One scheduled run of the target with what the provider "returns", then the pipeline steps. */
  async function collectAndProcess(videos: { id: string; over?: Record<string, unknown> }[]): Promise<IngestOutcome[]> {
    const connector = new FakeConnector({ id: 'youtube.fake', source: 'youtube', tier: 1, script: [{ items: videos.map((v) => ({ externalId: v.id, publishedAt: '2026-07-10T09:00:00Z', payload: youtubeVideo(v.id, v.over) })) }] });
    const outcome = await processCollectJob(
      { db: worker.db, queue, raw, connectors: [connector], shared: createSharedState(clock.now, clock.sleep), now: clock.now, sleep: clock.sleep, maxItems: 50, enableNewConnectors: true },
      { tenantId: tenant.id, targetId, reason: 'schedule' },
    );
    expect(outcome.status).toBe('succeeded');
    const ingested: IngestOutcome[] = [];
    for (const [id, job] of [...queue.ingest]) {
      ingested.push(await processIngestJob({ db: worker.db, raw, queue, now: clock.now }, job));
      queue.ingest.delete(id);
    }
    for (const [id, job] of [...queue.enrich]) {
      await processEnrichJob({ db: worker.db, raw, provider: new FakeEnrichmentProvider(), embedder: new HashEmbedder(), now: clock.now }, job);
      queue.enrich.delete(id);
    }
    return ingested;
  }

  /** The worker's webhook job, with the receiver played by this test. */
  const deliverWebhooks = () =>
    runWebhookTick({
      db: worker.db,
      now: Date.now,
      onlyTenants: [tenant.id],
      resolve: async () => ['93.184.216.34'],
      fetch: (async (_url: string, init: RequestInit) => {
        const headers = init.headers as Record<string, string>;
        received.push({ event: headers['x-hub-event']!, signature: headers['x-hub-signature']!, body: init.body as string });
        return new Response('ok', { status: 200 });
      }) as unknown as typeof fetch,
    });

  beforeAll(async () => {
    fx = new TestFixtures();
    worker = createDb(process.env.DATABASE_URL!, { max: 4 });
    tenant = await fx.tenant('chain');
    owner = await fx.user(tenant.id, 'owner');
    moderator = await fx.user(tenant.id, 'moderator');
    const [place] = await fx.admin.db.insert(places).values({ tenantId: tenant.id, slug: 'ksamil', names: { sq: 'Ksamil', en: 'Ksamil' }, aliases: ['ksamili'], type: 'village', city: 'Sarandë' }).returning();
    ksamilId = place!.id;
    const [target] = await fx.admin.db.insert(watchTargets).values({ tenantId: tenant.id, kind: 'hashtag', source: 'youtube', value: 'ksamil' }).returning();
    targetId = target!.id;

    delete process.env.PAID_SERVICES_ENABLED;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    for (const u of [owner, moderator]) {
      const res = await http().post('/admin/auth/login').send({ email: u.email, password: u.password });
      tokens.set(u.id, res.body.accessToken as string);
    }
    key = (await http().post('/admin/api-keys').set(as(owner)).send({ name: 'website', rateLimitPerMinute: 1000 })).body.key as string;
    const hook = await http().post('/admin/webhooks').set(as(owner)).send({ url: 'https://site.example.al/hooks/content' });
    expect(hook.status).toBe(201);
    hookSecret = hook.body.secret as string;
  });

  afterAll(async () => {
    await app?.close();
    await worker?.close();
    await fx?.cleanup();
  });

  let itemId: string;

  it('a collected item waits in the review queue and is not in the content API', async () => {
    const ingested = await collectAndProcess([{ id: 'ks1' }]);
    expect(ingested).toEqual([{ status: 'created', contentItemId: expect.any(String) as string, placeId: ksamilId }]);

    const queueRes = await http().get('/admin/content?status=in_review').set(as(moderator));
    expect(queueRes.status).toBe(200);
    expect(queueRes.body.items).toHaveLength(1);
    expect(queueRes.body.items[0]).toMatchObject({ title: 'Ksamil beach in 4K: the Albanian Riviera', source: 'youtube' });
    itemId = queueRes.body.items[0].id as string;

    expect((await api(`/v1/places/${ksamilId}/content`)).body.items).toEqual([]);
    expect((await api('/v1/search?q=Ksamil')).body.items).toEqual([]);
  });

  it('after approval it is served by GET /v1/places/{id}/content, with credit and link', async () => {
    expect((await http().post(`/admin/content/${itemId}/approve`).set(as(moderator)).send({})).status).toBe(200);

    const res = await api(`/v1/places/${ksamilId}/content?type=video&lang=en`);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    expect(res.body.items[0]).toMatchObject({
      id: itemId,
      type: 'video',
      title: 'Ksamil beach in 4K: the Albanian Riviera',
      category: 'beach',
      url: 'https://www.youtube.com/watch?v=ks1',
      embedUrl: 'https://www.youtube.com/embed/ks1',
      thumbnailUrl: 'https://i.ytimg.com/vi/ks1/hqdefault.jpg',
      source: 'youtube',
      author: { name: 'Balkan Trips' },
      place: { id: ksamilId, slug: 'ksamil' },
      engagement: { views: 15234, likes: 812, comments: 47 },
    });
    expect(typeof res.body.items[0].summary).toBe('string');
    expect(res.body.items[0].summaryLanguage).toBe('en');
    // The same item by slug, in the feed, in search and on its own.
    expect((await api('/v1/places/ksamil/content')).body.items).toHaveLength(1);
    expect((await api('/v1/content?category=beach&city=sarande')).body.items).toHaveLength(1);
    expect((await api('/v1/search?q=crystal clear')).body.items).toHaveLength(1);
    expect((await api(`/v1/content/${itemId}`)).status).toBe(200);
  });

  it('the same job again creates no duplicate and does not send the item back to review', async () => {
    const again = await collectAndProcess([{ id: 'ks1' }]);
    expect(again.every((o) => o.status !== 'created')).toBe(true);
    const rows = await stored();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe('published');
    expect((await api(`/v1/places/${ksamilId}/content`)).body.total).toBe(1);
  });

  it('the subscriber is told, with a signature it can check', async () => {
    expect(await deliverWebhooks()).toMatchObject({ delivered: 1, failed: 0 });
    expect(received).toHaveLength(1);
    const call = received[0]!;
    expect(call.event).toBe('content.published');
    expect(call.signature).toBe(`sha256=${createHmac('sha256', hookSecret).update(call.body).digest('hex')}`);
    expect(JSON.parse(call.body)).toMatchObject({ event: 'content.published', contentItemId: itemId, placeId: ksamilId });
  });

  it('a takedown removes the creator\'s items from the API, purges the raw copy, and blocks collecting them again', async () => {
    const [author] = await fx.admin.db.select().from(authors).where(eq(authors.tenantId, tenant.id));
    const rawObject = rawKey({ tenantId: tenant.id, source: 'youtube', externalId: 'ks1' });
    expect(await raw.get(rawObject)).toBeDefined();

    const created = await http().post('/admin/takedowns').set(as(owner)).send({ requester: 'Balkan Trips', scope: 'author', targetId: author!.id, reason: 'Please remove my videos' });
    expect(created.status).toBe(201);
    const done = await http().post(`/admin/takedowns/${created.body.id}/execute`).set(as(owner)).send({});
    expect(done.body).toMatchObject({ itemsTakenDown: 1, wereLive: 1, authorBlocked: true });

    // Gone from every endpoint at once.
    expect((await api(`/v1/places/${ksamilId}/content`)).body.items).toEqual([]);
    expect((await api('/v1/content')).body.items).toEqual([]);
    expect((await api('/v1/search?q=Ksamil')).body.items).toEqual([]);
    expect((await api(`/v1/content/${itemId}`)).status).toBe(404);

    // The subscriber is told to remove its copy.
    await deliverWebhooks();
    expect(received.at(-1)!.event).toBe('content.unpublished');
    expect(JSON.parse(received.at(-1)!.body)).toMatchObject({ contentItemId: itemId, reason: 'taken_down' });

    // The stored raw payload goes too.
    expect(await runPurgeTick({ db: worker.db, raw, onlyTenants: [tenant.id] })).toEqual({ purged: 1, failed: 0 });
    expect(await raw.get(rawObject)).toBeUndefined();

    // Collecting again: the same video is refused, and so is a new one by the blocked creator.
    const again = await collectAndProcess([{ id: 'ks1' }, { id: 'ks2', over: { snippet: { ...(youtubeVideo('ks2').snippet as object), title: 'Another day in Ksamil', description: 'A second, different video from the same channel about the islands of Ksamil and a boat trip around them at sunset. #ksamil' } } }]);
    expect(again.every((o) => o.status === 'skipped')).toBe(true);
    const rows = await stored();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'taken_down', title: null, text: null });
    expect((await http().get('/admin/content?status=in_review').set(as(moderator))).body.items).toEqual([]);
    expect((await api(`/v1/places/${ksamilId}/content`)).body.items).toEqual([]);
    // Nothing new was queued for the subscriber either.
    const pending = (await fx.admin.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.tenantId, tenant.id))).filter((d) => d.status === 'pending');
    expect(pending).toHaveLength(0);
  });
});
