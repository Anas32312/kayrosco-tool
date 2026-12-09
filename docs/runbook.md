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

## Takedown request arrives

Panel → Takedowns → Record request → Carry out. Deadline is 72 hours; alerts fire at 24 hours left and when overdue. Afterwards check `GET /v1/content/{id}` answers 404 for the item.

## Webhook not arriving

Panel → Integrations → Webhooks lists the last deliveries with status and error. "points to a private address" means the receiver's name resolves to an internal address; fix DNS or use a public endpoint.

## "collation version mismatch" warning from Postgres

It appears after the database image was rebuilt on a newer base system (the data is intact). Once, for each database:
`docker compose exec postgres psql -U hub -d hub -c "REINDEX DATABASE hub" -c "ALTER DATABASE hub REFRESH COLLATION VERSION"`
