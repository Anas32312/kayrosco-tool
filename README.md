# Albania Content Hub

Collects tourism content about Albania from official APIs, paid providers and permitted
websites, enriches it with AI, puts it through human review, and serves approved content
to the booking website through a REST API. Design: "Albania Tourism Content Platform:
Architecture" (4 Dec 2026). Decisions taken while building are in [docs/adr](docs/adr).

## Status

| Milestone | Scope | State |
|---|---|---|
| M1 | Repo, DB schema, auth, roles, audit log | Done |
| M2 | Connector interface, router, YouTube + Google Places connectors | Done (fixtures synthetic until API keys exist) |
| M3 | Scheduler, cursors, TikTok via Apify, web connectors | Done (no live provider call yet; browser renderer not run) |
| M4 | Pipeline: normalise, dedupe, place linking, AI enrichment | Done (free deterministic enrichment by default; Claude provider built, never called) |
| M5 | Panel: targets, sources, review queue, dashboard | Done |
| M6 | Content API, webhooks, alerts, takedowns, deploy scripts | Done (see docs/adr/0010-content-api.md and docs/runbook.md) |
| M7 | Gaps closed: one end-to-end chain test, Redis-shared rate limit, library and places screens, browser tests | Done (see docs/adr/0011-m7-gaps-closed.md) |
| M8 | Security hardening: two-factor sign-in, security review with fixes, e-mail alerts over SMTP (off until configured) | Done (see docs/adr/0012-security-hardening.md) |
| M9 | Open items closed: several worker processes, search by meaning, yearly Google place-ID check (off with Google), two-factor can be required | Done (see docs/adr/0013-open-items-closed.md) |
| M10 | First real data: the free web connector run live against one real site, and the pipeline corrected for what real pages look like | Done for the web; YouTube waits for its key (see docs/adr/0014-first-real-data.md) |
| M11 | Place catalogue: pages of a site's place sections are proposed as places for a person to accept, merge or reject; links are re-checked when the catalogue changes | Done (see docs/adr/0015-place-catalogue.md) |

## Zero spend (current rule)

`PAID_SERVICES_ENABLED=false` is the default and the current standing rule. While it is
false:

- Only free sources run: the YouTube Data API (free quota) and the web connectors.
- Paid connectors (TikTok through Apify, Google Places) are not built, not selected by
  the router and refuse every call themselves. Each also has its own flag
  (`APIFY_ENABLED`, `GOOGLE_PLACES_ENABLED`), off by default.
- Any code path that would cost money refuses and logs
  `PAID_SERVICES_ENABLED is false: refused <what>. Nothing was called and nothing was spent.`
- YouTube calls reserve quota before each request, against ceilings that cannot be set
  above the free allocation.
- Everything runs locally in Docker Compose. CI uses GitHub's free tier only.

Proof: `packages/connectors/test/zero-spend.test.ts`, `apps/worker/test/zero-spend.test.ts`
and `packages/core/test/spend.test.ts`. Details in [ADR 0007](docs/adr/0007-zero-spend.md).

## Layout

```
apps/api            NestJS API: admin API for the panel, and the key-protected content API under /v1.
apps/worker         Scheduler, collection jobs, engagement refresh (BullMQ). See apps/worker/README.md
apps/panel          Next.js control panel: dashboard, review queue, watch targets, sources
packages/core       Domain vocabulary and the role/permission matrix
packages/db         Drizzle schema, SQL migrations, row-level security, seed
packages/connectors Connector interface, smart router, YouTube, Google Places, TikTok (Apify) and web connectors
docker/postgres     Postgres 16 image with PostGIS and pgvector
```

## Setup

Needs Node 22+, pnpm 10 and Docker.

```sh
cp .env.example .env          # then change the secrets
pnpm install
docker compose up -d --wait   # Postgres, Redis, MinIO
pnpm build
pnpm db:migrate               # creates tables, the hub_app role and row-level security
pnpm db:seed                  # one tenant, an owner user, 10 Albanian places
pnpm --filter @hub/api start  # http://127.0.0.1:4000
pnpm --filter @hub/worker start  # scheduler and collection; see apps/worker/README.md
pnpm --filter @hub/panel start   # http://127.0.0.1:3000, sign in as the seeded owner; see apps/panel/README.md
pnpm --filter @hub/worker demo:content   # optional: seven sample items, so the review queue is not empty
```

Log in with the seeded owner (`SEED_OWNER_EMAIL` / `SEED_OWNER_PASSWORD` from `.env`):

```sh
curl -X POST http://127.0.0.1:4000/admin/auth/login \
  -H 'content-type: application/json' \
  -d '{"email":"owner@hub.local","password":"change-me-now-please"}'
```

The `.env` files use `127.0.0.1`, not `localhost`: on some Windows machines `localhost`
resolves to IPv6 first and the connection to Docker hangs. If Postgres or Redis ports
are already taken on your machine, set `POSTGRES_PORT` / `REDIS_PORT` and the matching URLs.

## Commands

| Command | Does |
|---|---|
| `pnpm build` / `lint` / `typecheck` / `test` | Whole workspace, through Turborepo |
| `pnpm db:generate` | Write a new SQL migration from changes in `packages/db/src/schema.ts` |
| `pnpm db:migrate` | Apply migrations and re-apply row-level security to every tenant table |
| `pnpm db:seed` | Seed data; safe to repeat, never resets an existing owner's password |

Tests that need Postgres run when `DATABASE_URL` and `DATABASE_ADMIN_URL` are set (they
are, from `.env`) and are skipped otherwise. CI sets `REQUIRE_DB=1` so they cannot skip.
Queue tests need Redis 5 or later at `REDIS_URL`.

## Admin API (M1)

All routes need `Authorization: Bearer <token>` except the two marked public.

| Route | Access |
|---|---|
| `GET /health` | public |
| `POST /admin/auth/login` | public; 5 failed tries per e-mail and IP lock for 15 minutes |
| `GET /admin/auth/me` | any active user |
| `GET /admin/users` | `users:read` (owner, admin) |
| `POST /admin/users`, `PATCH /admin/users/:id` | `users:manage` (owner, admin) |
| `GET /admin/audit-log` | `audit:read` (owner, admin) |

Roles are owner, admin, moderator, analyst and viewer; what each may do is one table in
[packages/core/src/roles.ts](packages/core/src/roles.ts).

## Security model in short

- **Tenant isolation is enforced by Postgres.** The API connects as `hub_app`, which
  cannot bypass row-level security. Tenant data is reachable only through
  `withTenant(tenantId, tx => ...)`, which scopes one transaction.
- **Every endpoint declares its access** with `@Public`, `@Authenticated` or
  `@RequirePermission`. An endpoint that declares nothing is refused.
- **Deactivation and role changes apply at once**: the user is re-read on every request.
- **The audit log is append-only** for the app role, and written in the same transaction
  as the change it records.
- Secrets come only from environment variables; `.env` is git-ignored.

## Adding a table

1. Add it to `packages/db/src/schema.ts` with `tenantId: tenantId()`.
2. `pnpm db:generate`, review the SQL, `pnpm db:migrate`.

Row-level security and grants are applied by `pnpm db:migrate`; a test fails if any table
lacks `tenant_id` or a policy.
