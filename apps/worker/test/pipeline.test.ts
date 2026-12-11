/**
 * The pipeline end to end, with fake connectors and no network:
 * a "#ksamil" watch target is collected, stored raw, normalised, deduplicated, linked
 * to the place, enriched and lands in the review queue.
 */
import { FakeConnector, fakeClock } from '@hub/connectors/testing';
import { authors, contentItems, contentSources, createDb, engagementSnapshots, enrichments, eq, places, sql, watchTargets, type DbHandle, placeProposals } from '@hub/db';
import { TestFixtures, dbTestsEnabled, type TestTenant } from '@hub/db/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { processCollectJob } from '../src/collect.js';
import { HashEmbedder } from '../src/pipeline/embeddings.js';
import { processEnrichJob, type EnrichDeps } from '../src/pipeline/enrich.js';
import { FakeEnrichmentProvider } from '../src/pipeline/enrichment.js';
import { processIngestJob, requeueUnenriched, type IngestOutcome } from '../src/pipeline/ingest.js';
import { InMemoryRawStore, rawKey } from '../src/pipeline/raw-store.js';
import { InMemoryJobQueue, type IngestPayload } from '../src/queue.js';
import { createSharedState } from '../src/router-state.js';
import { tiktokRow, webPage, youtubeVideo } from './samples.js';

describe.skipIf(!dbTestsEnabled())('pipeline', () => {
  let fx: TestFixtures;
  let app: DbHandle;
  let tenant: TestTenant;
  let other: TestTenant;
  let ksamilId: string;
  let targetId: string;
  const clock = fakeClock();

  beforeAll(async () => {
    fx = new TestFixtures();
    app = createDb(process.env.DATABASE_URL!, { max: 4 });
    other = await fx.tenant('pipeline-other');
  });
  afterAll(async () => {
    await app?.close();
    await fx?.cleanup();
  });
  beforeEach(async () => {
    tenant = await fx.tenant('pipeline');
    const rows = await fx.admin.db
      .insert(places)
      .values([
        { tenantId: tenant.id, slug: 'ksamil', names: { sq: 'Ksamil', en: 'Ksamil' }, aliases: ['ksamili'], type: 'village', city: 'Sarandë' },
        { tenantId: tenant.id, slug: 'sarande', names: { sq: 'Sarandë', en: 'Saranda' }, type: 'city', city: 'Sarandë' },
        { tenantId: tenant.id, slug: 'theth', names: { sq: 'Theth' }, type: 'village' },
      ])
      .returning();
    ksamilId = rows.find((r) => r.slug === 'ksamil')!.id;
    const [target] = await fx.admin.db.insert(watchTargets).values({ tenantId: tenant.id, kind: 'hashtag', source: 'youtube', value: 'ksamil' }).returning();
    targetId = target!.id;
  });

  function world() {
    const raw = new InMemoryRawStore();
    const queue = new InMemoryJobQueue();
    const enrichDeps: EnrichDeps = { db: app.db, raw, provider: new FakeEnrichmentProvider(), embedder: new HashEmbedder(), now: clock.now };
    /** Runs every queued ingest and enrich job once, like the workers would. */
    const drain = async () => {
      const ingested: IngestOutcome[] = [];
      for (const [id, job] of [...queue.ingest]) {
        ingested.push(await processIngestJob({ db: app.db, raw, queue, now: clock.now }, job));
        queue.ingest.delete(id);
      }
      for (const [id, job] of [...queue.enrich]) {
        await processEnrichJob(enrichDeps, job);
        queue.enrich.delete(id);
      }
      return ingested;
    };
    const collect = (connector: FakeConnector, target = targetId) =>
      processCollectJob(
        { db: app.db, queue, raw, connectors: [connector], shared: createSharedState(clock.now, clock.sleep), now: clock.now, sleep: clock.sleep, maxItems: 50, enableNewConnectors: true },
        { tenantId: tenant.id, targetId: target, reason: 'schedule' },
      );
    /** One item straight into the ingest step, as if a connector had delivered it. */
    const ingest = async (source: IngestPayload['source'], externalId: string, payload: unknown, over: Partial<IngestPayload> = {}) => {
      const key = rawKey({ tenantId: tenant.id, source, externalId });
      await raw.put(key, payload);
      const retention = source === 'web' ? 'summary_and_link' : 'metadata_and_link';
      return processIngestJob({ db: app.db, raw, queue, now: clock.now }, { tenantId: tenant.id, targetId, connectorId: `${source}.fake`, source, externalId, retention, rawKey: key, collectedAt: new Date(clock.now()).toISOString(), ...over });
    };
    return { raw, queue, drain, collect, ingest, enrichDeps };
  }
  const youtubeConnector = (ids: string[]) =>
    new FakeConnector({ id: 'youtube.fake', source: 'youtube', tier: 1, script: [{ items: ids.map((id, i) => ({ externalId: id, publishedAt: `2026-07-1${i}T09:00:00Z`, payload: youtubeVideo(id, i === 0 ? {} : { snippet: { ...(youtubeVideo(id).snippet as object), title: `Video ${id} from Theth`, description: `A completely different video number ${id} about hiking in the Albanian Alps near Theth with a long walk to the waterfall and back before dark.` } }) })) }] });
  const items = () => fx.admin.db.select().from(contentItems).where(eq(contentItems.tenantId, tenant.id));
  const item = async (externalId: string) => (await items()).find((i) => i.externalId === externalId)!;

  it('#ksamil: collected, stored raw, normalised, linked to the place, enriched, and waiting for review', async () => {
    const w = world();
    const outcome = await w.collect(youtubeConnector(['ks1']));
    expect(outcome).toMatchObject({ status: 'succeeded', items: 1 });

    // Raw first: the payload is in object storage and the queue carries only its key.
    const key = rawKey({ tenantId: tenant.id, source: 'youtube', externalId: 'ks1' });
    expect(await w.raw.get(key)).toEqual(youtubeVideo('ks1'));
    expect([...w.queue.ingest.values()]).toEqual([expect.objectContaining({ externalId: 'ks1', rawKey: key, retention: 'metadata_and_link' })]);
    expect([...w.queue.ingest.values()][0]).not.toHaveProperty('payload');

    expect(await w.drain()).toEqual([{ status: 'created', contentItemId: expect.any(String) as string, placeId: ksamilId }]);

    const stored = await item('ks1');
    expect(stored).toMatchObject({
      type: 'video',
      source: 'youtube',
      url: 'https://www.youtube.com/watch?v=ks1',
      embedUrl: 'https://www.youtube.com/embed/ks1',
      title: 'Ksamil beach in 4K: the Albanian Riviera',
      language: 'en',
      placeId: ksamilId,
      status: 'in_review',
      rawKey: key,
      thumbnailUrl: 'https://i.ytimg.com/vi/ks1/hqdefault.jpg',
    });
    expect(stored.placeConfidence).toBeGreaterThanOrEqual(0.9);
    expect(stored.hashtags).toEqual(expect.arrayContaining(['ksamil', 'albania']));
    expect(stored.quality).toBeGreaterThan(0.5);
    expect(stored.metadata).toMatchObject({ durationSeconds: 754, embeddable: true, relevant: true, retention: 'metadata_and_link' });

    const [author] = await fx.admin.db.select().from(authors).where(eq(authors.tenantId, tenant.id));
    expect(author).toMatchObject({ source: 'youtube', handle: 'UCchannel1', displayName: 'Balkan Trips' });
    expect(stored.authorId).toBe(author!.id);

    const [snapshot] = await fx.admin.db.select().from(engagementSnapshots).where(eq(engagementSnapshots.contentItemId, stored.id));
    expect(snapshot).toMatchObject({ views: 15234, likes: 812, comments: 47 });

    const [enrichment] = await fx.admin.db.select().from(enrichments).where(eq(enrichments.contentItemId, stored.id));
    expect(enrichment).toMatchObject({ model: 'fake-deterministic', version: '1', category: 'beach', language: 'en', embeddingModel: 'hash-bow-1024' });
    expect(Object.keys(enrichment!.summaries!).sort()).toEqual(['de', 'en', 'it', 'sq']);
    expect(enrichment!.embedding).toHaveLength(1024);
    expect(enrichment!.sentiment).toBeGreaterThan(0);
  });

  it('the same job twice creates no duplicates', async () => {
    const w = world();
    await w.collect(youtubeConnector(['ks1', 'th2']));
    const first = await w.drain();
    expect(first.map((o) => o.status)).toEqual(['created', 'created']);

    await w.collect(youtubeConnector(['ks1', 'th2']));
    const second = await w.drain();
    expect(second.map((o) => o.status)).toEqual(['duplicate', 'duplicate']);

    expect(await items()).toHaveLength(2);
    expect(await fx.admin.db.select().from(contentSources).where(eq(contentSources.tenantId, tenant.id))).toHaveLength(2);
    expect(await fx.admin.db.select().from(enrichments).where(eq(enrichments.tenantId, tenant.id))).toHaveLength(2);
    expect(await fx.admin.db.select().from(authors).where(eq(authors.tenantId, tenant.id))).toHaveLength(1);
    // Different content is not merged, and each item found its own place.
    expect((await item('th2')).placeId).not.toBe(ksamilId);
  });

  it('running the enrich step again updates the same row', async () => {
    const w = world();
    const created = await w.ingest('youtube', 'ks1', youtubeVideo('ks1'));
    if (created.status !== 'created') throw new Error('expected created');
    const job = { tenantId: tenant.id, contentItemId: created.contentItemId };
    expect(await processEnrichJob(w.enrichDeps, job)).toMatchObject({ status: 'enriched', model: 'fake-deterministic', embedded: true });
    expect(await processEnrichJob(w.enrichDeps, job)).toMatchObject({ status: 'enriched' });
    expect(await fx.admin.db.select().from(enrichments).where(eq(enrichments.contentItemId, created.contentItemId))).toHaveLength(1);
  });

  it('the same content from another platform is attached to the first item, not stored twice', async () => {
    const w = world();
    const caption = 'Morning swim in Ksamil before the crowds arrive, the water was calm and warm and nobody else was on the beach yet. Come early and bring water shoes for the rocks.';
    const first = await w.ingest('tiktok', '7301', tiktokRow('7301', { text: `${caption} #ksamil` }));
    const repost = await w.ingest('youtube', 'yt-repost', youtubeVideo('yt-repost', { snippet: { ...(youtubeVideo('x').snippet as object), title: undefined, description: `${caption} #albania #fyp` } }));
    expect(first.status).toBe('created');
    expect(repost).toEqual({ status: 'near_duplicate', contentItemId: (first as { contentItemId: string }).contentItemId });

    expect(await items()).toHaveLength(1);
    const sources = await fx.admin.db.select().from(contentSources).where(eq(contentSources.tenantId, tenant.id));
    expect(sources.map((s) => `${s.source}:${s.externalId}`).sort()).toEqual(['tiktok:7301', 'youtube:yt-repost']);
    // The repost is recognised by its own id next time, without comparing text again.
    expect(await w.ingest('youtube', 'yt-repost', youtubeVideo('yt-repost'))).toMatchObject({ status: 'duplicate' });
  });

  it('website articles: summary and link are kept, the fetched page is deleted after enrichment', async () => {
    const w = world();
    const url = 'https://blog.example.al/ksamil-guide';
    const created = await w.ingest('web', url, webPage(url));
    expect(created).toMatchObject({ status: 'created', placeId: ksamilId });
    const key = rawKey({ tenantId: tenant.id, source: 'web', externalId: url });
    expect(w.raw.objects.has(key)).toBe(true);

    await w.drain();
    const stored = await item(url);
    expect(stored).toMatchObject({ type: 'article', status: 'in_review', url, rawKey: null, title: 'A weekend in Ksamil' });
    expect(stored.text!.length).toBeLessThanOrEqual(301);
    expect(stored.text).not.toContain('The last bus back');
    expect(w.raw.objects.has(key)).toBe(false);
    const [enrichment] = await fx.admin.db.select().from(enrichments).where(eq(enrichments.contentItemId, stored.id));
    expect(enrichment!.summaries!.en!.length).toBeLessThanOrEqual(281);
  });

  it('a fetched page that becomes no item of its own is not kept: a copy on another address, a page fetched again', async () => {
    const w = world();
    const url = 'https://blog.example.al/ksamil-guide-kept-once';
    const copyUrl = 'https://blog.example.al/amp/ksamil-guide-kept-once';
    const key = rawKey({ tenantId: tenant.id, source: 'web', externalId: url });
    const copyKey = rawKey({ tenantId: tenant.id, source: 'web', externalId: copyUrl });
    const page = (address: string) => webPage(address, { title: 'Two quiet days in Ksamil in June' });
    expect(await w.ingest('web', url, page(url))).toMatchObject({ status: 'created' });

    // The same article under a second address: attached to the first, its page deleted.
    expect(await w.ingest('web', copyUrl, page(copyUrl))).toMatchObject({ status: 'near_duplicate' });
    expect(w.raw.objects.has(copyKey)).toBe(false);

    // Fetched again before its summary is written: the one stored copy is still needed.
    expect(await w.ingest('web', url, page(url))).toMatchObject({ status: 'duplicate' });
    expect(w.raw.objects.has(key)).toBe(true);
    await w.drain();
    expect(w.raw.objects.has(key)).toBe(false);

    // Fetched again afterwards: nothing waits for it, so it goes at once.
    expect(await w.ingest('web', url, page(url))).toMatchObject({ status: 'duplicate' });
    expect(w.raw.objects.has(key)).toBe(false);

    // A page that cannot be read at all is not kept either.
    const badKey = rawKey({ tenantId: tenant.id, source: 'web', externalId: 'https://blog.example.al/broken' });
    expect(await w.ingest('web', 'https://blog.example.al/broken', { url: 'https://blog.example.al/broken' })).toMatchObject({ status: 'skipped' });
    expect(w.raw.objects.has(badKey)).toBe(false);
  });

  it('pages from a section marked as place pages are proposed as places, once, unless the catalogue has the name', async () => {
    const w = world();
    const [section] = await fx.admin.db.insert(watchTargets).values({ tenantId: tenant.id, kind: 'site', source: 'web', value: 'https://turizmi.example.al/atraksionet-sitemap.xml', placesType: 'attraction' }).returning();
    const proposals = () => fx.admin.db.select().from(placeProposals).where(eq(placeProposals.tenantId, tenant.id));
    const page = (title: string, body: string) => ({ url: 'x', html: `<html><head><title>${title}</title></head><body><article><h1>${title}</h1><p>${body}</p></article></body></html>` });

    const castle = 'https://turizmi.example.al/atraksionet/keshtjella-e-vjeter';
    const created = await w.ingest('web', castle, { ...page('Kështjella e Vjetër', `Kështjella ngrihet mbi fshatin e Ksamilit dhe shihet nga deti. ${'Muret e saj janë ndërtuar me gurë të mëdhenj në periudha të ndryshme. '.repeat(4)}`), url: castle }, { targetId: section!.id });
    expect(created).toMatchObject({ status: 'created', placeId: ksamilId });
    expect(await item(castle)).toMatchObject({ targetId: section!.id });
    expect(await proposals()).toMatchObject([{ name: 'Kështjella e Vjetër', type: 'attraction', city: 'Ksamil', sourceUrl: castle, status: 'proposed' }]);

    // The catalogue already has a place by this name: nothing to propose.
    const known = 'https://turizmi.example.al/atraksionet/ksamil';
    await w.ingest('web', known, { ...page('Ksamil', `Fshati ka plazhe të vogla dhe katër ishuj përballë bregut. ${'Uji është i pastër dhe i qetë gjatë gjithë verës, sidomos në mëngjes. '.repeat(4)}`), url: known }, { targetId: section!.id });
    expect(await proposals()).toHaveLength(1);

    // A rejected proposal is not made again when the page is seen again.
    await fx.admin.db.update(placeProposals).set({ status: 'rejected' }).where(eq(placeProposals.sourceUrl, castle));
    await fx.admin.db.delete(contentItems).where(eq(contentItems.externalId, castle));
    await w.ingest('web', castle, { ...page('Kështjella e Vjetër', `Kështjella ngrihet mbi fshatin e Ksamilit dhe shihet nga deti. ${'Muret e saj janë ndërtuar me gurë të mëdhenj në periudha të ndryshme. '.repeat(4)}`), url: castle }, { targetId: section!.id });
    expect((await proposals()).map((p) => p.status)).toEqual(['rejected']);

    // An ordinary site target proposes nothing.
    const article = 'https://turizmi.example.al/lajme/nje-lajm';
    await w.ingest('web', article, { ...page('Hapet sezoni i ri turistik', `Sezoni nis këtë javë në të gjithë bregdetin shqiptar. ${'Operatorët presin më shumë vizitorë se vitin e kaluar në çdo qytet. '.repeat(4)}`), url: article });
    expect(await proposals()).toHaveLength(1);
  });

  it('a blocked author is never stored again', async () => {
    const w = world();
    await fx.admin.db.insert(authors).values({ tenantId: tenant.id, source: 'youtube', handle: 'UCchannel1', blocked: true });
    expect(await w.ingest('youtube', 'ks1', youtubeVideo('ks1'))).toEqual({ status: 'skipped', reason: 'author_blocked' });
    expect(await items()).toEqual([]);
    expect(w.queue.enrich.size).toBe(0);
  });

  it('a taken-down item is not revived by collecting it again, nor by a repost of it', async () => {
    const w = world();
    const caption = 'Morning swim in Ksamil before the crowds arrive, the water was calm and warm and nobody else was on the beach yet. Come early and bring water shoes for the rocks.';
    await w.ingest('tiktok', '7301', tiktokRow('7301', { text: caption }));
    await w.drain();
    await fx.admin.db.update(contentItems).set({ status: 'taken_down' }).where(eq(contentItems.tenantId, tenant.id));

    expect(await w.ingest('tiktok', '7301', tiktokRow('7301', { text: caption }))).toEqual({ status: 'skipped', reason: 'taken_down' });
    expect(await w.ingest('tiktok', '7999', tiktokRow('7999', { text: `${caption} #repost`, authorMeta: { name: 'someone.else' } }))).toEqual({ status: 'skipped', reason: 'taken_down' });
    expect((await items()).map((i) => i.status)).toEqual(['taken_down']);
    // And the enrich step leaves it alone.
    const [only] = await items();
    expect(await processEnrichJob(w.enrichDeps, { tenantId: tenant.id, contentItemId: only!.id })).toEqual({ status: 'skipped', reason: 'not_processing' });
  });

  it('skips what it cannot or must not process', async () => {
    const w = world();
    expect(await w.ingest('youtube', 'priv', youtubeVideo('priv', { status: { privacyStatus: 'private' } }))).toEqual({ status: 'skipped', reason: 'not_public' });
    expect(await w.ingest('youtube', 'bad', { nonsense: true })).toEqual({ status: 'skipped', reason: 'malformed' });
    expect(await w.ingest('google_places', 'ChIJ', { id: 'ChIJ' }, { retention: 'id_only' })).toEqual({ status: 'skipped', reason: 'id_only' });
    const missing = await processIngestJob({ db: app.db, raw: w.raw, queue: w.queue, now: clock.now }, { tenantId: tenant.id, targetId, connectorId: 'youtube.fake', source: 'youtube', externalId: 'gone', retention: 'metadata_and_link', rawKey: 'raw/none.json', collectedAt: '2026-07-15T12:00:00.000Z' });
    expect(missing).toEqual({ status: 'skipped', reason: 'raw_missing' });
    expect(await items()).toEqual([]);
  });

  it('an item with no recognisable place stays unlinked for the reviewer', async () => {
    const w = world();
    const generic = youtubeVideo('gen', { snippet: { ...(youtubeVideo('x').snippet as object), title: 'Packing list for a summer trip', description: 'What we put in our bags for two weeks on the road, from sun cream to chargers, and what we wish we had left at home.', tags: ['travel'] } });
    expect(await w.ingest('youtube', 'gen', generic)).toEqual({ status: 'created', contentItemId: expect.any(String) as string });
    await w.drain();
    expect(await item('gen')).toMatchObject({ placeId: null, placeConfidence: null, status: 'in_review' });
  });

  it("the watch target's place is used when the item itself names none", async () => {
    const w = world();
    const [target] = await fx.admin.db.insert(watchTargets).values({ tenantId: tenant.id, kind: 'account', source: 'youtube', value: '@balkantrips', placeId: ksamilId }).returning();
    const generic = youtubeVideo('gen2', { snippet: { ...(youtubeVideo('x').snippet as object), title: 'Sunset timelapse', description: 'Forty minutes of evening light over the water, filmed from the terrace of our guesthouse on the last night of the trip.', tags: [] } });
    await w.ingest('youtube', 'gen2', generic, { targetId: target!.id });
    expect(await item('gen2')).toMatchObject({ placeId: ksamilId, placeMethod: 'target', placeConfidence: 0.5 });
  });

  it("works inside one tenant: another tenant's places and items are never seen", async () => {
    const w = world();
    await fx.admin.db.insert(places).values({ tenantId: other.id, slug: `berat-${Math.random()}`, names: { sq: 'Berat' }, type: 'city' });
    const berat = youtubeVideo('ber', { snippet: { ...(youtubeVideo('x').snippet as object), title: 'Berat, city of a thousand windows', description: 'A walk through the old quarters of Berat and up to the castle, with a stop for lunch at a family restaurant inside the walls.', tags: ['berat'] } });
    await w.ingest('youtube', 'ber', berat);
    expect(await item('ber')).toMatchObject({ placeId: null });
    const theirs = await fx.admin.db.select().from(contentItems).where(eq(contentItems.tenantId, other.id));
    expect(theirs).toEqual([]);
  });

  it('items stored but never enriched can be queued again', async () => {
    const w = world();
    await w.ingest('youtube', 'ks1', youtubeVideo('ks1'));
    w.queue.enrich.clear(); // the enrich job was lost
    expect(await requeueUnenriched({ db: app.db, queue: w.queue }, tenant.id)).toBe(1);
    await w.drain();
    expect((await item('ks1')).status).toBe('in_review');
    expect(await requeueUnenriched({ db: app.db, queue: w.queue }, tenant.id)).toBe(0);
  });

  it('embeddings can be searched by similarity in Postgres', async () => {
    const w = world();
    await w.collect(youtubeConnector(['ks1', 'th2']));
    await w.drain();
    const [query] = await new HashEmbedder().embed(['Ksamil beach Albanian Riviera'], 'query');
    const nearest = await fx.admin.db.execute<{ external_id: string }>(sql`
      select c.external_id from enrichments e join content_items c on c.id = e.content_item_id
      where e.tenant_id = ${tenant.id} order by e.embedding <=> ${JSON.stringify(query)}::vector limit 1`);
    expect(nearest.rows[0]!.external_id).toBe('ks1');
  });

  it('with embeddings switched off, items are still enriched and reviewed', async () => {
    const w = world();
    await w.ingest('youtube', 'ks1', youtubeVideo('ks1'));
    const [job] = [...w.queue.enrich.values()];
    expect(await processEnrichJob({ ...w.enrichDeps, embedder: undefined }, job!)).toMatchObject({ status: 'enriched', embedded: false });
    const [enrichment] = await fx.admin.db.select().from(enrichments).where(eq(enrichments.tenantId, tenant.id));
    expect(enrichment).toMatchObject({ embedding: null, embeddingModel: null });
  });
});
