ALTER TABLE "content_items" ADD COLUMN "engagement_refreshed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "settings" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "watch_targets" ADD COLUMN "last_run_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "watch_targets" ADD COLUMN "next_run_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "watch_targets_due_idx" ON "watch_targets" USING btree ("active","next_run_at");--> statement-breakpoint
-- The scheduler works through every tenant in turn, but row-level security hides the
-- tenants table from the app role until a tenant is chosen. This function returns only
-- the ids; all data access afterwards still goes through each tenant's own scope.
CREATE FUNCTION scheduler_tenant_ids() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$ SELECT id FROM tenants ORDER BY id $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION scheduler_tenant_ids() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION scheduler_tenant_ids() TO hub_app;
