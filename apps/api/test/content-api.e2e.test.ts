/**
 * M6: the public content API (keys, limits, tenant isolation, shapes), approval to API,
 * webhooks queued with each change, and takedowns that remove content and block return.
 */
import { apiKeys, authors, contentItems, contentSources, engagementSnapshots, enrichments, eq, places, takedownRequests, webhookDeliveries } from '@hub/db';
import { TestFixtures, dbTestsEnabled, type TestTenant, type TestUser } from '@hub/db/testing';
import { ServiceUnavailableException, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { openApiDocument } from '../src/v1/openapi.js';
import { QueryEmbedder } from '../src/v1/query-embedder.js';
import { HashEmbedder, processEmbedJob } from '../../worker/src/pipeline/embeddings.js';

describe.skipIf(!dbTestsEnabled())('content API', () => {
  let app: INestApplication;
  let fx: TestFixtures;
  let tenant: TestTenant;
  let other: TestTenant;
  let owner: TestUser, moderator: TestUser, viewer: TestUser, otherOwner: TestUser;
  const tokens = new Map<string, string>();
  let ksamil: string;
  let berat: string;
  let creator: string;
  let key: string;
  let otherKey: string;

  const hash = new HashEmbedder();
  let embedderDown = false;
  const http = () => request(app.getHttpServer());
  const as = (u: TestUser) => ({ Authorization: `Bearer ${tokens.get(u.id)!}` });
  const api = (path: string, k = key) => http().get(path).set('X-API-Key', k);

  const newItem = async (externalId: string, over: Partial<typeof contentItems.$inferInsert> = {}, tenantId = tenant.id) => {
    const [row] = await fx.admin.db
      .insert(contentItems)
      .values({ tenantId, type: 'video', source: 'youtube', externalId, url: `https://www.youtube.com/watch?v=${externalId}`, title: `Title ${externalId}`, status: 'in_review', hashtags: ['ksamil'], publishedAt: new Date(), ...over })
      .returning();
    return row!;
  };

  beforeAll(async () => {
    fx = new TestFixtures();
    tenant = await fx.tenant('api-v1');
    other = await fx.tenant('api-v1-other');
    owner = await fx.user(tenant.id, 'owner');
    moderator = await fx.user(tenant.id, 'moderator');
    viewer = await fx.user(tenant.id, 'viewer');
    otherOwner = await fx.user(other.id, 'owner');
    const rows = await fx.admin.db
      .insert(places)
      .values([
        { tenantId: tenant.id, slug: 'ksamil', names: { sq: 'Ksamil', en: 'Ksamil' }, type: 'village', city: 'Ksamil' },
        { tenantId: tenant.id, slug: 'sarande', names: { sq: 'Sarandë', en: 'Saranda' }, type: 'city', city: 'Sarandë' },
        { tenantId: tenant.id, slug: 'berat', names: { sq: 'Berat', en: 'Berat' }, type: 'city', city: 'Berat' },
      ])
      .returning({ id: places.id, slug: places.slug });
    ksamil = rows.find((p) => p.slug === 'ksamil')!.id;
    berat = rows.find((p) => p.slug === 'berat')!.id;
    [{ id: creator }] = (await fx.admin.db.insert(authors).values({ tenantId: tenant.id, source: 'youtube', handle: '@creator', displayName: 'Creator' }).returning({ id: authors.id })) as [{ id: string }];

    delete process.env.PAID_SERVICES_ENABLED;
    process.env.WEBHOOK_ALLOW_PRIVATE = 'true';
    // The worker's own embedding job, called directly instead of through Redis. The hash
    // embedder stands in for the model: it needs no download and is deterministic.
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(QueryEmbedder)
      .useValue({
        embed: async (text: string) => {
          if (embedderDown) throw new ServiceUnavailableException('Meaning-based search is not available right now');
          const result = await processEmbedJob(hash, { text });
          if (!result.model) throw new Error('unexpected');
          return result;
        },
      })
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    for (const u of [owner, moderator, viewer, otherOwner]) {
      const res = await http().post('/admin/auth/login').send({ email: u.email, password: u.password });
      tokens.set(u.id, res.body.accessToken as string);
    }
    key = (await http().post('/admin/api-keys').set(as(owner)).send({ name: 'website', rateLimitPerMinute: 1000 })).body.key as string;
    otherKey = (await http().post('/admin/api-keys').set(as(otherOwner)).send({ name: 'other', rateLimitPerMinute: 1000 })).body.key as string;
  });

  afterAll(async () => {
    await app?.close();
    await fx?.cleanup();
  });

  describe('keys', () => {
    it('refuse missing, malformed and unknown keys', async () => {
      expect((await http().get('/v1/places')).status).toBe(401);
      expect((await api('/v1/places', 'nope')).status).toBe(401);
      expect((await api('/v1/places', 'hub_live_' + 'x'.repeat(43))).status).toBe(401);
    });
    it('accept the key as a bearer token too, and the panel token is not an API key', async () => {
      expect((await http().get('/v1/places').set('Authorization', `Bearer ${key}`)).status).toBe(200);
      expect((await http().get('/v1/places').set(as(owner))).status).toBe(401);
    });
    it('only owners and admins manage keys; the secret is shown once and only its hash is stored', async () => {
      expect((await http().get('/admin/api-keys').set(as(moderator))).status).toBe(403);
      const listed = await http().get('/admin/api-keys').set(as(owner));
      expect(JSON.stringify(listed.body)).not.toContain(key);
      const [row] = await fx.admin.db.select().from(apiKeys).where(eq(apiKeys.tenantId, tenant.id));
      expect(row!.keyHash).not.toBe(key);
      expect(row!.keyHash).toMatch(/^[0-9a-f]{64}$/);
    });
    it('rate limit per key: 429 with Retry-After, other keys unaffected', async () => {
      const made = await http().post('/admin/api-keys').set(as(owner)).send({ name: 'tiny', rateLimitPerMinute: 3 });
      const tiny = made.body.key as string;
      for (let i = 0; i < 3; i++) {
        const res = await api('/v1/places', tiny);
        expect(res.status).toBe(200);
        expect(res.headers['x-ratelimit-limit']).toBe('3');
        expect(res.headers['x-ratelimit-remaining']).toBe(String(2 - i));
      }
      const blocked = await api('/v1/places', tiny);
      expect(blocked.status).toBe(429);
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
      expect((await api('/v1/places')).status).toBe(200);
    });
    it('a revoked key stops working at once', async () => {
      const made = await http().post('/admin/api-keys').set(as(owner)).send({ name: 'temp', rateLimitPerMinute: 100 });
      expect((await api('/v1/places', made.body.key)).status).toBe(200);
      expect((await http().patch(`/admin/api-keys/${made.body.id}`).set(as(owner)).send({ active: false })).status).toBeLessThan(300);
      expect((await api('/v1/places', made.body.key)).status).toBe(401);
    });
  });

  describe('from review to API', () => {
    it('serves nothing until a person approves; then shows the item, credits the author, and queues a webhook', async () => {
      const hook = await http().post('/admin/webhooks').set(as(owner)).send({ url: 'http://127.0.0.1:9/hook' });
      expect(hook.status).toBe(201);
      expect(hook.body.secret).toMatch(/^whsec_/);

      const item = await newItem('ks1', { placeId: ksamil, authorId: creator, thumbnailUrl: 'https://i.ytimg.com/vi/ks1/hq.jpg', embedUrl: 'https://www.youtube.com/embed/ks1' });
      await fx.admin.db.insert(contentSources).values({ tenantId: tenant.id, contentItemId: item.id, source: 'youtube', url: item.url, externalId: 'ks1' });
      await fx.admin.db.insert(enrichments).values({ tenantId: tenant.id, contentItemId: item.id, model: 'fake', version: '1', category: 'beach', language: 'en', summaries: { sq: 'Plazh i bukur', en: 'A lovely beach' } });
      await fx.admin.db.insert(engagementSnapshots).values({ tenantId: tenant.id, contentItemId: item.id, views: 1000, likes: 50, comments: 5 });

      expect((await api('/v1/places/ksamil/content')).body.items).toHaveLength(0);
      expect((await http().post(`/admin/content/${item.id}/approve`).set(as(moderator)).send({})).status).toBe(200);

      const res = await api('/v1/places/ksamil/content?lang=en');
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toMatch(/max-age=300/);
      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0]).toMatchObject({
        id: item.id,
        title: 'Title ks1',
        summary: 'A lovely beach',
        category: 'beach',
        url: item.url,
        embedUrl: 'https://www.youtube.com/embed/ks1',
        author: { name: 'Creator', handle: '@creator' },
        place: { slug: 'ksamil' },
        engagement: { views: 1000, likes: 50 },
      });
      // Lookups by id work as well, and the language is honoured.
      expect((await api(`/v1/places/${ksamil}/content?lang=sq`)).body.items[0].summary).toBe('Plazh i bukur');

      const queued = await fx.admin.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.tenantId, tenant.id));
      expect(queued.filter((d) => d.event === 'content.published' && d.contentItemId === item.id)).toHaveLength(1);

      // Unpublishing removes it from the API and queues the opposite event.
      expect((await http().post(`/admin/content/${item.id}/unpublish`).set(as(moderator)).send({})).status).toBe(200);
      expect((await api('/v1/places/ksamil/content')).body.items).toHaveLength(0);
      const after = await fx.admin.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.tenantId, tenant.id));
      expect(after.some((d) => d.event === 'content.unpublished' && d.contentItemId === item.id)).toBe(true);
    });

    it('never serves items in review, rejected or processing', async () => {
      await newItem('r1', { placeId: berat, status: 'in_review' });
      await newItem('r2', { placeId: berat, status: 'rejected' });
      await newItem('r3', { placeId: berat, status: 'processing' });
      expect((await api('/v1/places/berat/content')).body.items).toEqual([]);
      expect((await api('/v1/content?city=Berat')).body.items).toEqual([]);
    });
  });

  describe('endpoints', () => {
    it('places: filter by city ignoring accents, by type, by distance', async () => {
      await fx.admin.db.update(places).set({ geom: { x: 19.99, y: 39.77 } }).where(eq(places.id, ksamil));
      const bySarande = await api('/v1/places?city=sarande');
      expect(bySarande.body.items.map((p: { slug: string }) => p.slug)).toEqual(['sarande']);
      expect((await api('/v1/places?type=village')).body.items.map((p: { slug: string }) => p.slug)).toEqual(['ksamil']);
      const near = await api('/v1/places?near=39.78,19.99,10');
      expect(near.body.items.map((p: { slug: string }) => p.slug)).toEqual(['ksamil']);
      expect(near.body.items[0].distanceKm).toBeLessThan(5);
      expect((await api('/v1/places?near=39.78,19.99,0.1')).body.items).toEqual([]);
      expect((await api('/v1/places?near=abc')).status).toBe(400);
    });

    it('feed: category filter, trending order and paging', async () => {
      const mk = async (id: string, views: number, ageDays: number, category: string) => {
        const it = await newItem(id, { status: 'published', placeId: ksamil, publishedAt: new Date(Date.now() - ageDays * 86400_000) });
        await fx.admin.db.insert(enrichments).values({ tenantId: tenant.id, contentItemId: it.id, model: 'fake', version: '1', category, language: 'en', summaries: { sq: 'x', en: 'y' } });
        await fx.admin.db.insert(engagementSnapshots).values({ tenantId: tenant.id, contentItemId: it.id, views });
        return it.id;
      };
      const hot = await mk('f-hot', 100_000, 1, 'food');
      const old = await mk('f-old', 100_000, 200, 'food');
      const cold = await mk('f-cold', 10, 1, 'hiking');
      const trending = (await api('/v1/content?sort=trending&limit=50')).body.items.map((i: { id: string }) => i.id);
      expect(trending.indexOf(hot)).toBeLessThan(trending.indexOf(old));
      expect(trending.indexOf(old)).toBeLessThan(trending.indexOf(cold));
      expect((await api('/v1/content?category=hiking')).body.items.map((i: { id: string }) => i.id)).toEqual([cold]);
      const page = await api('/v1/content?limit=1&offset=1&sort=trending');
      expect(page.body.items).toHaveLength(1);
      expect(page.body.total).toBeGreaterThanOrEqual(3);
      expect((await api('/v1/content?limit=1000')).status).toBe(400);
      expect((await api('/v1/content?bogus=1')).status).toBe(400);
    });

    it('trends: rising hashtags against the previous period', async () => {
      for (let i = 0; i < 3; i++) await newItem(`t-new-${i}`, { status: 'published', placeId: ksamil, hashtags: ['sunset'], publishedAt: new Date(Date.now() - 1 * 86400_000) });
      await newItem('t-prev', { status: 'published', placeId: ksamil, hashtags: ['sunset'], publishedAt: new Date(Date.now() - 10 * 86400_000) });
      const res = await api('/v1/trends?period=7d');
      expect(res.status).toBe(200);
      const sunset = res.body.hashtags.find((h: { name: string }) => h.name === 'sunset');
      expect(sunset).toMatchObject({ count: 3, previous: 1, change: 2 });
      expect((await api('/v1/trends?period=3d')).status).toBe(400);
    });

    it('search: finds approved content, ignoring accents; never unapproved content', async () => {
      await newItem('s-ok', { status: 'published', placeId: berat, title: 'Kalaja e Beratit', text: 'Një qytet i bukur' });
      await newItem('s-no', { status: 'in_review', placeId: berat, title: 'Kalaja e fshehur' });
      const res = await api('/v1/search?q=qytet');
      expect(res.body.mode).toBe('text');
      expect(res.body.items.map((i: { title: string }) => i.title)).toEqual(['Kalaja e Beratit']);
      expect((await api('/v1/search?q=Nje')).body.items).toHaveLength(1);
      expect((await api('/v1/search?q=fshehur')).body.items).toHaveLength(0);
      expect((await api('/v1/search?q=a')).status).toBe(400);
    });

    describe('search by meaning', () => {
      const embedded = async (externalId: string, text: string, over: Partial<typeof contentItems.$inferInsert> = {}, model = hash.model, tenantId = tenant.id) => {
        const item = await newItem(externalId, { status: 'published', title: text, hashtags: [], ...over }, tenantId);
        const [vector] = await hash.embed([text]);
        await fx.admin.db.insert(enrichments).values({ tenantId, contentItemId: item.id, model: 'fake', version: '1', language: 'en', summaries: {}, embedding: vector!, embeddingModel: model });
        return item.id;
      };
      let beach: string, beach2: string, castle: string;

      it('orders approved items by closeness, with a score; nothing unapproved, from another model or another tenant', async () => {
        beach = await embedded('m-beach', 'calm shallow beach for swimming with children in ksamil');
        beach2 = await embedded('m-beach2', 'swimming at the beach in ksamil with children');
        castle = await embedded('m-castle', 'the old castle above the town of berat');
        await embedded('m-hidden', 'calm shallow beach for swimming with children', { status: 'in_review' });
        await embedded('m-oldmodel', 'calm shallow beach for swimming with children', {}, 'some-older-model');
        await embedded('m-other', 'calm shallow beach for swimming with children', {}, hash.model, other.id);

        const res = await api('/v1/search?mode=semantic&q=' + encodeURIComponent('beach for swimming with children'));
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ mode: 'semantic', model: hash.model, total: 3, limit: 20, offset: 0 });
        const ids = res.body.items.map((i: { id: string }) => i.id);
        expect(new Set(ids.slice(0, 2))).toEqual(new Set([beach, beach2]));
        expect(ids[2]).toBe(castle);
        const scores = res.body.items.map((i: { score: number }) => i.score);
        expect(scores[0]).toBeGreaterThan(0.5);
        expect(scores[0]).toBeGreaterThanOrEqual(scores[1]);
        expect(scores[1]).toBeGreaterThan(scores[2]);
        // The same public shape as everywhere else.
        expect(res.body.items[0]).toMatchObject({ title: expect.any(String), url: expect.stringMatching(/^https:/), source: 'youtube' });
        expect(res.headers['cache-control']).toMatch(/private/);
      });

      it('minScore cuts weak matches; paging keeps the total', async () => {
        const q = '/v1/search?mode=semantic&q=' + encodeURIComponent('beach for swimming with children');
        const strong = await api(`${q}&minScore=0.4`);
        expect(strong.body.items.map((i: { id: string }) => i.id).sort()).toEqual([beach, beach2].sort());
        expect(strong.body.total).toBe(2);
        const page2 = await api(`${q}&limit=2&offset=2`);
        expect(page2.body.items.map((i: { id: string }) => i.id)).toEqual([castle]);
        expect(page2.body.total).toBe(3);
        expect((await api(`${q}&limit=2&offset=40`)).body).toMatchObject({ items: [], total: 3 });
        expect((await api(`${q}&minScore=2`)).status).toBe(400);
        expect((await api('/v1/search?mode=fuzzy&q=beach')).status).toBe(400);
      });

      it('answers 503 when the embedding worker is away, while text search still works', async () => {
        embedderDown = true;
        try {
          const res = await api('/v1/search?mode=semantic&q=beach+swimming');
          expect(res.status).toBe(503);
          expect((await api('/v1/search?q=swimming')).status).toBe(200);
        } finally {
          embedderDown = false;
        }
      });

      it('similar: the closest approved items to one item, without the item itself', async () => {
        const res = await api(`/v1/content/${beach}/similar?limit=2`);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ id: beach, model: hash.model, total: 2, limit: 2 });
        expect(res.body.items.map((i: { id: string }) => i.id)).toEqual([beach2, castle]);
        expect(res.body.items[0].score).toBeGreaterThan(res.body.items[1].score);
        // It works while the embedding worker is away: both vectors are already stored.
        embedderDown = true;
        expect((await api(`/v1/content/${beach}/similar`)).status).toBe(200);
        embedderDown = false;
      });

      it('similar: an item without a vector has no neighbours; unknown, unapproved and foreign items are 404', async () => {
        const plain = await newItem('m-plain', { status: 'published' });
        expect((await api(`/v1/content/${plain.id}/similar`)).body).toMatchObject({ items: [], total: 0, model: null });
        const waiting = await newItem('m-waiting', { status: 'in_review' });
        expect((await api(`/v1/content/${waiting.id}/similar`)).status).toBe(404);
        expect((await api('/v1/content/00000000-0000-4000-8000-000000000000/similar')).status).toBe(404);
        expect((await api(`/v1/content/${beach}/similar`, otherKey)).status).toBe(404);
        expect((await api('/v1/content/not-an-id/similar')).status).toBe(400);
      });
    });

    it('unknown place is 404', async () => {
      expect((await api('/v1/places/nowhere/content')).status).toBe(404);
    });

    it('every documented path answers, and the description needs no key', async () => {
      const doc = await http().get('/v1/openapi.json');
      expect(doc.status).toBe(200);
      expect(doc.body.openapi).toMatch(/^3\./);
      const anyId = (await fx.admin.db.select({ id: contentItems.id }).from(contentItems).where(eq(contentItems.tenantId, tenant.id)))[0]!.id;
      await fx.admin.db.update(contentItems).set({ status: 'published' }).where(eq(contentItems.id, anyId));
      for (const path of Object.keys(openApiDocument.paths)) {
        const url = path.replace('/v1/content/{id}', `/v1/content/${anyId}`).replace('{id}', 'ksamil') + (path === '/v1/search' ? '?q=beach' : '');
        expect((await api(url)).status, path).toBe(200);
      }
    });
  });

  describe('tenant isolation', () => {
    it('one tenant never sees the other\'s places or content', async () => {
      const theirs = await newItem('theirs', { status: 'published' }, other.id);
      await fx.admin.db.insert(places).values({ tenantId: other.id, slug: 'ksamil', names: { sq: 'X', en: 'Other Ksamil' }, type: 'village', city: 'Ksamil' });
      const mine = await api('/v1/content?limit=100');
      expect(mine.body.items.map((i: { id: string }) => i.id)).not.toContain(theirs.id);
      const theirsApi = await api('/v1/content?limit=100', otherKey);
      const theirIds = theirsApi.body.items.map((i: { id: string }) => i.id);
      expect(theirIds).toContain(theirs.id);
      // Everything they see is theirs (they also own one item from the search-by-meaning tests).
      const owners = await fx.admin.db.select({ id: contentItems.id, tenantId: contentItems.tenantId }).from(contentItems).where(eq(contentItems.tenantId, other.id));
      expect(new Set(theirIds)).toEqual(new Set(owners.map((o) => o.id)));
      expect((await api('/v1/places/ksamil/content', otherKey)).body.items).toEqual([]);
      expect((await api('/v1/places', otherKey)).body.items.map((p: { name: { en: string } }) => p.name.en)).toEqual(['Other Ksamil']);
    });
  });

  describe('webhook addresses', () => {
    it('refuse private addresses unless the development flag is on', async () => {
      process.env.WEBHOOK_ALLOW_PRIVATE = '';
      const strict = await Test.createTestingModule({ imports: [AppModule] }).compile();
      const strictApp = strict.createNestApplication();
      await strictApp.init();
      try {
        const login = await request(strictApp.getHttpServer()).post('/admin/auth/login').send({ email: owner.email, password: owner.password });
        const res = await request(strictApp.getHttpServer()).post('/admin/webhooks').set('Authorization', `Bearer ${login.body.accessToken}`).send({ url: 'https://169.254.169.254/latest' });
        expect(res.status).toBe(400);
        const http1 = await request(strictApp.getHttpServer()).post('/admin/webhooks').set('Authorization', `Bearer ${login.body.accessToken}`).send({ url: 'http://example.com/hook' });
        expect(http1.status).toBe(400);
      } finally {
        await strictApp.close();
        process.env.WEBHOOK_ALLOW_PRIVATE = 'true';
      }
    });
  });

  describe('takedown', () => {
    it('removes the creator\'s items from the API, blocks them, queues unpublish webhooks, and is deadline-tracked', async () => {
      const a = await newItem('td1', { status: 'published', placeId: ksamil, authorId: creator, title: 'Secret title', text: 'body', thumbnailUrl: 'https://i.ytimg.com/x.jpg' });
      const b = await newItem('td2', { status: 'in_review', placeId: ksamil, authorId: creator });
      const visible = async () => (await api('/v1/content?limit=100')).body.items.map((i: { id: string }) => i.id);
      expect(await visible()).toContain(a.id);
      expect(await visible()).toContain(a.id);

      // Only roles with takedowns:manage.
      expect((await http().get('/admin/takedowns').set(as(viewer))).status).toBe(403);
      const created = await http().post('/admin/takedowns').set(as(owner)).send({ requester: 'The creator', requesterContact: 'creator@example.com', scope: 'author', targetId: creator });
      expect(created.status).toBe(201);
      const listed = await http().get('/admin/takedowns').set(as(owner));
      expect(listed.body.items[0]).toMatchObject({ status: 'received', open: true });
      expect(listed.body.items[0].hoursLeft).toBeGreaterThan(70);

      const done = await http().post(`/admin/takedowns/${created.body.id}/execute`).set(as(owner)).send({});
      expect(done.status).toBe(200);
      expect(done.body).toMatchObject({ authorBlocked: true });
      expect(done.body.itemsTakenDown).toBeGreaterThanOrEqual(2);

      expect(await visible()).not.toContain(a.id);
      expect((await api('/v1/search?q=Secret')).body.items).toHaveLength(0);
      const [wiped] = await fx.admin.db.select().from(contentItems).where(eq(contentItems.id, a.id));
      expect(wiped).toMatchObject({ status: 'taken_down', title: null, text: null, thumbnailUrl: null, placeId: null });
      // The identifiers stay, so the same item is recognised and refused when it returns.
      expect(wiped!.externalId).toBe('td1');
      const [author] = await fx.admin.db.select().from(authors).where(eq(authors.id, creator));
      expect(author!.blocked).toBe(true);
      const [bRow] = await fx.admin.db.select().from(contentItems).where(eq(contentItems.id, b.id));
      expect(bRow!.status).toBe('taken_down');

      const events = await fx.admin.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.contentItemId, a.id));
      expect(events.some((e) => e.event === 'content.unpublished')).toBe(true);
      const [req] = await fx.admin.db.select().from(takedownRequests).where(eq(takedownRequests.id, created.body.id));
      expect(req!.status).toBe('done');
    });
  });
});
