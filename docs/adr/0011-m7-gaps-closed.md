# 0011. M7: gaps left by M6, closed

Status: accepted. Changes ADR 0010 where noted.

## One test for the whole chain

`apps/api/test/chain.e2e.test.ts` runs the worker's real code (collect → raw store → ingest → enrich, imported from the worker's source) and the real API against one database: "#ksamil" is collected with a fake connector, waits in the review queue, is approved, is served by `GET /v1/places/{id}/content`; the same job again makes no duplicate; the webhook is delivered and its signature checks out; a takedown removes it from every endpoint, purges the raw payload, and collecting again (the same video, and a new one by the blocked creator) stores nothing. No network, no Redis, no object store.

The API package imports the worker's source by relative path, in tests only. The two apps still share nothing at run time but the database.

It found a real fault: `summaryLanguage` named the wrong language when two languages had the same summary text. Fixed.

## Rate limit shared through Redis (replaces "in the API process" in ADR 0010)

`RedisRateCounter` counts each key's requests in Redis with one atomic script (INCR, expiry set by the first request of a window). Several API processes now enforce one limit between them.
If Redis is not configured, still connecting, or unreachable, each process counts on its own and tries Redis again after 10 seconds. A request is never failed because Redis is down; the price is that during an outage the limit is per process.

## Places can be edited

`GET /admin/places/manage`, `POST /admin/places`, `PATCH /admin/places/{id}` (permission `places:manage`, audited). The short name (slug) cannot change after creation: websites address places by it. Hiding a place removes it from pickers, from place linking and from the content API's place list and place pages; its items stay in the feed and search until unpublished. There is no delete: content and takedown records point at places.

## Panel

New screens: **Content library** (every state, filters by source, place and text, paging, unpublish / publish again) and **Places** (add, edit names in four languages, type, region, coordinates, other spellings; hide and show).
The browser walk-through (`pnpm --filter @hub/panel e2e`, 27 steps) now covers library, places, takedowns, integrations (keys, webhooks, alert channels) and team & audit. It is still run by hand against a local stack, not in CI: it needs a browser download and a running stack.

## Still open

Single worker process (router state is in process), no email alerts, no semantic search endpoint, no 2FA, Google place-ID refresh, no live provider call made yet.
