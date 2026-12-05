/**
 * One real collection for one hashtag, through the whole pipeline, run by hand:
 *
 *   pnpm --filter @hub/worker live:collect            # #ksamil on YouTube
 *   pnpm --filter @hub/worker live:collect -- berat   # another hashtag
 *
 * Free only: YouTube Data API. Hard limits, enforced here on top of the worker's own
 * quota: at most ONE search call (100 units) and 5 YouTube requests in total. Nothing
 * runs through Redis: the three jobs run in this process, in order.
 *
 * It prints what the live payloads look like next to the hand-written test fixture, and
 * what each pipeline step did. Not part of CI.
 */
import { createSpendPolicy } from '@hub/core';
import { and, connectors as connectorRows, contentItems, createDb, enrichments, eq, inArray, loadRootEnv, places, tenants, watchTargets } from '@hub/db';
import { processCollectJob } from '../src/collect.js';
import { loadConfig } from '../src/config.js';
import { createEmbedder } from '../src/pipeline/embeddings.js';
import { processEnrichJob } from '../src/pipeline/enrich.js';
import { createEnrichmentProvider } from '../src/pipeline/enrichment.js';
import { processIngestJob } from '../src/pipeline/ingest.js';
import { S3RawStore } from '../src/pipeline/raw-store.js';
import { InMemoryJobQueue } from '../src/queue.js';
import { buildRegistry } from '../src/registry.js';
import { createSharedState } from '../src/router-state.js';
import { youtubeVideo } from '../test/samples.js';

const MAX_SEARCH_CALLS = 1;
const MAX_YOUTUBE_CALLS = 5;

/** Every key path in a JSON value, arrays collapsed: "snippet.thumbnails.high.url". */
function paths(value: unknown, prefix = '', out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const v of value) paths(v, `${prefix}[]`, out);
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) paths(v, prefix ? `${prefix}.${k}` : k, out);
  else if (prefix) out.add(prefix);
  return out;
}

async function main(): Promise<void> {
  loadRootEnv();
  const config = loadConfig();
  const hashtag = (process.argv.slice(2).find((a) => a !== '--') ?? 'ksamil').replace(/^#/, '').toLowerCase();
  if (!config.YOUTUBE_API_KEY) throw new Error('YOUTUBE_API_KEY is not set in .env. Nothing was called.');
  if (config.PAID_SERVICES_ENABLED) throw new Error('This command is for zero-spend mode: set PAID_SERVICES_ENABLED=false.');
  const adminUrl = process.env.DATABASE_ADMIN_URL;
  if (!adminUrl) throw new Error('DATABASE_ADMIN_URL is not set');

  // ---- Hard cap on real requests, independent of the worker's quota tracking.
  const calls: { endpoint: string; status: number }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (!url.hostname.endsWith('googleapis.com')) return realFetch(input, init);
    const endpoint = url.pathname.split('/').pop() ?? '';
    if (calls.length >= MAX_YOUTUBE_CALLS) throw new Error(`live-collect: refused YouTube request ${calls.length + 1} (limit ${MAX_YOUTUBE_CALLS})`);
    if (endpoint === 'search' && calls.filter((c) => c.endpoint === 'search').length >= MAX_SEARCH_CALLS) throw new Error('live-collect: refused a second search call (100 units each)');
    const response = await realFetch(input, init);
    calls.push({ endpoint, status: response.status });
    return response;
  };

  const logged: string[] = [];
  const spend = createSpendPolicy({ paidServicesEnabled: false, log: (m) => logged.push(m) });
  const shared = createSharedState();
  const registry = buildRegistry(config, { spend, quotas: shared.quotas });
  const youtube = registry.connectors.filter((c) => c.id === 'youtube.api');
  if (youtube.length === 0) throw new Error('youtube.api was not built');

  const admin = createDb(adminUrl, { max: 2 });
  const app = createDb(config.DATABASE_URL, { max: 4 });
  const raw = new S3RawStore({ endpoint: config.S3_ENDPOINT, region: config.S3_REGION, bucket: config.S3_BUCKET, accessKeyId: config.S3_ACCESS_KEY, secretAccessKey: config.S3_SECRET_KEY });
  try {
    await raw.ensureBucket();
    const slug = process.env.SEED_TENANT_SLUG ?? 'albania';
    const [tenant] = await admin.db.select().from(tenants).where(eq(tenants.slug, slug));
    if (!tenant) throw new Error(`Tenant "${slug}" not found. Run: pnpm db:migrate && pnpm db:seed`);
    const [place] = await admin.db.select().from(places).where(and(eq(places.tenantId, tenant.id), eq(places.slug, hashtag)));

    // The watch target and the connector switch a person would set in the panel.
    const existing = await admin.db.select().from(watchTargets).where(and(eq(watchTargets.tenantId, tenant.id), eq(watchTargets.source, 'youtube'), eq(watchTargets.kind, 'hashtag'), eq(watchTargets.value, hashtag)));
    const target = existing[0] ?? (await admin.db.insert(watchTargets).values({ tenantId: tenant.id, kind: 'hashtag', source: 'youtube', value: hashtag, placeId: place?.id ?? null }).returning())[0]!;
    await admin.db
      .insert(connectorRows)
      .values({ tenantId: tenant.id, key: 'youtube.api', source: 'youtube', tier: youtube[0]!.tier, enabled: true })
      .onConflictDoUpdate({ target: [connectorRows.tenantId, connectorRows.key], set: { enabled: true } });

    // ---- 1. Collect (the only step that talks to YouTube).
    const queue = new InMemoryJobQueue();
    const collect = await processCollectJob({ db: app.db, queue, raw, connectors: youtube, shared, spend, now: Date.now, maxItems: Math.min(config.COLLECT_MAX_ITEMS, 25), enableNewConnectors: false }, { tenantId: tenant.id, targetId: target.id, reason: 'run_now' });
    console.log('\n== collect ==');
    console.log(JSON.stringify({ hashtag, place: place?.slug ?? null, outcome: collect, youtubeCalls: calls, quotaUnitsUsed: calls.reduce((n, c) => n + (c.endpoint === 'search' ? 100 : 1), 0) }, null, 2));

    // ---- 2. Live payloads next to the fixture.
    const fixture = paths(youtubeVideo('x'));
    const liveCount = new Map<string, number>();
    const jobs = [...queue.ingest.values()];
    for (const job of jobs) for (const p of paths(await raw.get(job.rawKey))) liveCount.set(p, (liveCount.get(p) ?? 0) + 1);
    console.log('\n== payload shape: live vs fixture ==');
    console.log(JSON.stringify({
      items: jobs.length,
      inFixtureButMissingLive: [...fixture].filter((p) => (liveCount.get(p) ?? 0) < jobs.length).map((p) => `${p} (${liveCount.get(p) ?? 0}/${jobs.length})`),
      liveButNotInFixture: [...liveCount].filter(([p]) => !fixture.has(p)).map(([p, n]) => `${p} (${n}/${jobs.length})`),
    }, null, 2));

    // ---- 3. Ingest, then enrich.
    const tally = (list: { status: string; reason?: string }[]) => list.reduce<Record<string, number>>((acc, o) => ({ ...acc, [o.reason ? `${o.status}:${o.reason}` : o.status]: (acc[o.reason ? `${o.status}:${o.reason}` : o.status] ?? 0) + 1 }), {});
    const ingested = [];
    for (const job of jobs) ingested.push(await processIngestJob({ db: app.db, raw, queue, now: Date.now }, job).catch((err: unknown) => ({ status: 'error', reason: `${job.externalId}: ${(err as Error).message}` })));
    const provider = await createEnrichmentProvider(config, spend);
    const embedder = createEmbedder(config);
    const enriched = [];
    for (const job of queue.enrich.values()) enriched.push(await processEnrichJob({ db: app.db, raw, provider, embedder, now: Date.now }, job).catch((err: unknown) => ({ status: 'error', reason: `${job.contentItemId}: ${(err as Error).message}` })));
    console.log('\n== pipeline ==');
    console.log(JSON.stringify({ ingest: tally(ingested), enrich: tally(enriched), enrichment: provider.model, embeddings: embedder?.model ?? 'off', refusals: logged }, null, 2));

    // ---- 4. What is now in the database for these items.
    const ids = jobs.map((j) => j.externalId);
    if (ids.length > 0) {
      const rows = await admin.db
        .select({ id: contentItems.id, externalId: contentItems.externalId, status: contentItems.status, title: contentItems.title, language: contentItems.language, placeId: contentItems.placeId, placeConfidence: contentItems.placeConfidence, placeMethod: contentItems.placeMethod, quality: contentItems.quality, hashtags: contentItems.hashtags, embedUrl: contentItems.embedUrl, publishedAt: contentItems.publishedAt, text: contentItems.text })
        .from(contentItems)
        .where(and(eq(contentItems.tenantId, tenant.id), eq(contentItems.source, 'youtube'), inArray(contentItems.externalId, ids)));
      const enr = rows.length ? await admin.db.select({ itemId: enrichments.contentItemId, category: enrichments.category, sentiment: enrichments.sentiment, language: enrichments.language, hasEmbedding: enrichments.embedding }).from(enrichments).where(inArray(enrichments.contentItemId, rows.map((r) => r.id))) : [];
      const byItem = new Map(enr.map((e) => [e.itemId, e]));
      console.log('\n== stored items ==');
      for (const r of rows) {
        const e = byItem.get(r.id);
        console.log(JSON.stringify({ id: r.externalId, status: r.status, title: r.title?.slice(0, 70), textChars: r.text?.length ?? 0, language: r.language, linked: r.placeId ? `${r.placeMethod} ${r.placeConfidence}` : null, hashtags: (r.hashtags as string[] | null)?.length ?? 0, quality: r.quality, category: e?.category, sentiment: e?.sentiment, embedding: e?.hasEmbedding ? (e.hasEmbedding as number[]).length : 0, embed: Boolean(r.embedUrl), publishedAt: r.publishedAt }));
      }
      console.log(JSON.stringify({ stored: rows.length, linkedToPlace: rows.filter((r) => r.placeId).length, noLanguage: rows.filter((r) => !r.language).length, inReview: rows.filter((r) => r.status === 'in_review').length }));
    }
  } finally {
    raw.close();
    await app.close();
    await admin.close();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
