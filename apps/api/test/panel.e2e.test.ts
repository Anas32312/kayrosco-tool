/**
 * The endpoints behind the panel's four M5 screens: watch targets, sources, review queue
 * and dashboard. Real Postgres, a stand-in for the job queue, no provider and no Redis.
 */
import { auditLog, authors, collectionRuns, connectors, contentItems, contentSources, desc, enrichments, eq, moderationActions, placeProposals, places, tenants, watchTargets } from '@hub/db';
import { TestFixtures, dbTestsEnabled, type TestTenant, type TestUser } from '@hub/db/testing';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { parseCsv } from '../src/common/csv.js';
import { RunQueue } from '../src/queue/run-queue.js';

class FakeRunQueue extends RunQueue {
  readonly jobs: { tenantId: string; targetId: string }[] = [];
  async runNow(tenantId: string, targetId: string): Promise<boolean> {
    this.jobs.push({ tenantId, targetId });
    return true;
  }
}

describe('CSV reader', () => {
  it('reads quoted fields, doubled quotes, CRLF and skips blank lines', () => {
    expect(parseCsv('kind,source,value\r\nkeyword,youtube,"Albania, travel"\r\n\r\nkeyword,youtube,"say ""hi"""\n')).toEqual([
      ['kind', 'source', 'value'],
      ['keyword', 'youtube', 'Albania, travel'],
      ['keyword', 'youtube', 'say "hi"'],
    ]);
  });
  it('accepts ";" as written by spreadsheets in European locales, and a byte-order mark', () => {
    expect(parseCsv('﻿kind;source;value\nhashtag;youtube;ksamil')).toEqual([
      ['kind', 'source', 'value'],
      ['hashtag', 'youtube', 'ksamil'],
    ]);
  });
});

describe.skipIf(!dbTestsEnabled())('panel API', () => {
  let app: INestApplication;
  let fx: TestFixtures;
  let tenant: TestTenant;
  let other: TestTenant;
  let owner: TestUser, moderator: TestUser, analyst: TestUser, viewer: TestUser, otherOwner: TestUser;
  const tokens = new Map<string, string>();
  const queue = new FakeRunQueue();
  let ksamil: string;
  let berat: string;

  const http = () => request(app.getHttpServer());
  const as = (u: TestUser) => ({ Authorization: `Bearer ${tokens.get(u.id)!}` });
  const audit = async (action: string) => (await fx.admin.db.select().from(auditLog).where(eq(auditLog.tenantId, tenant.id)).orderBy(desc(auditLog.at), desc(auditLog.id))).filter((a) => a.action === action);

  beforeAll(async () => {
    fx = new TestFixtures();
    tenant = await fx.tenant('panel');
    other = await fx.tenant('panel-other');
    owner = await fx.user(tenant.id, 'owner');
    moderator = await fx.user(tenant.id, 'moderator');
    analyst = await fx.user(tenant.id, 'analyst');
    viewer = await fx.user(tenant.id, 'viewer');
    otherOwner = await fx.user(other.id, 'owner');
    const placeRows = await fx.admin.db
      .insert(places)
      .values([
        { tenantId: tenant.id, slug: 'ksamil', names: { sq: 'Ksamil', en: 'Ksamil' }, type: 'village', city: 'Ksamil' },
        { tenantId: tenant.id, slug: 'berat', names: { sq: 'Berat', en: 'Berat' }, type: 'city', city: 'Berat' },
      ])
      .returning({ id: places.id, slug: places.slug });
    ksamil = placeRows.find((p) => p.slug === 'ksamil')!.id;
    berat = placeRows.find((p) => p.slug === 'berat')!.id;

    // PAID_SERVICES_ENABLED is not set in the test environment: zero-spend mode.
    delete process.env.PAID_SERVICES_ENABLED;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(RunQueue).useValue(queue).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    for (const u of [owner, moderator, analyst, viewer, otherOwner]) {
      const res = await http().post('/admin/auth/login').send({ email: u.email, password: u.password });
      tokens.set(u.id, res.body.accessToken as string);
    }
  });

  afterAll(async () => {
    await app?.close();
    await fx?.cleanup();
  });

  // ------------------------------------------------------------------ watch targets

  describe('watch targets', () => {
    it('adds a hashtag target, cleaned up, and writes the audit log', async () => {
      const res = await http().post('/admin/targets').set(as(owner)).send({ kind: 'hashtag', source: 'youtube', value: '#Ksamil', placeId: ksamil, city: 'Ksamil', schedule: '6h' });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ kind: 'hashtag', source: 'youtube', value: 'ksamil', placeId: ksamil, city: 'Ksamil', schedule: '6h', active: true, note: null });
      expect((await audit('target.create'))[0]).toMatchObject({ userId: owner.id, entityId: res.body.id });

      const again = await http().post('/admin/targets').set(as(owner)).send({ kind: 'hashtag', source: 'youtube', value: 'ksamil', placeId: ksamil });
      expect(again.status).toBe(409);
    });

    it('refuses targets that cannot work, saying why', async () => {
      const bad = async (body: object) => {
        const res = await http().post('/admin/targets').set(as(owner)).send(body);
        expect(res.status).toBe(400);
        return res.body.message as string;
      };
      expect(await bad({ kind: 'site', source: 'youtube', value: 'https://example.al' })).toMatch(/source "web"/);
      expect(await bad({ kind: 'keyword', source: 'web', value: 'albania' })).toMatch(/only takes site targets/);
      expect(await bad({ kind: 'site', source: 'web', value: 'not a url' })).toMatch(/full URL/);
      expect(await bad({ kind: 'hashtag', source: 'youtube', value: 'two words' })).toMatch(/one word/);
      expect(await bad({ kind: 'keyword', source: 'youtube', value: '' })).toMatch(/value is required/);
      expect(await bad({ kind: 'place', source: 'youtube' })).toMatch(/needs a place/);
      expect(await bad({ kind: 'keyword', source: 'youtube', value: 'berat', schedule: '5m' })).toMatch(/shortest schedule/);
      expect(await bad({ kind: 'keyword', source: 'youtube', value: 'berat', schedule: 'daily' })).toMatch(/30m, 6h or 3d/);
      expect(await bad({ kind: 'keyword', source: 'youtube', value: 'berat', placeId: '00000000-0000-4000-8000-000000000000' })).toMatch(/Unknown place/);
    });

    it('lists with filters, the place, and a note on targets that cannot collect', async () => {
      await http().post('/admin/targets').set(as(owner)).send({ kind: 'hashtag', source: 'tiktok', value: 'ksamil' });
      const all = await http().get('/admin/targets').set(as(analyst));
      expect(all.status).toBe(200);
      const youtube = all.body.items.find((t: { source: string }) => t.source === 'youtube');
      expect(youtube).toMatchObject({ value: 'ksamil', place: { id: ksamil, slug: 'ksamil', name: 'Ksamil' }, lastRun: null, note: null });
      const tiktok = all.body.items.find((t: { source: string }) => t.source === 'tiktok');
      expect(tiktok.note).toBe('Paid source: off while PAID_SERVICES_ENABLED is false');

      const filtered = await http().get('/admin/targets?source=tiktok&q=ksa').set(as(analyst));
      expect(filtered.body.items).toHaveLength(1);
      expect((await http().get('/admin/targets?source=nope').set(as(analyst))).status).toBe(400);
    });

    it('pauses and resumes; a resumed target is due at once', async () => {
      const [row] = await fx.admin.db.insert(watchTargets).values({ tenantId: tenant.id, kind: 'keyword', source: 'youtube', value: 'pause me', nextRunAt: new Date('2030-01-01') }).returning();
      const paused = await http().patch(`/admin/targets/${row!.id}`).set(as(owner)).send({ active: false });
      expect(paused.status).toBe(200);
      expect(paused.body.active).toBe(false);
      const resumed = await http().patch(`/admin/targets/${row!.id}`).set(as(owner)).send({ active: true, schedule: '12h' });
      expect(resumed.body).toMatchObject({ active: true, schedule: '12h', nextRunAt: null });
      expect(await audit('target.update')).toHaveLength(2);
      expect((await http().patch(`/admin/targets/${row!.id}`).set(as(owner)).send({})).status).toBe(400);

      const removed = await http().delete(`/admin/targets/${row!.id}`).set(as(owner));
      expect(removed.status).toBe(204);
      expect((await http().delete(`/admin/targets/${row!.id}`).set(as(owner))).status).toBe(404);
    });

    it('imports a CSV: good rows in, duplicates counted, bad rows reported by line', async () => {
      const csv = [
        'kind,source,value,city,place,schedule',
        'hashtag,youtube,#Theth,Theth,,',
        'keyword,youtube,"Berat, old town",Berat,berat,1d',
        'site,web,https://blog.example.al/travel,,,',
        'hashtag,youtube,ksamil,,ksamil,', // exists already
        'hashtag,youtube,theth,,,', // repeated in this file
        'hashtag,facebook,two words,,,',
        'video,youtube,x,,,',
        'keyword,youtube,valona,,vlora-typo,',
      ].join('\n');
      const res = await http().post('/admin/targets/import').set(as(owner)).send({ csv });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ rows: 8, created: 3, duplicates: 2 });
      expect(res.body.errors).toEqual([
        { line: 7, message: expect.stringMatching(/one word/) },
        { line: 8, message: expect.stringMatching(/Unknown kind "video"/) },
        { line: 9, message: expect.stringMatching(/Unknown place "vlora-typo"/) },
      ]);
      const stored = await fx.admin.db.select().from(watchTargets).where(eq(watchTargets.tenantId, tenant.id));
      expect(stored.find((t) => t.value === 'Berat, old town')).toMatchObject({ kind: 'keyword', placeId: berat, schedule: '1d', city: 'Berat' });
      expect(stored.find((t) => t.kind === 'site')?.value).toBe('https://blog.example.al/travel');
      expect((await audit('target.import'))[0]?.after).toEqual({ rows: 8, created: 3, duplicates: 2, errors: 3 });

      expect((await http().post('/admin/targets/import').set(as(owner)).send({ csv: 'value\nx' })).body.message).toMatch(/"kind" is missing/);
      expect((await http().post('/admin/targets/import').set(as(owner)).send({ csv: 'kind,source,colour\nx,y,z' })).body.message).toMatch(/Unknown column: colour/);
    });

    it('Run now queues the job for this tenant and is audited', async () => {
      const [row] = await fx.admin.db.select().from(watchTargets).where(eq(watchTargets.tenantId, tenant.id)).limit(1);
      queue.jobs.length = 0;
      const res = await http().post(`/admin/targets/${row!.id}/run`).set(as(owner));
      expect(res.status).toBe(202);
      expect(res.body.queued).toBe(true);
      expect(queue.jobs).toEqual([{ tenantId: tenant.id, targetId: row!.id }]);
      expect((await audit('target.run_now'))[0]).toMatchObject({ entityId: row!.id, userId: owner.id });
    });

    it('roles: analysts read, only managers change; other tenants see nothing', async () => {
      const [row] = await fx.admin.db.select().from(watchTargets).where(eq(watchTargets.tenantId, tenant.id)).limit(1);
      expect((await http().get('/admin/targets').set(as(viewer))).status).toBe(403);
      expect((await http().post('/admin/targets').set(as(analyst)).send({ kind: 'keyword', source: 'youtube', value: 'x' })).status).toBe(403);
      expect((await http().post(`/admin/targets/${row!.id}/run`).set(as(moderator))).status).toBe(403);
      expect((await http().post('/admin/targets/import').set(as(moderator)).send({ csv: 'kind,source\n' })).status).toBe(403);
      expect((await http().get('/admin/targets')).status).toBe(401);

      expect((await http().get('/admin/targets').set(as(otherOwner))).body.items).toEqual([]);
      expect((await http().patch(`/admin/targets/${row!.id}`).set(as(otherOwner)).send({ active: false })).status).toBe(404);
      queue.jobs.length = 0;
      expect((await http().post(`/admin/targets/${row!.id}/run`).set(as(otherOwner))).status).toBe(404);
      expect(queue.jobs).toEqual([]);
    });
  });

  // ------------------------------------------------------------------ sources

  describe('sources', () => {
    it('lists every connector in the code, off until switched on, with zero-spend state', async () => {
      const res = await http().get('/admin/sources').set(as(analyst));
      expect(res.status).toBe(200);
      expect(res.body.paidServicesEnabled).toBe(false);
      expect(res.body.connectors.map((c: { key: string }) => c.key).sort()).toEqual(['google_places.api', 'tiktok.apify', 'web.http', 'web.playwright', 'youtube.api']);
      for (const c of res.body.connectors) expect(c).toMatchObject({ enabled: false, circuitState: 'closed', spentMonthCents: 0, lastRuns: [] });
      const byKey = Object.fromEntries(res.body.connectors.map((c: { key: string }) => [c.key, c]));
      expect(byKey['youtube.api']).toMatchObject({ billing: 'free', allowed: true, tier: 1 });
      expect(byKey['tiktok.apify']).toMatchObject({ billing: 'paid', allowed: false, tier: 2 });
      expect(byKey['google_places.api']).toMatchObject({ billing: 'paid', allowed: false });
      expect(res.body.settings.intervals.find((i: { dataType: string }) => i.dataType === 'trending')).toMatchObject({ normalMinutes: null, defaultNormalMinutes: expect.any(Number) });
    });

    it('switches a free connector on and sets budget and rate limit', async () => {
      const res = await http().patch('/admin/sources/youtube.api').set(as(owner)).send({ enabled: true, dailyBudgetCents: 0, monthlyBudgetCents: 500, rateLimitPerMinute: 30 });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ key: 'youtube.api', enabled: true, dailyBudgetCents: 0, monthlyBudgetCents: 500, rateLimitPerMinute: 30 });
      expect((await audit('source.update'))[0]).toMatchObject({ entityId: 'youtube.api', before: { enabled: false }, after: { enabled: true, rateLimitPerMinute: 30 } });
      const cleared = await http().patch('/admin/sources/youtube.api').set(as(owner)).send({ monthlyBudgetCents: null });
      expect(cleared.body.monthlyBudgetCents).toBeNull();
      expect((await http().patch('/admin/sources/youtube.api').set(as(owner)).send({ rateLimitPerMinute: 0 })).status).toBe(400);
      expect((await http().patch('/admin/sources/nope.nope').set(as(owner)).send({ enabled: true })).status).toBe(404);
    });

    it('zero spend: refuses to switch a paid connector on, or to run it, and says so', async () => {
      for (const key of ['tiktok.apify', 'google_places.api']) {
        const res = await http().patch(`/admin/sources/${key}`).set(as(owner)).send({ enabled: true });
        expect(res.status).toBe(409);
        expect(res.body.message).toBe(`PAID_SERVICES_ENABLED is false: refused to enable the paid connector ${key}. Nothing was changed and nothing was spent.`);
      }
      const rows = await fx.admin.db.select().from(connectors).where(eq(connectors.tenantId, tenant.id));
      expect(rows.filter((r) => r.enabled).map((r) => r.key)).toEqual(['youtube.api']);
      // Budgets of a paid connector can still be prepared while it is off.
      expect((await http().patch('/admin/sources/tiktok.apify').set(as(owner)).send({ monthlyBudgetCents: 1000 })).status).toBe(200);

      queue.jobs.length = 0;
      const run = await http().post('/admin/sources/tiktok.apify/run').set(as(owner));
      expect(run.status).toBe(409);
      expect(run.body.message).toMatch(/^PAID_SERVICES_ENABLED is false: refused to run the paid connector tiktok\.apify/);
      expect(queue.jobs).toEqual([]);
    });

    it('Run now on a source queues each of its active targets', async () => {
      queue.jobs.length = 0;
      const active = (await fx.admin.db.select().from(watchTargets).where(eq(watchTargets.tenantId, tenant.id))).filter((t) => t.source === 'youtube' && t.active);
      const res = await http().post('/admin/sources/youtube.api/run').set(as(owner));
      expect(res.status).toBe(202);
      expect(res.body).toEqual({ queued: active.length, targets: active.length });
      expect(queue.jobs.map((j) => j.targetId).sort()).toEqual(active.map((t) => t.id).sort());
    });

    it('shows spend, the last runs and the failure count', async () => {
      const [yt] = (await fx.admin.db.select().from(connectors).where(eq(connectors.tenantId, tenant.id))).filter((c) => c.key === 'youtube.api');
      const [target] = (await fx.admin.db.select().from(watchTargets).where(eq(watchTargets.tenantId, tenant.id))).filter((t) => t.source === 'youtube' && t.value === 'ksamil');
      const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
      await fx.admin.db.insert(collectionRuns).values([
        { tenantId: tenant.id, targetId: target!.id, connectorId: yt!.id, status: 'succeeded', startedAt: at(30), finishedAt: at(29), itemsFound: 12, costCents: '0' },
        { tenantId: tenant.id, targetId: target!.id, connectorId: yt!.id, status: 'failed', startedAt: at(10), finishedAt: at(10), error: 'quotaExceeded' },
      ]);
      const res = await http().get('/admin/sources').set(as(analyst));
      const youtube = res.body.connectors.find((c: { key: string }) => c.key === 'youtube.api');
      expect(youtube).toMatchObject({ runs24h: 2, failed24h: 1, items24h: 12, spentMonthCents: 0 });
      expect(youtube.lastRuns.map((r: { status: string }) => r.status)).toEqual(['failed', 'succeeded']);
      expect(youtube.lastRuns[0]).toMatchObject({ error: 'quotaExceeded', target: 'hashtag: ksamil' });
      const runs = await http().get('/admin/sources/youtube.api/runs?limit=1').set(as(analyst));
      expect(runs.body.items).toHaveLength(1);
    });

    it('sets frequency per data type and the tenant budget, keeping other settings', async () => {
      await fx.admin.db.update(tenants).set({ settings: { cityWeights: { Ksamil: { highSeason: 2 } } } }).where(eq(tenants.id, tenant.id));
      const res = await http().patch('/admin/sources/settings').set(as(owner)).send({ intervals: { trending: { normalMinutes: 120 } }, budget: { monthlyCents: 0 } });
      expect(res.status).toBe(200);
      expect(res.body.intervals.find((i: { dataType: string }) => i.dataType === 'trending')).toMatchObject({ normalMinutes: 120, highSeasonMinutes: null });
      expect(res.body.budget).toEqual({ dailyCents: null, monthlyCents: 0 });
      const [row] = await fx.admin.db.select().from(tenants).where(eq(tenants.id, tenant.id));
      expect(row!.settings).toEqual({ cityWeights: { Ksamil: { highSeason: 2 } }, intervals: { trending: { normalMinutes: 120 } }, budget: { monthlyCents: 0 } });

      const reset = await http().patch('/admin/sources/settings').set(as(owner)).send({ intervals: { trending: { normalMinutes: null } } });
      expect(reset.body.intervals.find((i: { dataType: string }) => i.dataType === 'trending').normalMinutes).toBeNull();
      expect((await http().patch('/admin/sources/settings').set(as(owner)).send({ intervals: { trending: { normalMinutes: 5 } } })).status).toBe(400);
      expect((await http().patch('/admin/sources/settings').set(as(owner)).send({ intervals: { weekly: { normalMinutes: 60 } } })).status).toBe(400);
      expect((await audit('settings.update')).length).toBe(2);
    });

    it('roles: moderators and analysts read, only admins change', async () => {
      expect((await http().get('/admin/sources').set(as(moderator))).status).toBe(200);
      expect((await http().get('/admin/sources').set(as(viewer))).status).toBe(403);
      expect((await http().patch('/admin/sources/youtube.api').set(as(moderator)).send({ enabled: false })).status).toBe(403);
      expect((await http().patch('/admin/sources/settings').set(as(analyst)).send({ budget: { monthlyCents: 1 } })).status).toBe(403);
      expect((await http().post('/admin/sources/youtube.api/run').set(as(analyst))).status).toBe(403);
      // Another tenant has its own rows, all off.
      const theirs = await http().get('/admin/sources').set(as(otherOwner));
      expect(theirs.body.connectors.every((c: { enabled: boolean }) => !c.enabled)).toBe(true);
    });
  });

  // ------------------------------------------------------------------ review queue

  describe('review queue', () => {
    let n = 0;
    async function item(over: Partial<typeof contentItems.$inferInsert> = {}, tenantId = tenant.id) {
      n++;
      const externalId = over.externalId ?? `vid-${n}`;
      const [row] = await fx.admin.db
        .insert(contentItems)
        .values({ tenantId, type: 'video', source: 'youtube', externalId, url: `https://www.youtube.com/watch?v=${externalId}`, embedUrl: `https://www.youtube.com/embed/${externalId}`, title: `Video ${n}`, text: 'Ksamil beach', status: 'in_review', quality: 0.5, ...over })
        .returning();
      await fx.admin.db.insert(contentSources).values({ tenantId, contentItemId: row!.id, source: row!.source, externalId, url: row!.url });
      return row!;
    }
    const enrich = (itemId: string, over: Partial<typeof enrichments.$inferInsert> = {}) =>
      fx.admin.db.insert(enrichments).values({ tenantId: tenant.id, contentItemId: itemId, model: 'fake-deterministic', version: '1', category: 'beach', sentiment: 0.6, summaries: { sq: 'Plazh', en: 'Beach', it: 'Spiaggia', de: 'Strand' }, topics: ['beach'], language: 'en', ...over });
    const statusOf = async (id: string) => (await fx.admin.db.select().from(contentItems).where(eq(contentItems.id, id)))[0]!.status;
    const history = (id: string) => fx.admin.db.select().from(moderationActions).where(eq(moderationActions.contentItemId, id)).orderBy(desc(moderationActions.at));

    beforeEach(async () => {
      await fx.admin.db.delete(contentItems).where(eq(contentItems.tenantId, tenant.id));
    });

    it('lists what waits for review, best first, with everything a card shows', async () => {
      const [author] = await fx.admin.db.insert(authors).values({ tenantId: tenant.id, source: 'youtube', handle: `UC-${Date.now()}`, displayName: 'Balkan Trips', followers: 1200 }).returning();
      const low = await item({ quality: 0.2 });
      const high = await item({ quality: 0.9, placeId: ksamil, placeConfidence: 0.85, placeMethod: 'hashtag', authorId: author!.id, hashtags: ['ksamil'], thumbnailUrl: 'https://i.ytimg.com/vi/x/hqdefault.jpg' });
      await item({ status: 'published' });
      await item({ status: 'processing' });
      await enrich(high.id);

      const res = await http().get('/admin/content').set(as(viewer));
      expect(res.status).toBe(200);
      expect(res.body.items.map((i: { id: string }) => i.id)).toEqual([high.id, low.id]);
      expect(res.body.total).toBe(2);
      expect(res.body.counts).toEqual({ in_review: 2, published: 1, processing: 1 });
      expect(res.body.items[0]).toMatchObject({
        status: 'in_review',
        source: 'youtube',
        embedUrl: expect.stringContaining('/embed/'),
        thumbnailUrl: 'https://i.ytimg.com/vi/x/hqdefault.jpg',
        quality: 0.9,
        hashtags: ['ksamil'],
        place: { id: ksamil, name: 'Ksamil', confidence: 0.85, method: 'hashtag' },
        author: { displayName: 'Balkan Trips', followers: 1200 },
        enrichment: { category: 'beach', sentiment: 0.6, summaries: { en: 'Beach', sq: 'Plazh' }, model: 'fake-deterministic', edited: false },
        sources: [{ source: 'youtube' }],
      });
      expect(res.body.items[1]).toMatchObject({ place: null, author: null, enrichment: null });
      expect(JSON.stringify(res.body)).not.toContain('embedding');

      expect((await http().get('/admin/content?noPlace=true').set(as(viewer))).body.items.map((i: { id: string }) => i.id)).toEqual([low.id]);
      expect((await http().get(`/admin/content?placeId=${ksamil}`).set(as(viewer))).body.total).toBe(1);
      expect((await http().get('/admin/content?status=published').set(as(viewer))).body.total).toBe(1);
      expect((await http().get('/admin/content?limit=1&offset=1').set(as(viewer))).body.items.map((i: { id: string }) => i.id)).toEqual([low.id]);
    });

    it('approve publishes, with a history entry and an audit row', async () => {
      const it1 = await item();
      const res = await http().post(`/admin/content/${it1.id}/approve`).set(as(moderator)).send({ note: 'good one' });
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('published');
      expect(res.body.history[0]).toMatchObject({ action: 'approve', note: 'good one', user: 'Test moderator' });
      expect(await statusOf(it1.id)).toBe('published');
      expect((await audit('content.approve'))[0]).toMatchObject({ entityId: it1.id, userId: moderator.id, before: { status: 'in_review' }, after: { status: 'published' } });

      // Approving twice is refused: nothing is published or logged a second time.
      const again = await http().post(`/admin/content/${it1.id}/approve`).set(as(moderator)).send({});
      expect(again.status).toBe(409);
      expect(await history(it1.id)).toHaveLength(1);
    });

    it('reject, unpublish and approving again follow the allowed order', async () => {
      const it1 = await item();
      expect((await http().post(`/admin/content/${it1.id}/unpublish`).set(as(moderator)).send({})).status).toBe(409);
      expect((await http().post(`/admin/content/${it1.id}/reject`).set(as(moderator)).send({ note: 'advert' })).body.status).toBe('rejected');
      expect((await http().post(`/admin/content/${it1.id}/approve`).set(as(moderator)).send({})).body.status).toBe('published');
      expect((await http().post(`/admin/content/${it1.id}/unpublish`).set(as(moderator)).send({})).body.status).toBe('unpublished');
      expect((await history(it1.id)).map((h) => h.action)).toEqual(expect.arrayContaining(['reject', 'approve', 'unpublish']));
    });

    it('an item that was taken down or is still processing cannot be acted on', async () => {
      const down = await item({ status: 'taken_down' });
      const processing = await item({ status: 'processing' });
      for (const path of ['approve', 'reject', 'unpublish']) {
        const res = await http().post(`/admin/content/${down.id}/${path}`).set(as(owner)).send({});
        expect(res.status).toBe(409);
        expect(res.body.message).toMatch(/taken down/);
      }
      expect((await http().patch(`/admin/content/${down.id}`).set(as(owner)).send({ title: 'x' })).status).toBe(409);
      expect((await http().post(`/admin/content/${down.id}/place`).set(as(owner)).send({ placeId: ksamil })).status).toBe(409);
      expect((await http().post(`/admin/content/${processing.id}/approve`).set(as(owner)).send({})).status).toBe(409);
      expect(await statusOf(down.id)).toBe('taken_down');
    });

    it('edit: the moderator’s title, category and summaries win; the machine’s row is kept', async () => {
      const it1 = await item();
      await enrich(it1.id);
      const res = await http().patch(`/admin/content/${it1.id}`).set(as(moderator)).send({ title: '  Ksamil in June ', category: 'hotel', summaries: { en: 'A calm beach before the season.' } });
      expect(res.status).toBe(200);
      expect(res.body.title).toBe('Ksamil in June');
      expect(res.body.enrichment).toMatchObject({ category: 'hotel', edited: true, summaries: { en: 'A calm beach before the season.', sq: 'Plazh', it: 'Spiaggia' }, sentiment: 0.6 });
      const rows = await fx.admin.db.select().from(enrichments).where(eq(enrichments.contentItemId, it1.id));
      expect(rows.map((r) => r.model).sort()).toEqual(['fake-deterministic', 'moderator']);
      expect(rows.find((r) => r.model === 'fake-deterministic')).toMatchObject({ category: 'beach', summaries: { en: 'Beach' } });

      // Emptying a summary goes back to the machine's text.
      const back = await http().patch(`/admin/content/${it1.id}`).set(as(moderator)).send({ summaries: { en: '' } });
      expect(back.body.enrichment.summaries.en).toBe('Beach');
      expect((await http().patch(`/admin/content/${it1.id}`).set(as(moderator)).send({})).status).toBe(400);
      expect((await http().patch(`/admin/content/${it1.id}`).set(as(moderator)).send({ category: 'sport' })).status).toBe(400);
      expect((await history(it1.id)).map((h) => h.action)).toEqual(['edit', 'edit']);
    });

    it('change place: set by a person, or cleared', async () => {
      const it1 = await item({ placeId: ksamil, placeConfidence: 0.55, placeMethod: 'text' });
      const res = await http().post(`/admin/content/${it1.id}/place`).set(as(moderator)).send({ placeId: berat });
      expect(res.body.place).toMatchObject({ id: berat, name: 'Berat', confidence: 1, method: 'moderator' });
      expect((await audit('content.change_place'))[0]).toMatchObject({ before: { placeId: ksamil, method: 'text' }, after: { placeId: berat } });
      expect((await http().post(`/admin/content/${it1.id}/place`).set(as(moderator)).send({ placeId: null })).body.place).toBeNull();
      expect((await http().post(`/admin/content/${it1.id}/place`).set(as(moderator)).send({ placeId: '00000000-0000-4000-8000-000000000000' })).status).toBe(400);
    });

    it('merge: the duplicate’s links move to the kept item and the duplicate is rejected', async () => {
      const kept = await item({ externalId: 'yt-original' });
      const duplicate = await item({ source: 'tiktok', externalId: 'tt-repost', url: 'https://www.tiktok.com/@a/video/1' });
      const res = await http().post(`/admin/content/${duplicate.id}/merge`).set(as(moderator)).send({ intoId: kept.id });
      expect(res.status).toBe(200);
      expect(res.body.id).toBe(kept.id);
      expect(res.body.sources.map((s: { source: string }) => s.source).sort()).toEqual(['tiktok', 'youtube']);

      const [after] = await fx.admin.db.select().from(contentItems).where(eq(contentItems.id, duplicate.id));
      expect(after).toMatchObject({ status: 'rejected', metadata: { mergedInto: kept.id } });
      expect((await history(duplicate.id))[0]).toMatchObject({ action: 'merge', note: `Merged into ${kept.id}` });
      const view = await http().get(`/admin/content/${duplicate.id}`).set(as(viewer));
      expect(view.body).toMatchObject({ mergedInto: kept.id, sources: [] });

      expect((await http().post(`/admin/content/${kept.id}/merge`).set(as(moderator)).send({ intoId: kept.id })).status).toBe(400);
      expect((await http().post(`/admin/content/${kept.id}/merge`).set(as(moderator)).send({ intoId: duplicate.id })).status).toBe(409);
    });

    it('offers likely duplicates by similarity hash', async () => {
      const a = await item({ simhash: 'ffffffffffffffff' });
      const near = await item({ simhash: 'fffffffffffffff0' });
      await item({ simhash: '0000000000000000' });
      await item({ simhash: 'ffffffffffffffff', status: 'rejected' });
      const res = await http().get(`/admin/content/${a.id}/similar`).set(as(viewer));
      expect(res.body.items).toEqual([expect.objectContaining({ id: near.id, distance: 4 })]);
    });

    it('roles: viewers read, moderators act; other tenants get 404', async () => {
      const it1 = await item();
      expect((await http().get(`/admin/content/${it1.id}`).set(as(viewer))).status).toBe(200);
      expect((await http().post(`/admin/content/${it1.id}/approve`).set(as(viewer)).send({})).status).toBe(403);
      expect((await http().post(`/admin/content/${it1.id}/approve`).set(as(analyst)).send({})).status).toBe(403);
      expect((await http().patch(`/admin/content/${it1.id}`).set(as(analyst)).send({ title: 'x' })).status).toBe(403);

      expect((await http().get(`/admin/content/${it1.id}`).set(as(otherOwner))).status).toBe(404);
      expect((await http().post(`/admin/content/${it1.id}/approve`).set(as(otherOwner)).send({})).status).toBe(404);
      expect((await http().get('/admin/content').set(as(otherOwner))).body.total).toBe(0);
      // An item of another tenant cannot be merged into.
      const theirs = await item({}, other.id);
      expect((await http().post(`/admin/content/${it1.id}/merge`).set(as(moderator)).send({ intoId: theirs.id })).status).toBe(400);
      expect(await statusOf(it1.id)).toBe('in_review');
    });
  });

  // ------------------------------------------------------------------ dashboard and places

  describe('dashboard', () => {
    it('counts content for everyone; money and connector health only for roles that see sources', async () => {
      await fx.admin.db.delete(contentItems).where(eq(contentItems.tenantId, tenant.id));
      const base = { tenantId: tenant.id, type: 'video' as const, source: 'youtube' as const, url: 'https://www.youtube.com/watch?v=d' };
      await fx.admin.db.insert(contentItems).values([
        { ...base, externalId: 'd1', status: 'in_review', placeId: ksamil },
        { ...base, externalId: 'd2', status: 'in_review' },
        { ...base, externalId: 'd3', status: 'published' },
        { ...base, externalId: 'd4', status: 'rejected', createdAt: new Date(Date.now() - 3 * 24 * 3600_000) },
      ]);
      await fx.admin.db.update(tenants).set({ settings: { budget: { monthlyCents: 1000 } } }).where(eq(tenants.id, tenant.id));
      const [yt] = (await fx.admin.db.select().from(connectors).where(eq(connectors.tenantId, tenant.id))).filter((c) => c.key === 'youtube.api');
      const [web] = (await fx.admin.db.select().from(connectors).where(eq(connectors.tenantId, tenant.id))).filter((c) => c.key === 'web.http');
      const [target] = await fx.admin.db.select().from(watchTargets).where(eq(watchTargets.tenantId, tenant.id)).limit(1);
      await fx.admin.db.delete(collectionRuns).where(eq(collectionRuns.tenantId, tenant.id));
      await fx.admin.db.insert(collectionRuns).values([
        { tenantId: tenant.id, targetId: target!.id, connectorId: yt!.id, status: 'succeeded', costCents: '850', itemsFound: 3 },
        { tenantId: tenant.id, targetId: target!.id, connectorId: web!.id, status: 'failed', error: 'robots.txt disallows this path' },
      ]);

      const res = await http().get('/admin/dashboard').set(as(analyst));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ collectedToday: 3, inReview: 2, inReviewWithoutPlace: 1, published: 1, rejected: 1, processing: 0, paidServicesEnabled: false });
      expect(res.body.collectedPerDay).toHaveLength(14);
      expect(res.body.collectedPerDay.at(-1).items).toBe(3);
      expect(res.body.collectedPerDay.reduce((sum: number, d: { items: number }) => sum + d.items, 0)).toBe(4);
      expect(res.body.cost).toEqual({ monthCents: 850, todayCents: 850, monthlyBudgetCents: 1000, level: 'warn' });
      expect(res.body.connectors).toMatchObject({ enabled: 1, total: 5, runsToday: 2, failedToday: 1 });
      expect(res.body.connectors.failing).toEqual([expect.objectContaining({ key: 'web.http', name: 'Websites (plain HTTP)', lastError: 'robots.txt disallows this path' })]);

      const forViewer = await http().get('/admin/dashboard').set(as(viewer));
      expect(forViewer.body).toMatchObject({ inReview: 2, cost: null, connectors: null });
      expect((await http().get('/admin/dashboard')).status).toBe(401);
      // The other tenant sees only its own single item (created in the review tests), none of ours.
      expect((await http().get('/admin/dashboard').set(as(otherOwner))).body).toMatchObject({ collectedToday: 1, inReview: 1, published: 0, rejected: 0, cost: { monthCents: 0 } });
    });
  });

  it('places: adding, editing and hiding, with roles, checks and audit', async () => {
    // Viewers and analysts cannot manage places.
    expect((await http().get('/admin/places/manage').set(as(viewer))).status).toBe(403);
    expect((await http().post('/admin/places').set(as(analyst)).send({ slug: 'x-y', names: { sq: 'X' }, type: 'beach' })).status).toBe(403);

    const made = await http().post('/admin/places').set(as(moderator)).send({ slug: 'syri-i-kalter', names: { sq: 'Syri i Kaltër', en: 'Blue Eye' }, type: 'attraction', region: 'Vlorë', lat: 39.9236, lon: 20.1928, aliases: ['#BlueEye', 'blueeye', 'syriikalter'] });
    expect(made.status).toBe(201);
    const listed = async () => (await http().get('/admin/places/manage').set(as(moderator))).body.items.find((p: { id: string }) => p.id === made.body.id);
    const created = await listed();
    expect(created).toMatchObject({ slug: 'syri-i-kalter', names: { sq: 'Syri i Kaltër', en: 'Blue Eye' }, type: 'attraction', active: true, aliases: ['blueeye', 'syriikalter'], published: 0 });
    expect(created.lat).toBeCloseTo(39.9236, 4);
    expect(created.lon).toBeCloseTo(20.1928, 4);
    expect((await audit('place.create'))[0]).toMatchObject({ entityId: made.body.id, userId: moderator.id });

    // Bad input is refused with a reason.
    expect((await http().post('/admin/places').set(as(moderator)).send({ slug: 'syri-i-kalter', names: { sq: 'Again' }, type: 'attraction' })).status).toBe(409);
    expect((await http().post('/admin/places').set(as(moderator)).send({ slug: 'Bad Slug', names: { sq: 'A' }, type: 'beach' })).status).toBe(400);
    expect((await http().post('/admin/places').set(as(moderator)).send({ slug: 'half', names: { sq: 'A' }, type: 'beach', lat: 40 })).status).toBe(400);
    expect((await http().post('/admin/places').set(as(moderator)).send({ slug: 'far', names: { sq: 'A' }, type: 'beach', lat: 400, lon: 20 })).status).toBe(400);
    expect((await http().patch(`/admin/places/${made.body.id}`).set(as(moderator)).send({})).status).toBe(400);
    expect((await http().patch(`/admin/places/${made.body.id}`).set(as(moderator)).send({ slug: 'new-slug' })).status).toBe(400);

    // Editing, then hiding: a hidden place leaves the pickers but stays in the editing list.
    expect((await http().patch(`/admin/places/${made.body.id}`).set(as(moderator)).send({ names: { sq: 'Syri i Kaltër', en: 'The Blue Eye' }, city: 'Muzinë', lat: null, lon: null })).status).toBe(200);
    expect(await listed()).toMatchObject({ names: { en: 'The Blue Eye' }, city: 'Muzinë', lat: null, lon: null });
    expect((await http().patch(`/admin/places/${made.body.id}`).set(as(moderator)).send({ active: false })).status).toBe(200);
    expect((await http().get('/admin/places').set(as(viewer))).body.items.map((p: { slug: string }) => p.slug)).not.toContain('syri-i-kalter');
    expect(await listed()).toMatchObject({ active: false });
    expect((await audit('place.update')).length).toBeGreaterThanOrEqual(2);

    // The Google place ID: stored with the day it was entered; a malformed one is refused; it can be cleared.
    expect((await listed()).googlePlaceId).toBeNull();
    expect((await http().patch(`/admin/places/${made.body.id}`).set(as(moderator)).send({ googlePlaceId: 'not a place id!' })).status).toBe(400);
    expect((await http().patch(`/admin/places/${made.body.id}`).set(as(moderator)).send({ googlePlaceId: 'ChIJ05IRjKHxEQ0RJLV_5NLdK2w' })).status).toBe(200);
    const withId = await listed();
    expect(withId.googlePlaceId).toBe('ChIJ05IRjKHxEQ0RJLV_5NLdK2w');
    expect(Date.now() - Date.parse(withId.googlePlaceIdCheckedAt)).toBeLessThan(60_000);
    expect((await http().patch(`/admin/places/${made.body.id}`).set(as(moderator)).send({ googlePlaceId: null })).status).toBe(200);
    expect(await listed()).toMatchObject({ googlePlaceId: null, googlePlaceIdCheckedAt: null });

    // Another tenant can neither see nor change it.
    expect((await http().patch(`/admin/places/${made.body.id}`).set(as(otherOwner)).send({ active: true })).status).toBe(404);
    expect((await http().get('/admin/places/manage').set(as(otherOwner))).body.items).toEqual([]);
    await fx.admin.db.delete(places).where(eq(places.id, made.body.id));
  });

  it('proposed places: pages of a place section are proposed, then accepted, merged or rejected by a person', async () => {
    const site = 'https://turizmi.example.al';
    const made = await http().post('/admin/targets').set(as(owner)).send({ kind: 'site', source: 'web', value: `${site}/atraksionet-sitemap.xml` });
    expect(made.status).toBe(201);
    expect(made.body.placesType).toBeNull();
    // Only a site can be a section of place pages.
    expect((await http().post('/admin/targets').set(as(owner)).send({ kind: 'hashtag', source: 'youtube', value: 'kalaja', placesType: 'attraction' })).status).toBe(400);

    const page = (slug: string, title: string, text: string, over: Partial<typeof contentItems.$inferInsert> = {}) =>
      ({ tenantId: tenant.id, type: 'article' as const, source: 'web' as const, externalId: `${site}/${slug}`, url: `${site}/${slug}`, title, text, status: 'in_review' as const, targetId: made.body.id, ...over });
    const [berat] = await fx.admin.db.select().from(places).where(eq(places.slug, 'berat'));
    await fx.admin.db.insert(contentItems).values([
      page('xhamia-e-plumbit', 'Xhamia e Plumbit', 'Xhamia e Plumbit u ndërtua në shekullin e tetëmbëdhjetë.'),
      page('kalaja', 'Kalaja e Beratit', 'Kalaja ngrihet mbi qytetin e Beratit dhe mbi lumin Osum.', { placeId: berat!.id, placeConfidence: 0.75, placeMethod: 'title' }),
      page('qyteti-i-beratit', 'Qyteti i një mbi një dritareve', 'Një emër tjetër për qytetin.'),
      page('lista', 'Dyqan suveniresh', 'Jo një vend.'),
      // Named exactly like a place the catalogue has: nothing to propose.
      page('ksamil', 'Ksamil', 'Plazhe dhe ishuj.'),
      // An ordinary article that mentions the mosque, waiting for review, not linked yet.
      { ...page('lajm', 'Restaurohet një monument', 'Punimet në Xhaminë e Plumbit përfundojnë këtë vit, njoftoi bashkia.'), targetId: null },
    ]);

    // Marking the target proposes the places of what it already brought in.
    expect((await http().patch(`/admin/targets/${made.body.id}`).set(as(analyst)).send({ placesType: 'attraction' })).status).toBe(403);
    const marked = await http().patch(`/admin/targets/${made.body.id}`).set(as(owner)).send({ placesType: 'attraction' });
    expect(marked.body).toMatchObject({ placesType: 'attraction', proposed: 4 });

    expect((await http().get('/admin/places/proposals').set(as(viewer))).status).toBe(403);
    const open = async () => (await http().get('/admin/places/proposals').set(as(moderator))).body.items as { id: string; name: string; type: string; city: string | null; sourceUrl: string; suggestedSlug: string }[];
    const listed = await open();
    expect(listed.map((p) => p.name)).toEqual(['Dyqan suveniresh', 'Kalaja e Beratit', 'Qyteti i një mbi një dritareve', 'Xhamia e Plumbit']);
    const byName = (name: string) => listed.find((p) => p.name === name)!;
    expect(byName('Xhamia e Plumbit')).toMatchObject({ type: 'attraction', city: null, sourceUrl: `${site}/xhamia-e-plumbit`, suggestedSlug: 'xhamia-e-plumbit' });
    // The page was linked to Berat when collected: the proposal carries the city.
    expect(byName('Kalaja e Beratit')).toMatchObject({ city: 'Berat', suggestedSlug: 'kalaja-e-beratit' });

    // Accept: a place is made, its own page belongs to it, and the waiting article that names it is linked.
    const mosque = byName('Xhamia e Plumbit');
    expect((await http().post(`/admin/places/proposals/${mosque.id}/accept`).set(as(moderator)).send({ slug: 'Bad Slug', names: { sq: mosque.name }, type: 'attraction' })).status).toBe(400);
    expect((await http().post(`/admin/places/proposals/${mosque.id}/accept`).set(as(moderator)).send({ slug: 'berat', names: { sq: mosque.name }, type: 'attraction' })).status).toBe(409);
    const accepted = await http().post(`/admin/places/proposals/${mosque.id}/accept`).set(as(moderator)).send({ slug: mosque.suggestedSlug, names: { sq: mosque.name, en: 'Lead Mosque' }, type: 'attraction', city: 'Shkodër' });
    expect(accepted.status).toBe(201);
    // Two waiting items gain a place: the article naming the mosque, and the page titled "Ksamil".
    expect(accepted.body.relinked).toMatchObject({ linked: 2, changed: 0 });
    const items = async () => fx.admin.db.select().from(contentItems).where(eq(contentItems.tenantId, tenant.id));
    const item = async (slug: string) => (await items()).find((i) => i.url === `${site}/${slug}`)!;
    expect(await item('xhamia-e-plumbit')).toMatchObject({ placeId: accepted.body.id, placeMethod: 'page', placeConfidence: 1 });
    expect(await item('lajm')).toMatchObject({ placeId: accepted.body.id, placeMethod: 'text' });
    expect((await audit('place.proposal_accept'))[0]).toMatchObject({ entityId: accepted.body.id, userId: moderator.id });
    // Decided once.
    expect((await http().post(`/admin/places/proposals/${mosque.id}/accept`).set(as(moderator)).send({ slug: 'again', names: { sq: 'Again' }, type: 'attraction' })).status).toBe(404);

    // Merge: another name for a place we have. The name becomes a spelling of it.
    const nickname = byName('Qyteti i një mbi një dritareve');
    expect((await http().post(`/admin/places/proposals/${nickname.id}/merge`).set(as(moderator)).send({ placeId: accepted.body.id.replace(/.$/, '0') })).status).toBe(404);
    expect((await http().post(`/admin/places/proposals/${nickname.id}/merge`).set(as(moderator)).send({ placeId: berat!.id })).status).toBe(201);
    const [beratNow] = await fx.admin.db.select().from(places).where(eq(places.id, berat!.id));
    expect(beratNow!.aliases).toContain('qyteti i një mbi një dritareve');
    expect(await item('qyteti-i-beratit')).toMatchObject({ placeId: berat!.id, placeMethod: 'page' });

    // Reject: gone from the list, and never proposed again.
    expect((await http().post(`/admin/places/proposals/${byName('Dyqan suveniresh').id}/reject`).set(as(moderator))).status).toBe(204);
    expect((await open()).map((p) => p.name)).toEqual(['Kalaja e Beratit']);
    await http().patch(`/admin/targets/${made.body.id}`).set(as(owner)).send({ placesType: null });
    expect((await http().patch(`/admin/targets/${made.body.id}`).set(as(owner)).send({ placesType: 'attraction' })).body.proposed).toBe(0);

    // Re-check by hand after editing spellings: a moderator's own choice is never overwritten.
    await fx.admin.db.update(contentItems).set({ placeId: berat!.id, placeMethod: 'moderator', placeConfidence: 1 }).where(eq(contentItems.url, `${site}/lajm`));
    const again = await http().post('/admin/places/relink').set(as(moderator));
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ linked: 0, changed: 0 });
    expect(await item('lajm')).toMatchObject({ placeId: berat!.id, placeMethod: 'moderator' });
    expect((await http().post('/admin/places/relink').set(as(viewer))).status).toBe(403);

    // Another tenant sees none of it.
    expect((await http().get('/admin/places/proposals').set(as(otherOwner))).body.items).toEqual([]);
    expect((await http().post(`/admin/places/proposals/${byName('Kalaja e Beratit').id}/reject`).set(as(otherOwner))).status).toBe(404);

    await fx.admin.db.delete(contentItems).where(eq(contentItems.targetId, made.body.id));
    await fx.admin.db.delete(contentItems).where(eq(contentItems.url, `${site}/lajm`));
    await fx.admin.db.delete(placeProposals).where(eq(placeProposals.tenantId, tenant.id));
    await fx.admin.db.delete(places).where(eq(places.id, accepted.body.id));
    await fx.admin.db.update(places).set({ aliases: [] }).where(eq(places.id, berat!.id));
    await fx.admin.db.delete(watchTargets).where(eq(watchTargets.id, made.body.id));
  });

  it('places: the picker list, per tenant', async () => {
    const res = await http().get('/admin/places').set(as(viewer));
    expect(res.body.items.map((p: { slug: string }) => p.slug)).toEqual(['berat', 'ksamil']);
    expect(res.body.items[0]).toMatchObject({ name: 'Berat', type: 'city' });
    expect((await http().get('/admin/places').set(as(otherOwner))).body.items).toEqual([]);
  });
});
