/**
 * One real collection from one website, through the whole pipeline, run by hand:
 *
 *   pnpm --filter @hub/worker live:web -- https://akt.gov.al/            # 10 articles
 *   pnpm --filter @hub/worker live:web -- https://akt.gov.al/ 5          # 5 articles
 *   pnpm --filter @hub/worker live:web -- https://akt.gov.al/ --list     # only show what a run would read
 *
 * The address is a site's home page, its feed, or one of its sitemaps (to follow one
 * section of a site). `--list` fetches no article and stores nothing: it prints the pages
 * a run would choose from, and for a sitemap index the sitemaps it lists.
 *
 * Free only: the web.http connector, which reads the site itself. The same rules as the
 * worker apply because the same PoliteFetcher is used: our name and contact on every
 * request, robots.txt obeyed, at most 6 requests a minute per site. On top of that this
 * command refuses to send more than MAX_REQUESTS requests in total. Nothing runs through
 * Redis: the three jobs run in this process, in order.
 *
 * It prints every request it made, what each pipeline step did and what was stored.
 * Not part of CI.
 */
import { discoverArticles, parseSitemap, PoliteFetcher, publicHttp, WebHttpConnector, type HttpClient } from '@hub/connectors';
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
import { createSharedState } from '../src/router-state.js';

const DEFAULT_ARTICLES = 10;
const MAX_ARTICLES = 25;
/** The start page, robots.txt, a feed or up to four sitemaps, a few redirects, the articles. */
const requestLimit = (articles: number) => articles * 2 + 10;

async function main(): Promise<void> {
  loadRootEnv();
  const config = loadConfig();
  const listOnly = process.argv.includes('--list');
  const args = process.argv.slice(2).filter((a) => a !== '--' && a !== '--list');
  const site = args[0];
  if (!site) throw new Error('Give the site to read: live:web -- https://example.al/ [articles]');
  const articles = Math.min(MAX_ARTICLES, Math.max(1, Number(args[1] ?? DEFAULT_ARTICLES) || DEFAULT_ARTICLES));
  if (!config.CRAWLER_USER_AGENT) throw new Error('CRAWLER_USER_AGENT is not set in .env. Nothing was fetched.');
  if (config.PAID_SERVICES_ENABLED) throw new Error('This command is for zero-spend mode: set PAID_SERVICES_ENABLED=false.');
  const adminUrl = process.env.DATABASE_ADMIN_URL;
  if (!adminUrl) throw new Error('DATABASE_ADMIN_URL is not set');
  const siteUrl = PoliteFetcher.publicUrl(site).toString();

  // ---- Hard cap on real requests, independent of the fetcher's own rate limit.
  const limit = requestLimit(articles);
  const requests: { url: string; status: number | string; ms: number }[] = [];
  const counted: HttpClient = async (url, init) => {
    if (requests.length >= limit) throw new Error(`live-web: refused request ${requests.length + 1} (limit ${limit})`);
    const entry = { url, status: 'failed' as number | string, ms: 0 };
    requests.push(entry);
    const started = Date.now();
    try {
      const response = await publicHttp(url, init);
      entry.status = response.status;
      return response;
    } finally {
      entry.ms = Date.now() - started;
    }
  };

  const logged: string[] = [];
  const spend = createSpendPolicy({ paidServicesEnabled: false, log: (m) => logged.push(m) });
  const shared = createSharedState();
  const fetcher = new PoliteFetcher({ userAgent: config.CRAWLER_USER_AGENT, http: counted });
  const connector = new WebHttpConnector(fetcher);

  if (listOnly) {
    const start = await fetcher.get(siteUrl);
    const index = /^\s*(<\?xml|<sitemapindex)/i.test(start.body) ? parseSitemap(start.body) : undefined;
    if (index?.children.length) console.log(JSON.stringify({ sitemapIndex: siteUrl, sitemaps: index.children }, null, 2));
    const refs = await discoverArticles(fetcher, siteUrl);
    refs.sort((a, b) => (b.publishedAt ?? '').localeCompare(a.publishedAt ?? ''));
    console.log(JSON.stringify({ site: siteUrl, found: refs.length, via: refs[0]?.via ?? null, requests: requests.map((r) => `${r.status} ${r.url}`) }, null, 2));
    for (const r of refs.slice(0, 60)) console.log(`  ${r.publishedAt?.slice(0, 10) ?? '          '}  ${r.url}`);
    return;
  }

  const admin = createDb(adminUrl, { max: 2 });
  const app = createDb(config.DATABASE_URL, { max: 4 });
  const raw = new S3RawStore({ endpoint: config.S3_ENDPOINT, region: config.S3_REGION, bucket: config.S3_BUCKET, accessKeyId: config.S3_ACCESS_KEY, secretAccessKey: config.S3_SECRET_KEY });
  try {
    await raw.ensureBucket();
    const slug = process.env.SEED_TENANT_SLUG ?? 'albania';
    const [tenant] = await admin.db.select().from(tenants).where(eq(tenants.slug, slug));
    if (!tenant) throw new Error(`Tenant "${slug}" not found. Run: pnpm db:migrate && pnpm db:seed`);

    // The watch target and the connector switch a person would set in the panel.
    const existing = await admin.db.select().from(watchTargets).where(and(eq(watchTargets.tenantId, tenant.id), eq(watchTargets.source, 'web'), eq(watchTargets.kind, 'site'), eq(watchTargets.value, siteUrl)));
    const target = existing[0] ?? (await admin.db.insert(watchTargets).values({ tenantId: tenant.id, kind: 'site', source: 'web', value: siteUrl }).returning())[0]!;
    await admin.db
      .insert(connectorRows)
      .values({ tenantId: tenant.id, key: connector.id, source: 'web', tier: connector.tier, enabled: true })
      .onConflictDoUpdate({ target: [connectorRows.tenantId, connectorRows.key], set: { enabled: true } });

    // ---- 1. Collect (the only step that talks to the site).
    const queue = new InMemoryJobQueue();
    const started = Date.now();
    const collect = await processCollectJob({ db: app.db, queue, raw, connectors: [connector], shared, spend, now: Date.now, maxItems: articles, enableNewConnectors: false }, { tenantId: tenant.id, targetId: target.id, reason: 'run_now' });
    console.log('\n== collect ==');
    console.log(JSON.stringify({ site: siteUrl, userAgent: config.CRAWLER_USER_AGENT, outcome: collect, seconds: Math.round((Date.now() - started) / 1000), requests: requests.length, requestLimit: limit }, null, 2));
    for (const r of requests) console.log(`  ${String(r.status).padEnd(6)} ${String(r.ms).padStart(5)} ms  ${r.url}`);

    // ---- 2. Ingest, then enrich.
    const jobs = [...queue.ingest.values()];
    const tally = (list: { status: string; reason?: string }[]) => list.reduce<Record<string, number>>((acc, o) => ({ ...acc, [o.reason ? `${o.status}:${o.reason}` : o.status]: (acc[o.reason ? `${o.status}:${o.reason}` : o.status] ?? 0) + 1 }), {});
    const ingested = [];
    for (const job of jobs) ingested.push(await processIngestJob({ db: app.db, raw, queue, now: Date.now }, job).catch((err: unknown) => ({ status: 'error', reason: `${job.externalId}: ${(err as Error).message}` })));
    const provider = await createEnrichmentProvider(config, spend);
    const embedder = createEmbedder(config);
    const enriched = [];
    for (const job of queue.enrich.values()) enriched.push(await processEnrichJob({ db: app.db, raw, provider, embedder, now: Date.now }, job).catch((err: unknown) => ({ status: 'error', reason: `${job.contentItemId}: ${(err as Error).message}` })));
    console.log('\n== pipeline ==');
    console.log(JSON.stringify({ ingest: tally(ingested), enrich: tally(enriched), enrichment: provider.model, embeddings: embedder?.model ?? 'off', refusals: logged }, null, 2));

    // ---- 3. What is now in the database for these pages.
    const ids = jobs.map((j) => j.externalId);
    if (ids.length > 0) {
      const rows = await admin.db
        .select({ id: contentItems.id, externalId: contentItems.externalId, status: contentItems.status, title: contentItems.title, language: contentItems.language, placeId: contentItems.placeId, placeConfidence: contentItems.placeConfidence, placeMethod: contentItems.placeMethod, quality: contentItems.quality, thumbnailUrl: contentItems.thumbnailUrl, publishedAt: contentItems.publishedAt, text: contentItems.text })
        .from(contentItems)
        .where(and(eq(contentItems.tenantId, tenant.id), eq(contentItems.source, 'web'), inArray(contentItems.externalId, ids)));
      const placeRows = await admin.db.select({ id: places.id, slug: places.slug }).from(places).where(eq(places.tenantId, tenant.id));
      const placeSlug = new Map(placeRows.map((p) => [p.id, p.slug]));
      const enr = rows.length ? await admin.db.select({ itemId: enrichments.contentItemId, category: enrichments.category, sentiment: enrichments.sentiment, summaries: enrichments.summaries, topics: enrichments.topics, model: enrichments.embeddingModel, hasEmbedding: enrichments.embedding }).from(enrichments).where(inArray(enrichments.contentItemId, rows.map((r) => r.id))) : [];
      const byItem = new Map(enr.map((e) => [e.itemId, e]));
      console.log('\n== stored items ==');
      for (const r of rows) {
        const e = byItem.get(r.id);
        console.log(JSON.stringify({ url: r.externalId, status: r.status, title: r.title?.slice(0, 80), excerpt: r.text?.slice(0, 120), excerptChars: r.text?.length ?? 0, language: r.language, place: r.placeId ? `${placeSlug.get(r.placeId)} (${r.placeMethod} ${r.placeConfidence})` : null, quality: r.quality, category: e?.category, sentiment: e?.sentiment, summaryEn: e?.summaries?.en?.slice(0, 120), topics: e?.topics, embeddingModel: e?.model, embedding: e?.hasEmbedding ? (e.hasEmbedding as number[]).length : 0, image: Boolean(r.thumbnailUrl), publishedAt: r.publishedAt }));
      }
      console.log(JSON.stringify({ stored: rows.length, linkedToPlace: rows.filter((r) => r.placeId).length, noLanguage: rows.filter((r) => !r.language).length, noDate: rows.filter((r) => !r.publishedAt).length, noTitle: rows.filter((r) => !r.title).length, inReview: rows.filter((r) => r.status === 'in_review').length }));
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
