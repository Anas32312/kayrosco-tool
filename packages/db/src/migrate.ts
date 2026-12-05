/**
 * Apply migrations as the owner role (DATABASE_ADMIN_URL), then make sure every tenant
 * table has row-level security and grants for the restricted app role.
 *
 *   pnpm db:migrate
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { loadRootEnv, requireEnv } from './env.js';

export const APP_ROLE = 'hub_app';

export async function runMigrations(adminUrl: string, appPassword: string): Promise<void> {
  const pool = new pg.Pool({ connectionString: adminUrl, max: 1 });
  try {
    // The app role must exist before 0001 grants to it. Passwords cannot be bound as
    // parameters in CREATE/ALTER ROLE, so the value is escaped as a literal.
    const password = pg.escapeLiteral(appPassword);
    const exists = await pool.query('select 1 from pg_roles where rolname = $1', [APP_ROLE]);
    const verb = exists.rowCount ? 'ALTER' : 'CREATE';
    await pool.query(`${verb} ROLE ${APP_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD ${password}`);

    const migrationsFolder = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
    await migrate(drizzle({ client: pool }), { migrationsFolder });

    // Idempotent; picks up tables added by later migrations.
    await pool.query('select apply_tenant_rls()');
  } finally {
    await pool.end();
  }
}

const isMain = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  loadRootEnv();
  runMigrations(requireEnv('DATABASE_ADMIN_URL'), requireEnv('APP_DB_PASSWORD'))
    .then(() => console.log('Migrations applied.'))
    .catch((err: unknown) => {
      console.error(err);
      process.exit(1);
    });
}
