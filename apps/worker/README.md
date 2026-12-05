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
`hub_engagement_refreshed_total{outcome}`, `hub_tenant_budget_level{tenant}` (0 ok, 1 at
80%, 2 at 100%).

## Tests

`pnpm --filter @hub/worker test`. Scheduler, collection and engagement tests use the
real Postgres with fake connectors. Queue tests use the real Redis and are skipped when
`REDIS_URL` is not set.
