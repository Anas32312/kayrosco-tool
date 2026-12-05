# 0007: Zero spend

Status: accepted (standing rule from the project owner, 5 Dec 2026, until revoked)

## Rule

No paid service is added, enabled or called. Free sources only. If a step cannot be done
without paying, work stops and the cost is reported first.

## How it is enforced

One setting, `PAID_SERVICES_ENABLED`, false unless set to exactly `true` or `1`. It
becomes a `SpendPolicy` (`packages/core/src/spend.ts`) whose `check(what)` logs
`PAID_SERVICES_ENABLED is false: refused <what>...` and throws. The default policy
everywhere one is not passed in is "refuse", so forgetting to wire it fails safe.

Four independent layers, any one of which is enough:

1. **Registry** (worker): a paid connector is not constructed unless the global flag,
   the connector's own flag (`APIFY_ENABLED`, `GOOGLE_PLACES_ENABLED`) and its
   credential are all set.
2. **Router**: while paid services are off, a connector marked `billing: 'paid'`, or
   whose estimate for the job is above zero cents, is excluded with reason
   `paid_disabled` and the refusal is logged.
3. **Connector**: `tiktok.apify` and `google_places.api` call the policy before every
   HTTP request, including health checks, and fail with `paid_disabled`.
4. **Engagement refresh**: only free connectors are used.

## What counts as paid

| Service | Billing | State |
|---|---|---|
| YouTube Data API | Free. The API has no paid tier; quota is a daily allocation | On when a key is set |
| Web connectors | Free (our own requests) | On when `CRAWLER_USER_AGENT` is set |
| Apify (TikTok; Instagram would use it too) | Paid per result | Off |
| Google Places API (New) | Billed per call beyond free monthly caps. Treated as paid as a whole, including its free ids-only search | Off |
| Claude API (enrichment) | Paid per token | Not used: a deterministic local provider is the default (M4) |
| Hosted embedding APIs | Paid | Not used: a local open-source model (M4) |

There is no Instagram connector in the codebase yet; when one is written it must declare
`billing: 'paid'` and take the policy like the TikTok one.

## YouTube inside the free quota

- Limits are 100 search calls and 10,000 units a day. Configuration and the connector
  both clamp to those values; they can only be lowered.
- In the worker every YouTube HTTP call (collection, engagement refresh, health check)
  first reserves its units from the shared daily counter in one synchronous step. If the
  day's allowance would be passed the call is not made. Parallel jobs therefore cannot
  overshoot together.
- The counter is saved to Redis after each job and restored on start. If the process is
  killed mid-job, the units of that one job are forgotten. Even then nothing is billed:
  Google rejects calls beyond the allocation with `quotaExceeded`, and extra quota is
  only granted through an application, never charged automatically.

## Infrastructure

Docker Compose on the developer machine (Postgres, Redis, MinIO). No cloud resources.
CI is one GitHub Actions job on the free tier, with no provider calls; a newer push
cancels the run in progress.

## Consequence

With paid sources off there is no TikTok, Instagram or Google Places content. Places
come from our own seed data; Google ratings and live reviews are unavailable.
