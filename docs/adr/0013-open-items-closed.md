# ADR 0013: M9, the open items closed

Status: accepted. The four items listed as "still open" since M6 are built. Nothing here costs money or calls a paid service.

## Several worker processes

Before, the router's knowledge about providers lived in one process: how much quota is used, which circuits are open, how fast to call. Two workers would each have spent the full YouTube quota and each called at the full rate.

Now `RouterSync` (`apps/worker/src/router-state.ts`) keeps every worker process in step through Redis:

- **Quota** is published the moment it is counted (an atomic increment) and read before every job. Two processes can overshoot only by what was in flight in the same instant. The backstop is the provider: the free YouTube quota has no paid overage, Google simply refuses.
- **Call pacing is exact.** The next call slot for a connector, or for a web domain, is handed out by Redis using Redis's own clock. Three workers together still make one call per interval to a site, so politeness does not depend on how many workers run.
- **Circuits and adaptive rates** are read before a job and written after it; the last writer wins, ordered by a counter kept in Redis (not by machine clocks). Accepted: a failure counted by two processes in the same moment may be counted once, and a half-open circuit may get one test call per process.
- If Redis is unreachable nothing fails: each process carries on with what it knows.

Jobs were already safe to share (BullMQ hands each job to one worker; schedulers are registered once by name). Start more workers with `docker compose up -d --scale worker=3`. Each worker loads its own copy of the embedding model (about 0.5 GB of memory).

## Search by meaning

- `GET /v1/search?mode=semantic&q=…` orders published items by closeness of meaning to the phrase and adds a `score` (0 to 1) to each; `minScore` cuts weak matches. `mode=text` (the default) is unchanged.
- `GET /v1/content/{id}/similar` returns the published items closest to one item. It needs no model at request time: both vectors are already stored.
- **Where the phrase is embedded.** The API does not load the model. It puts the phrase on a queue (`hub-embed`), the worker (which has the model in memory) answers with the vector, and the API waits up to 15 seconds. Still no hosted embedding service. The API caches vectors for 10 minutes; the phrase is removed from Redis once answered.
- If no worker answers, or embeddings are off, `mode=semantic` answers 503 with a plain message. Text search always works.
- Only vectors from the same model are compared (`embedding_model`), so changing the model never mixes results; items embedded by an older model are simply not found by meaning until re-enriched.
- **Exact scan, no index.** Every published item's vector is compared. That is correct and fast for tens of thousands of items. Beyond that, add an approximate index (pgvector HNSW) and accept its trade-offs with row-level security filtering. Not done now: it would be tuning for data we do not have.
- With `EMBEDDINGS_PROVIDER=hash` the endpoint works but matches words, not meaning. Tests use it (no model download).

Replaces "Semantic search is not served by the API" in ADR 0010.

## Google place IDs are re-checked yearly

- A place can now carry a Google place ID (Places screen, `googlePlaceId`), stored with the day it was entered. It is the only thing Google lets us store.
- A daily job asks Google about IDs entered or confirmed more than 11 months ago (Google recommends refreshing after 12): a Place Details call asking for the `id` field only, which Google does not charge for. Same ID: the date is renewed. Different ID: stored. `NOT_FOUND`: the ID is cleared for a person to look up again. Changes are written to the audit log (no user: "yearly check with Google").
- **It stays off with Google.** The job does nothing unless the Google Places connector exists, which needs `PAID_SERVICES_ENABLED=true`, `GOOGLE_PLACES_ENABLED=true` and a key. The call is free, but under the zero-spend rule Google is not contacted at all until the operator switches it on. Tested with fake answers only; no call to Google has been made.
- The provider page was re-read on 12 Dec 2026; what it confirms and what it leaves unsaid is in `packages/connectors/src/google-places/README.md`.

## Two-factor can be required

- Team → Sign-in security: **nobody** (each user decides, the default), **owners and admins**, or **everyone**. Stored in the tenant's settings; audited.
- Only an owner changes the rule, and only once they use two-factor themselves, so at least one person who can manage users is certain to get in afterwards.
- A user the rule applies to who has not set it up signs in as usual, then reaches nothing but their own account (the API refuses every other endpoint with `twoFactorSetupRequired`; the panel takes them to Account). The moment it is on, everything opens.
- Where it is required a user cannot switch it off themselves. An owner or admin can still reset it for a lost phone; that user must then set it up again before anything else.
- Enforced in the API's guard on every request, not in the panel.

## Still open

- No live call to any provider has been made: `YOUTUBE_API_KEY` is still not set. Everything is tested against fixtures and fakes.
- The login throttle is per API process (in memory). One API process is assumed; the content API's key limits are already shared through Redis.
