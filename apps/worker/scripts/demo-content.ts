/**
 * Demo content for a local panel: runs a few hand-written sample payloads (not real
 * posts) through the real ingest and enrich steps, so the review queue has something
 * to show before any source is switched on. Every item's id starts with "demo-".
 *
 *   pnpm --filter @hub/worker demo:content
 *
 * Free and offline: fake enrichment provider, hash embeddings, no object store.
 */
import { and, createDb, eq, loadRootEnv, tenants, watchTargets, placeProposals } from '@hub/db';
import { HashEmbedder } from '../src/pipeline/embeddings.js';
import { processEnrichJob } from '../src/pipeline/enrich.js';
import { FakeEnrichmentProvider } from '../src/pipeline/enrichment.js';
import { processIngestJob } from '../src/pipeline/ingest.js';
import { InMemoryRawStore, rawKey } from '../src/pipeline/raw-store.js';
import { InMemoryJobQueue } from '../src/queue.js';
import { webPage, youtubeVideo } from '../test/samples.js';

const snippet = (title: string, description: string, channel: string, publishedAt: string) => ({ publishedAt, channelId: `UCdemo${channel.replace(/\W/g, '')}`, channelTitle: channel, title, description, thumbnails: {}, defaultAudioLanguage: 'en' });

const VIDEOS = [
  youtubeVideo('demo-ksamil-1'),
  youtubeVideo('demo-berat-1', { snippet: snippet('Berat, the city of a thousand windows', 'A walk through the old town of Berat in Albania: the castle, the Ottoman houses and the best view over the river. History everywhere you look. #berat #albania #history', 'Slow Balkans', '2026-07-08T10:00:00Z'), statistics: { viewCount: '48210', likeCount: '2310', commentCount: '164' } }),
  youtubeVideo('demo-theth-1', { snippet: snippet('Hiking from Theth to Valbona', 'The classic hiking trail in the Albanian Alps. We start in Theth, cross the pass and walk down to Valbona. The trail is steep but the mountains are beautiful. #theth #hiking #albania', 'Trail Notes', '2026-06-28T07:30:00Z'), statistics: { viewCount: '9120', likeCount: '540', commentCount: '38' } }),
  youtubeVideo('demo-sarande-1', { snippet: snippet('Where to eat in Sarandë: seafood by the sea', 'Three restaurants in Sarandë with fresh fish and seafood, and what a dinner costs in Albania this summer. The food is great and the prices are fair. #sarande #food #albania', 'Eat The Coast', '2026-07-11T18:00:00Z'), statistics: { viewCount: '3310', likeCount: '201', commentCount: '12' } }),
  youtubeVideo('demo-other-1', { snippet: snippet('My new phone unboxing', 'Unboxing and first impressions of a phone. Nothing about travel here, just the camera, the screen and the battery after one week of use at home.', 'Gadget Desk', '2026-07-12T12:00:00Z'), statistics: { viewCount: '150', likeCount: '4', commentCount: '0' } }),
  youtubeVideo('demo-albania-1', { snippet: snippet('Ten days on the Albanian Riviera', 'A road trip along the coast of Albania with stops at quiet beaches and small villages. The water is clear, the roads are slow and the sunsets are worth it. #albania #roadtrip', 'Two On The Road', '2026-07-05T09:00:00Z'), statistics: { viewCount: '22100', likeCount: '1190', commentCount: '77' } }),
];

async function main(): Promise<void> {
  loadRootEnv();
  const adminUrl = process.env.DATABASE_ADMIN_URL;
  const appUrl = process.env.DATABASE_URL;
  if (!adminUrl || !appUrl) throw new Error('DATABASE_ADMIN_URL and DATABASE_URL must be set');
  const admin = createDb(adminUrl, { max: 1 });
  const app = createDb(appUrl, { max: 2 });
  try {
    const slug = process.env.SEED_TENANT_SLUG ?? 'albania';
    const [tenant] = await admin.db.select().from(tenants).where(eq(tenants.slug, slug));
    if (!tenant) throw new Error(`Tenant "${slug}" not found. Run: pnpm db:migrate && pnpm db:seed`);
    const existing = await admin.db.select().from(watchTargets).where(and(eq(watchTargets.tenantId, tenant.id), eq(watchTargets.source, 'youtube'), eq(watchTargets.kind, 'keyword'), eq(watchTargets.value, 'albania travel')));
    // Paused, so the scheduler does not run it by itself.
    const target = existing[0] ?? (await admin.db.insert(watchTargets).values({ tenantId: tenant.id, kind: 'keyword', source: 'youtube', value: 'albania travel', active: false }).returning())[0]!;

    const raw = new InMemoryRawStore();
    const queue = new InMemoryJobQueue();
    const now = Date.now;
    const outcomes: Record<string, number> = {};
    const count = (key: string) => (outcomes[key] = (outcomes[key] ?? 0) + 1);

    const jobs = [
      ...VIDEOS.map((payload) => ({ source: 'youtube' as const, connectorId: 'youtube.api', externalId: String(payload.id), retention: 'metadata_and_link' as const, payload })),
      { source: 'web' as const, connectorId: 'web.http', externalId: 'https://blog.example.al/demo-weekend-in-ksamil', retention: 'summary_and_link' as const, payload: webPage('https://blog.example.al/demo-weekend-in-ksamil') },
    ];
    for (const job of jobs) {
      const key = rawKey({ tenantId: tenant.id, source: job.source, externalId: job.externalId });
      await raw.put(key, job.payload);
      const outcome = await processIngestJob({ db: app.db, raw, queue, now }, { tenantId: tenant.id, targetId: target.id, connectorId: job.connectorId, source: job.source, externalId: job.externalId, retention: job.retention, rawKey: key, collectedAt: new Date().toISOString() });
      count(`ingest ${outcome.status}`);
    }
    const provider = new FakeEnrichmentProvider();
    const embedder = new HashEmbedder();
    for (const job of queue.enrich.values()) count(`enrich ${(await processEnrichJob({ db: app.db, raw, provider, embedder, now }, job)).status}`);
    // Three proposed places for the Places screen, back to "waiting for a decision" on every run.
    for (const [n, name] of ['Demo Tower', 'Demo Old Bridge', 'Demo Souvenir Shop'].entries()) {
      await admin.db
        .insert(placeProposals)
        .values({ tenantId: tenant.id, name, type: 'attraction', sourceUrl: `https://blog.example.al/demo-place-${n + 1}` })
        .onConflictDoUpdate({ target: [placeProposals.tenantId, placeProposals.sourceUrl], set: { status: 'proposed', placeId: null, decidedAt: null, decidedBy: null } });
    }
    outcomes['proposed places'] = 3;
    console.log(JSON.stringify(outcomes));
  } finally {
    await app.close();
    await admin.close();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
