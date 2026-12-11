# Runbook

## First start (everything in Docker)

```
node scripts/init-env.mjs          # writes .env with random secrets, prints the panel login
docker compose up --build -d       # postgres, redis, s3, migrate+seed, api, worker, panel
```

Panel: http://localhost:3000 (sign in with the printed owner login). API: http://localhost:4000, content API `/v1`, description at `/v1/openapi.json`. The first run seeds one tenant and ten Albanian places.
Zero spend: nothing paid runs unless `PAID_SERVICES_ENABLED=true`. Without `YOUTUBE_API_KEY` no YouTube collection happens.

## Give a website access

Panel → Integrations → API keys → Create. Copy the key (shown once). `curl -H "X-API-Key: hub_live_…" http://localhost:4000/v1/places`.

## Backups

- Daily, automatic: `docker compose --profile backup up -d backup` (files in `./backups`, 14 days kept).
- By hand: `docker compose --profile backup run --rm --no-deps --entrypoint /scripts/backup.sh backup /backups`
- **Test a restore regularly** (monthly): `docker compose --profile backup run --rm --no-deps --entrypoint /scripts/restore-test.sh backup /backups/hub-….dump.enc` prints `RESTORE OK`. Store `BACKUP_PASSPHRASE` somewhere other than this machine; without it a backup cannot be read.
- Restore for real: decrypt with `openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -in FILE -out hub.dump`, create an empty database with the extensions (postgis, vector, pg_trgm, unaccent), `pg_restore --no-owner -d hub hub.dump`, then `pnpm db:migrate` to re-apply roles and row-level security.

## Update

`scripts/deploy.sh` (backs up, rebuilds, restarts; refuses development secrets).

## Require two-factor sign-in

Team → Sign-in security → choose "Owners and admins" or "Everyone" → Save rule. You must have two-factor on yourself first. Users it applies to are taken to their Account page at their next click and reach nothing else until it is set up. To lift it, choose "Nobody".

## Follow a website

1. Check that the site allows it: its `robots.txt`, and its terms of use if it has any. A site that forbids automated reading is not added, whatever robots.txt says.
2. `CRAWLER_USER_AGENT` in `.env` must name the crawler and a contact, for example `AlbaniaContentHubBot/1.0 (+https://your-site/bot)`. Without it the web connectors stay off.
3. See what a run would read, without fetching any article: `pnpm --filter @hub/worker live:web -- https://site.example/ --list`. Given a sitemap index it lists the site's sitemaps.
4. In the panel add a watch target of kind "site". The address is the site's home page (its feed is used: the news), or one sitemap (one section: its places, its events).
5. Try it by hand first: `pnpm --filter @hub/worker live:web -- <address> 10` fetches 10 pages through the whole pipeline and prints every request and what was stored. At most 6 requests a minute go to one site.

What is kept is our summary, the title, a link to the site's image and the link to the page. The fetched page is deleted once summarised.

## Grow the place list from a website

1. Add the site's section of place pages as a watch target of kind "site", with the address of that section's sitemap, and fill in "Each page describes one place, of type" (for example `attraction`). For a target that exists already: Watch targets → Place pages.
2. After it has run, Places shows "Proposed places". For each: Decide → "Add as a new place" (check the short name, add names in other languages), or "Same place" when the catalogue already has it under another name, or "Not a place".
3. Nothing is used until you decide. After each decision, items waiting for review are linked again; "Re-check links" does the same after you edit spellings by hand.

## More collection capacity

`docker compose up -d --scale worker=3` runs three workers. They share quota, call pacing and circuit state through Redis, so the free YouTube quota and the per-site crawl rate hold for all of them together. Each worker needs about 0.5 GB more memory for the embedding model.

## Search by meaning answers 503

`/v1/search?mode=semantic` needs a running worker (it computes the phrase's vector) and Redis. Check `docker compose ps worker` and the worker log; the first search after a start can take a while because the model loads. `EMBEDDINGS_PROVIDER=off` switches it off on purpose. Text search is not affected.

## Someone lost their phone (two-factor)

- They still have a recovery code: it works in place of the 6-digit code, once.
- Otherwise an owner or admin opens Team, finds the user, presses **Reset two-factor**. The user signs in with the password alone and sets it up again under Account.
- The only owner is locked out: as the database owner, `update users set totp_secret = null, totp_enabled_at = null, totp_last_step = null, totp_recovery_hashes = '[]' where email = '…';`
- After changing `JWT_SECRET`, every user's two-factor must be reset this way: the stored secrets were encrypted with the old value.

## E-mail alerts

Set `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM` in `.env` (your own mail account; many providers need an "app password"), restart the API and the worker, then Panel → Integrations → Alert channels → type E-mail → **Test**. "Invalid login" means the user name or password is wrong; a timeout means the host or port is.

## Behind a reverse proxy (HTTPS)

Set `PANEL_PROXY_HOPS=1` and `PANEL_COOKIE_SECURE=true`. The proxy must set `X-Forwarded-For` (nginx: `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` Caddy does it by itself). Without this the audit log shows the panel's address for everyone and the login throttle treats all visitors as one.

## Remove a user for good

The panel only switches users off. The app's database role cannot delete users (it would blank names in the audit log). If a deletion is required, do it as the database owner.

## Takedown request arrives

Panel → Takedowns → Record request → Carry out. Deadline is 72 hours; alerts fire at 24 hours left and when overdue. Afterwards check `GET /v1/content/{id}` answers 404 for the item.

## Webhook not arriving

Panel → Integrations → Webhooks lists the last deliveries with status and error. "points to a private address" means the receiver's name resolves to an internal address; fix DNS or use a public endpoint.

## "collation version mismatch" warning from Postgres

It appears after the database image was rebuilt on a newer base system (the data is intact). Once, for each database:
`docker compose exec postgres psql -U hub -d hub -c "REINDEX DATABASE hub" -c "ALTER DATABASE hub REFRESH COLLATION VERSION"`
