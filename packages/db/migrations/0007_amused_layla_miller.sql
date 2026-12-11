ALTER TABLE "users" ADD COLUMN "sessions_valid_from" timestamp with time zone;
--> statement-breakpoint
-- The app switches users off, it never deletes them. Without this, deleting a user would
-- blank the "who" in the append-only history (audit_log.user_id is ON DELETE SET NULL).
-- Removing a user for good is an operator's job, done as the database owner.
-- apply_tenant_rls() runs after every migration and grants DELETE on every tenant table,
-- so the exception has to live inside it.
CREATE OR REPLACE FUNCTION apply_tenant_rls() RETURNS void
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
  -- Users are switched off, never deleted.
  REVOKE DELETE, TRUNCATE ON public.users FROM hub_app;
END
$$;
