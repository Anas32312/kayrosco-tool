-- Row-level security keyed on tenant_id, and privileges for the restricted app role.
--
-- The API and workers connect as hub_app (created by src/migrate.ts before this runs).
-- hub_app does not own the tables and has no BYPASSRLS, so every query it makes is
-- filtered by the policies below. Migrations and the seed run as the owner, which is
-- not subject to RLS (FORCE is deliberately not set: the login lookup function below
-- runs as the owner and must see users of every tenant).

CREATE FUNCTION current_tenant_id() RETURNS uuid
LANGUAGE sql STABLE
AS $$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;
--> statement-breakpoint

-- Idempotent. Called after every migration run so new tenant tables are never left open.
CREATE FUNCTION apply_tenant_rls() RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  t text;
BEGIN
  FOR t IN
    SELECT c.table_name
    FROM information_schema.columns c
    JOIN information_schema.tables tb
      ON tb.table_schema = c.table_schema AND tb.table_name = c.table_name
    WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id' AND tb.table_type = 'BASE TABLE'
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = t AND policyname = 'tenant_isolation'
    ) THEN
      EXECUTE format(
        'CREATE POLICY tenant_isolation ON public.%I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())',
        t
      );
    END IF;
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO hub_app', t);
  END LOOP;

  -- Append-only history: the app can add and read, never rewrite.
  REVOKE UPDATE, DELETE, TRUNCATE ON public.audit_log, public.moderation_actions FROM hub_app;
END
$$;
--> statement-breakpoint

GRANT USAGE ON SCHEMA public TO hub_app;
--> statement-breakpoint

-- A tenant sees only its own row. Creating and deleting tenants is an owner-role job.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON tenants USING (id = current_tenant_id()) WITH CHECK (id = current_tenant_id());
--> statement-breakpoint
GRANT SELECT, UPDATE ON tenants TO hub_app;
--> statement-breakpoint

SELECT apply_tenant_rls();
--> statement-breakpoint

-- Login happens before the tenant is known, so it cannot go through RLS. This function
-- is the only cross-tenant read the app role has: one user row by exact e-mail.
CREATE FUNCTION auth_find_user_by_email(p_email text)
RETURNS TABLE (id uuid, tenant_id uuid, email text, display_name text, password_hash text, role user_role, active boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT u.id, u.tenant_id, u.email, u.display_name, u.password_hash, u.role, u.active
  FROM users u
  WHERE lower(u.email) = lower(p_email)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION auth_find_user_by_email(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION auth_find_user_by_email(text) TO hub_app;
