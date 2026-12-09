# 0010. Content API, webhooks, alerts, takedowns, deployment (M6)

Status: accepted.

## Content API (`/v1`)

- **Keys.** One key per website or app, `hub_live_` + 32 random bytes. Only the SHA-256 is stored; the key is shown once. Sent as `X-API-Key` or `Authorization: Bearer`. A key belongs to one tenant, and every query runs inside that tenant's row-level-security scope, so a key can never read another tenant's data.
- **Revocation is immediate.** A valid key is looked up on every call (a SECURITY DEFINER function, `auth_find_api_key`); only *unknown* keys are cached, for 5 seconds, to stop guessing from hammering the database.
- **Rate limit** per key per minute (default 120), headers `X-RateLimit-*`, `429` with `Retry-After`. The counter is **in the API process**. With several API processes each allows the full limit; share the counter in Redis the day we run more than one.
- **Only approved content.** Every query filters `status = 'published'`. Items taken down, rejected, in review or unpublished never appear.
- **Shape.** Title, summary (the requested language, falling back to English then Albanian; a moderator's edit beats the machine's), category, link to the original, embed URL, platform thumbnail link, creator credit, place, engagement, sources. Nothing internal.
- **Caching.** `Cache-Control: public, max-age=300, stale-while-revalidate=300`, `Vary: X-API-Key, Authorization`, so a CDN may keep answers for five minutes per key.
- **Search is text search**, accent-insensitive (`unaccent` + Postgres full text). **Semantic search is not served by the API.** It needs the local embedding model inside the API process; the embeddings are stored and the pipeline uses them for near-duplicates, but queries are not embedded at request time yet.
- **Trends** compare the last 1/7/30 days with the same length before: rising hashtags, places, topics.
- `GET /v1/openapi.json` is hand-written (no key needed); a test calls every documented path.

## Webhooks

- **Outbox.** `content.published` / `content.unpublished` rows are written in the same database transaction as the change (approve, unpublish, edit while published, takedown). A crash can neither lose nor invent an event.
- **Delivery** (worker, every 30 s): JSON body, `X-Hub-Signature: sha256=<HMAC-SHA256(secret, body)>`, `X-Hub-Event`, `X-Hub-Delivery`. 2xx is success; otherwise retry after 1, 2, 4 … minutes (max 6 h) up to 8 tries, then `failed`; the panel can retry. Delivery is **at least once**: receivers must tolerate repeats (`deliveryId`).
- **The payload carries ids, not content.** The receiver fetches `GET /v1/content/{id}` (404 once unpublished).
- **SSRF guard.** The address must be https, no credentials, not a private/loopback/link-local/metadata address, checked when saved **and again at every delivery after DNS resolution** (a name that later points at a private address is refused). Redirects are not followed. `WEBHOOK_ALLOW_PRIVATE=true` relaxes this for local development only and is ignored when `NODE_ENV=production`.

## Takedowns

- Scopes: item, creator, place. Done in one transaction: items become `taken_down`; title, text, thumbnail, embed URL, hashtags, metadata and place link are erased; enrichments and engagement snapshots are deleted. The **external id, URL and similarity hash are kept on purpose**: they are how ingest recognises the item (or a repost of it) and refuses it again. A creator scope also blocks the creator; a place scope hides the place.
- Raw provider payloads sit in object storage, out of the API's reach; a worker sweep (every 15 min) deletes them.
- Published items queue `content.unpublished` (reason `taken_down`). The request has a 72-hour deadline (`TAKEDOWN_DEADLINE_HOURS`), shown in the panel and alerted when due within 24 h or overdue.
- Limitation: a takedown cannot recall copies already held by API consumers; webhooks tell them to remove it.

## Alerts

Worker, every 5 min, per tenant: connector failing or circuit open; monthly budget 80% / 100%; new review of 2 stars or less (once each); a hashtag at least 5 times in 24 h and at least 3× its usual daily rate; takedown due soon / overdue. A condition is not repeated before its cooldown (`alert_state`), and is only marked sent when at least one channel received it, so a channel added later still hears about problems that are still present.
Channels: **Slack** incoming webhook (host `hooks.slack.com` only; the URL is stored in the database, shown masked) and **Telegram** (bot token in `TELEGRAM_BOT_TOKEN`, chat id per channel). Both are free. **Email is not built** (it needs an SMTP account; the architecture asks for "email and Telegram or Slack", so Slack/Telegram satisfy the "or" for now).

## Deployment

- One `Dockerfile` builds the workspace once; targets `api`, `worker`, `tools` (migrate + seed), `panel`. `docker compose up --build` runs everything; infrastructure ports bind to 127.0.0.1 only.
- `node scripts/init-env.mjs` writes `.env` with random secrets; the API refuses to start without a real `JWT_SECRET`, and the seed step without owner credentials; `scripts/deploy.sh` refuses development passwords.
- **Backups:** `scripts/backup.sh` (pg_dump custom format, AES-256 encrypted with `BACKUP_PASSPHRASE`, 14-day retention; compose profile `backup` runs it daily) and `scripts/restore-test.sh` (decrypts, restores into a scratch database, checks rows, drops it). Raw payloads in object storage are **not** backed up: they can be re-collected within provider quota and contain no unique data.
- Zero-spend is unchanged: `PAID_SERVICES_ENABLED=false` in every container unless set.

## Known limits

Single API process (in-process rate limiting), single worker process (in-process router state), no email alerts, no semantic search endpoint, no 2FA, panel screens for the content library and places editing are limited to the review queue and place pickers.
