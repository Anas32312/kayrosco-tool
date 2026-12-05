# 0006: Scheduling and worker decisions (M3)

Status: accepted

## Scheduler

- **Polling, not one repeatable job per target.** A single job runs every minute and
  selects targets whose `next_run_at` has passed (`FOR UPDATE SKIP LOCKED`), queues a
  collection job for each and writes the next time. The schedule lives in Postgres with
  the target, so pausing, editing and "Run now" are plain row updates, and two
  schedulers cannot queue the same slot (the job id contains the slot time).
- **`watch_targets.schedule` is an interval** (`30m`, `6h`, `3d`), not a cron
  expression. Cron cannot express "every 3 hours plus jitter, tighter in summer".
- **Season by the calendar in Albania**, June to September inclusive.
- **Operator settings live in `tenants.settings`** (jsonb): interval per data type and
  season, weight per city and season, tenant budget. A dedicated table can replace it
  if the panel needs history or per-field permissions.
- **Jitter is added, never subtracted**: the interval is a minimum, so quota maths stays
  a worst case.
- The scheduler has to visit every tenant. The app role cannot list tenants (row-level
  security), so a `SECURITY DEFINER` function, `scheduler_tenant_ids()`, returns ids
  only. Everything else runs inside one tenant's scope.

## Google Places

Place targets on Google are not collected on a schedule. The terms allow storing only
the place id; details and reviews are fetched live and cached briefly. The "place facts
weekly" line of the architecture document therefore applies to our own place records
and to other sources, not to Google. A yearly re-check of stored place ids (Google
recommends refreshing ids older than 12 months) is not built yet.

## State and the single-process assumption

- Spend and run history are read from `collection_runs` at the start of every job, so
  budgets are exact across restarts.
- Circuits, adaptive rates and provider quotas are global to the provider. They are held
  in memory and saved to Redis after each job. This is correct for one worker process.
  Before running a second one, move them to shared Redis counters; until then two
  processes would each allow the full rate and quota.
- Because spend is read before a job and written after, jobs running in parallel can
  together overshoot a budget by at most (parallel jobs - 1) run estimates. Each run is
  also capped at the provider (`maxTotalChargeUsd` on Apify).

## Cursors

One cursor per (target, connector), updated only by the connector that delivered. After
a fallback, the second connector starts from its own cursor and may return items the
first already delivered; the ingest job id and, from M4, the dedupe step remove them.

## Engagement refresh

A separate job that only re-reads counts, through an optional `refreshEngagement` on the
connector (YouTube implements it: 1 quota unit per 50 videos). A successful refresh also
restarts the item's retention clock, which is what keeps YouTube data inside its 30-day
rule. An item the provider no longer returns is marked as checked but its clock is not
restarted, so the retention job (M6) removes it. TikTok has no refresh yet: it would be
a paid run per batch, and the provider is still an open decision.

## Open, to settle in M4

- **Web pages: raw HTML versus "summary and link".** The web connectors yield page HTML
  so the pipeline can summarise it. The pipeline must not keep or publish the full text
  beyond what processing needs.
- **Ingest payloads travel through Redis** until M4 stores raw payloads in object
  storage first and queues only the key.
- **`items_new`** on a run is "new relative to the cursor" until dedupe reports back.
- **Quality feedback** to the router score is neutral (0.5) until review outcomes exist.

## Local ports

Host ports for Postgres and Redis are configurable (`POSTGRES_PORT`, `REDIS_PORT`). On
the first development machine another Redis (version 3) already used 6379; BullMQ needs
Redis 5 or later and fails clearly when it meets an older one.
