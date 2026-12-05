# 0002: Tenant isolation with Postgres row-level security

Status: accepted

## Decision

- Every table except `tenants` has `tenant_id`. `tenants` is scoped by its own `id`.
- Two database roles:
  - the **owner** (`DATABASE_ADMIN_URL`) runs migrations and the seed and is not subject
    to row-level security;
  - **`hub_app`** (`DATABASE_URL`) is what the API and workers use. It owns no tables, has
    no `BYPASSRLS`, and may not create or delete tenants.
- One policy per table: `tenant_id = current_tenant_id()`, where the function reads the
  transaction-local setting `app.tenant_id`. Code reaches tenant data only through
  `withTenant(db, tenantId, tx => ...)`. With no tenant set, every query returns nothing.
- `apply_tenant_rls()` is idempotent and runs after every `pnpm db:migrate`, so a table
  added later is protected without anyone remembering to. A test fails if a table has no
  `tenant_id` or no policy.
- `audit_log` and `moderation_actions` are append-only for `hub_app` (no UPDATE, DELETE).

## The one cross-tenant read

Login happens before the tenant is known. `auth_find_user_by_email(text)` is a
`SECURITY DEFINER` function returning the single user with that exact e-mail. For this
reason `FORCE ROW LEVEL SECURITY` is not set: the function runs as the table owner and
must see all tenants, including on managed Postgres where the owner is not a superuser.

## Consequences

- User e-mails are unique across all tenants in v1. One person cannot belong to two
  tenants, and creating a user whose e-mail exists elsewhere returns 409. Revisit when
  SaaS onboarding is designed (likely a tenant slug at login, or a memberships table).
- Background workers must also call `withTenant` per job; the job payload carries the
  tenant id.
