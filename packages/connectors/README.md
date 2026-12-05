# @hub/connectors

The connector interface, the smart source router, and one connector per collection method.

| Connector | Source | Tier | State | Docs checked |
|---|---|---|---|---|
| `youtube.api` | YouTube | 1 official | Built (M2) | [src/youtube/README.md](src/youtube/README.md) |
| `google_places.api` | Google Places | 1 official | Built (M2) | [src/google-places/README.md](src/google-places/README.md) |
| `tiktok.apify` | TikTok | 2 paid provider | Built (M3) | [src/tiktok/README.md](src/tiktok/README.md) |
| `web.http`, `web.playwright` | Open web | 3 direct | Built (M3) | [src/web/README.md](src/web/README.md) |

## Adding a connector

Implement `Connector` from [src/types.ts](src/types.ts): `id`, `source`, `tier`,
`capabilities`, `retention`, optional `quotaLimits`, `estimateCost(job)`,
`fetch(job, cursor, ctx)` and `health()`. Rules:

- `fetch` yields provider payloads unchanged (raw first; parsing happens in the pipeline).
- Call `ctx.onUsage(cost)` after every provider call so budgets and quotas stay right.
- Throw `ConnectorError` with the right kind; the router decides what to do from it.
- Never put a credential in an error message or a log line.
- Write a README next to it listing each endpoint and field with the doc page it was
  checked against, and add contract tests that use recorded responses, not live calls.

## Router

`SmartRouter.plan(job)` filters and ranks; `SmartRouter.run(job, { onItem })` executes.

1. Keep connectors that serve the job's source and capability and are switched on.
2. Drop what policy forbids ([src/policy.ts](src/policy.ts)): tier 3 is never allowed
   for YouTube, Google, Meta or TikTok, and Google Places is official only.
3. Drop open circuits, connectors without enough quota for the whole job, and connectors
   over budget.
4. Rank by a score from the last 30 days: success rate 35%, items per run 20%, quality
   20%, cost per useful item 15%, latency 10%. With no history: official first, then cheapest.
5. Run the best. Retry transient failures and rate limits up to 3 times with backoff,
   then fall back to the next. Record every attempt.

Protection: circuit breaker (5 failures in 10 minutes opens for 30 minutes, then one test
call), adaptive rate limit (halves on HTTP 429 or 403, grows back 5% per success), daily
and monthly budgets per connector and per tenant (warn at 80%, tier 1 only at 100%), and
daily provider quotas.

`onItem` must be idempotent: after a mid-run failure, a retry or fallback can deliver an
item a second time.

Router state (circuits, rates, spend, run history) lives in memory behind small classes
and the `RouterStore` interface. The worker backs them with Redis and the
`collection_runs` and `connectors` tables (see `apps/worker/README.md`).

Optional parts of the interface: `refreshEngagement(ids)` for the engagement refresh job,
and `scopeKey(job)` when health should be tracked per something smaller than the
connector (the web connectors use one circuit and rate limit per website).
