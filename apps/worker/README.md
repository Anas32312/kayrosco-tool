# @hub/worker

The background process: decides what to collect and when, runs connectors through the
smart router, and hands what they return to the processing pipeline.

## Queues

| Queue | Job | Runs |
|---|---|---|
| `hub-scheduler` | Find due watch targets and queue a collection job for each | Every minute |
| `hub-collect` | One collection job for one watch target | When queued. "Run now" has priority 1, scheduled jobs 10 |
| `hub-engagement` | Re-read view, like and comment counts for items under 30 days old | Checked every 15 minutes |
| `hub-ingest` | One raw item on its way into the pipeline | Filled here; the consumer arrives with M4 |

## Scheduling

Rules are in `packages/core/src/schedule.ts`.

| Data | Default | June to September |
|---|---|---|
| Trending (hashtags, keywords) | 6 hours | 3 hours |
| Posts from watched accounts | 24 hours | 6 hours |
| Engagement of items under 30 days | 3 days | daily |
| Reviews | 3 days | daily |
| Place facts | weekly | weekly |
| Websites | daily | daily |

- The season follows the calendar in Albania (`Europe/Tirane`).
- A target's own `schedule` (`30m`, `6h`, `3d`) overrides the default. Minimum 15 minutes.
- The operator can change any default and set a weight per city and season in
  `tenants.settings` (a weight of 2 for Sarandë in high season halves the interval there).
  The panel screen for this comes in M5.
- Each next run is the interval plus 0 to 10% jitter.
- After downtime a target runs once, not once per missed slot.
- Google place targets are never scheduled: Google's terms allow storing only the place
  id, and details are fetched live when someone opens the place.

## A collection job

1. Load the target, the tenant's settings and connector rows, the saved cursors, and
   this month's spend (from `collection_runs`).
2. The router filters and ranks connectors, runs the best, retries, and falls back.
3. Every item goes to `hub-ingest` with the connector's retention rule attached. The job
   id is derived from tenant, source and external id, so the same item is queued once.
4. Record one `collection_runs` row per attempt, the cursor for the connector that
   delivered, `last_run_at`, and each tried connector's score and circuit state.

A connector appears in a tenant's `connectors` table the first time a job runs. It
starts **switched off** unless `CONNECTORS_ENABLE_NEW=true` (for local development).

## State

| What | Where | Why |
|---|---|---|
| Cursors, runs, spend, connector score | Postgres, per tenant | Budgets hold across restarts and processes |
| Circuits, adaptive rates, provider quotas | Memory, saved to Redis key `hub:router-state` after each job | One API key and one IP serve every tenant |

The second row assumes **one worker process**. Running several needs those to become
shared counters in Redis first.

## Configuration

| Variable | Meaning |
|---|---|
| `DATABASE_URL`, `REDIS_URL` | Required. Redis must be version 5 or later |
| `PAID_SERVICES_ENABLED` | Default `false`: zero spend. Paid connectors are not built, selected or called |
| `APIFY_ENABLED`, `GOOGLE_PLACES_ENABLED` | Default `false`. A paid connector needs its own flag, the global flag and its credential |
| `YOUTUBE_DAILY_SEARCH_CALLS`, `YOUTUBE_DAILY_UNITS` | Our daily ceilings (100 and 10,000). Cannot be set above the free allocation |
| `YOUTUBE_API_KEY`, `GOOGLE_PLACES_API_KEY`, `APIFY_TOKEN` | A connector is registered only when its credential is set |
| `APIFY_TIKTOK_ACTOR`, `APIFY_TIKTOK_USD_PER_1000` | Optional. Defaults: `clockworks~tiktok-scraper`, 1.7 |
| `CRAWLER_USER_AGENT` | Needed for the web connectors: `BotName/1.0 (+https://your-site/bot; contact@your-site)` |
| `WEB_BROWSER_ENABLED` | `true` starts Chromium for `web.playwright`. Run `npx playwright install chromium` first |
| `CONNECTORS_ENABLE_NEW` | `true` switches new connectors on for every tenant. Leave `false` in production |
| `COLLECT_MAX_ITEMS`, `COLLECT_CONCURRENCY` | Items asked for per run (50); jobs in parallel (4) |
| `WORKER_METRICS_PORT` | Prometheus metrics at `/metrics` (9464; 0 turns it off) |
| `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` | Object store for raw payloads. Key and secret are required. The bucket is created at start |
| `INGEST_CONCURRENCY`, `ENRICH_CONCURRENCY` | Pipeline jobs in parallel |
| `ENRICHMENT_PROVIDER` | `fake` (default, free) or `anthropic` (paid: also needs `PAID_SERVICES_ENABLED=true` and `ANTHROPIC_API_KEY`) |
| `ANTHROPIC_MODEL`, `ANTHROPIC_EFFORT` | Optional. Defaults: `claude-opus-5-5`, `low` |
| `EMBEDDINGS_PROVIDER` | `local` (default: multilingual-e5-large on this machine), `hash` (no model) or `off` |
| `EMBEDDINGS_MODEL`, `EMBEDDINGS_DTYPE`, `EMBEDDINGS_CACHE_DIR` | Optional. Defaults: `Xenova/multilingual-e5-large`, `q8`, the library's cache |

## Pipeline

A collected item goes through two jobs. Both can run twice without changing anything
the second time. Decisions and measurements: `docs/adr/0008-pipeline.md`.

1. **Collect** stores the raw payload in the object store
   (`raw/{tenant}/{source}/{sha256 of the id}.json`) and queues an ingest job holding only
   that key. Connectors with `id_only` retention (Google Places) store and queue nothing.
2. **Ingest** (`hub-ingest`):
   - Normalise: one shape for YouTube, TikTok and web pages. For web pages only the title,
     a 300-character excerpt and the link are kept.
   - Dedupe: the same source and id is a duplicate. Text whose 64-bit SimHash is within
     8 bits of an item from the last 30 days is the same content from another post: it is
     attached to that item as a second source, not stored again.
   - Authors: created or updated. A blocked author's items are dropped. An item that was
     taken down is never brought back.
   - Place linking: hashtags, title and text are matched against place names, slugs and
     aliases; the watch target's place is a weak prior. Below 0.5 confidence the item has
     no place, and a reviewer sets it.
   - Stored with status `processing`, then an enrich job is queued.
3. **Enrich** (`hub-enrich`): category, sentiment, summaries (sq, en, it, de), quality
   score, language, topics and an embedding. The item then moves to `in_review`. For
   web pages the raw copy is deleted at this point.

**Enrichment provider.** `ENRICHMENT_PROVIDER=fake` (default) uses keyword rules: free,
the same answer every time, and it does **not translate**. `ENRICHMENT_PROVIDER=anthropic`
uses the Claude API; it is refused while `PAID_SERVICES_ENABLED` is false and has never
been run against the live API.

**Embeddings** are computed on this machine with multilingual-e5-large (open source,
1024 dimensions). The first use downloads about 0.5 GB of model files; after that it
needs no network. `EMBEDDINGS_PROVIDER=hash` avoids the download but only matches words.

**Dead letters.** A job that fails all its attempts stays in the queue's failed set.

```sh
node dist/cli/dead-letters.js list   ingest
node dist/cli/dead-letters.js replay ingest          # all of them
node dist/cli/dead-letters.js replay enrich <jobId>  # one
```

## Run

```sh
pnpm --filter @hub/worker build
pnpm --filter @hub/worker start
```

With no credentials set it starts, logs which connectors are missing and why, and
schedules. Collection jobs then end as failed (no connector to run) and are logged.

## Metrics

`hub_connector_runs_total{connector,status}`, `hub_connector_items_total{connector}`,
`hub_connector_errors_total{connector,kind}`, `hub_connector_cost_cents_total{connector}`,
`hub_collect_jobs_total{status}`, `hub_scheduler_enqueued_total`,
`hub_engagement_refreshed_total{outcome}`, `hub_pipeline_jobs_total{step,outcome}`, `hub_tenant_budget_level{tenant}` (0 ok, 1 at
80%, 2 at 100%).

## Tests

`pnpm --filter @hub/worker test`. Scheduler, collection and engagement tests use the
real Postgres with fake connectors. Queue tests use the real Redis and are skipped when
`REDIS_URL` is not set.

Pipeline tests run the whole path (collect, ingest, enrich) against the real Postgres
with fake connectors, the fake enrichment provider and the hash embedder. The object
store test needs `S3_ENDPOINT` (docker compose service `s3`) and is skipped without it.
No test calls a provider, and none downloads the embedding model.
