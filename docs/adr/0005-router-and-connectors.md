# 0005: Router and connector decisions (M2)

Status: accepted

## Interface

The `Connector` interface is the one in the architecture document, with three additions:

- `retention`: the storage rule the platform's terms impose ("each connector also
  carries a retention rule"). The pipeline reads it to decide what may be kept.
- `quotaLimits`: daily provider quotas, so the router can refuse a job that would not fit.
- `fetch(job, cursor, ctx)`: a third argument carrying an abort signal and an `onUsage`
  callback. Cost has to be reported per provider call, including calls that fail or
  return nothing, which a per-item field could not do.

The next cursor is derived by the router from the newest `publishedAt` it saw, rather
than yielded by each connector, so every connector gets it right by construction.

## Where we follow the documents literally, and what that implies

- **"At 100% only tier 1 runs."** Implemented as written. Google Places is tier 1 but
  billed per call, so a money budget does not stop it. Its spend is bounded by a daily
  cap on billed calls (default 1,000), enforced as a quota.
- **A connector's own budget** cuts off only that connector; the tenant budget cuts off
  every paid (tier 2 and 3) connector. A job is also refused when its estimate alone
  would take a budget past its cap.

## Where the provider docs differ from the architecture document

- **YouTube quota.** Not "a search costs 100 of 10,000 units" but two buckets: 100
  `search.list` calls a day, and 10,000 units for everything else. Same ceiling of 100
  searches a day; modelled as two quota buckets.
- **Google Places.** An ID-only text search is free, so discovering places costs nothing;
  only displaying facts (USD 20 per 1,000) or reviews (USD 25 per 1,000) is billed.

## Scoring

Weights: success 35%, yield 20%, quality 20%, cost per useful item 15%, latency 10%.
Unknown parts score a neutral 0.5 so a new connector gets tried. Quality and "useful"
come from the pipeline (M4) through `RouterStore.recordQuality`; until then every
connector's quality is neutral and cost is judged per delivered item.

## Deferred to M3

- Persisting router state: circuits, rate limits and spend in Redis; run history in
  `collection_runs`; per-tenant enable switch, budgets and rate limit from `connectors`.
  Until then state is per process and lost on restart.
- Prometheus metrics per connector (runs, items, errors, cost): the data is already in
  every `RunResult` and `RunRecord`.
- A yearly place-ID refresh job (free) and the 30-day YouTube refresh job.

## Fixtures are synthetic

No API keys existed when M2 was built, so contract-test fixtures were written from the
reference pages. Each connector README marks what stays unconfirmed until a live call.
