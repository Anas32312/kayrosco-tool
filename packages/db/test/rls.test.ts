import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditLog, createDb, places, tenants, users, withTenant, type DbHandle } from '../src/index.js';
import { TestFixtures, dbTestsEnabled, type TestTenant } from '../src/testing.js';

describe.skipIf(!dbTestsEnabled())('row-level security', () => {
  let fx: TestFixtures;
  let app: DbHandle;
  let a: TestTenant;
  let b: TestTenant;

  beforeAll(async () => {
    fx = new TestFixtures();
    app = createDb(process.env.DATABASE_URL!, { max: 2 });
    a = await fx.tenant('rls-a');
    b = await fx.tenant('rls-b');
    await fx.user(a.id, 'owner');
    await fx.user(b.id, 'owner');
    await fx.admin.db.insert(places).values([
      { tenantId: a.id, slug: 'ksamil', names: { sq: 'Ksamil' }, type: 'village', geom: { x: 20.0003, y: 39.7689 } },
      { tenantId: b.id, slug: 'theth', names: { sq: 'Theth' }, type: 'village', geom: { x: 19.7745, y: 42.3959 } },
    ]);
  });

  afterAll(async () => {
    await app?.close();
    await fx?.cleanup();
  });

  it('the app role cannot bypass RLS', async () => {
    const { rows } = await app.pool.query(
      'select rolsuper, rolbypassrls from pg_roles where rolname = current_user',
    );
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
    const owned = await app.pool.query(
      "select count(*)::int as n from pg_tables where schemaname = 'public' and tableowner = current_user",
    );
    expect(owned.rows[0].n).toBe(0);
  });

  it('every table with tenant_id (and tenants) has RLS enabled and a policy', async () => {
    const { rows } = await fx.admin.pool.query<{ table_name: string; rowsecurity: boolean; policies: number }>(`
      select t.tablename as table_name, t.rowsecurity,
             (select count(*)::int from pg_policies p where p.schemaname = 'public' and p.tablename = t.tablename) as policies
      from pg_tables t
      where t.schemaname = 'public'
        and (t.tablename = 'tenants' or exists (
          select 1 from information_schema.columns c
          where c.table_schema = 'public' and c.table_name = t.tablename and c.column_name = 'tenant_id'))
    `);
    expect(rows.length).toBeGreaterThanOrEqual(16);
    const unprotected = rows.filter((r) => !r.rowsecurity || r.policies === 0).map((r) => r.table_name);
    expect(unprotected).toEqual([]);
  });

  it('every application table carries tenant_id', async () => {
    const { rows } = await fx.admin.pool.query<{ tablename: string }>(`
      select t.tablename from pg_tables t
      where t.schemaname = 'public' and t.tablename not in ('tenants', 'spatial_ref_sys')
        and not exists (
          select 1 from information_schema.columns c
          where c.table_schema = 'public' and c.table_name = t.tablename and c.column_name = 'tenant_id')
    `);
    expect(rows.map((r) => r.tablename)).toEqual([]);
  });

  it('without a tenant set, the app role sees nothing', async () => {
    expect(await app.db.select().from(places)).toEqual([]);
    expect(await app.db.select().from(users)).toEqual([]);
    expect(await app.db.select().from(tenants)).toEqual([]);
  });

  it('a tenant sees only its own rows', async () => {
    const seen = await withTenant(app.db, a.id, (tx) => tx.select({ slug: places.slug }).from(places));
    expect(seen).toEqual([{ slug: 'ksamil' }]);
    const tenantRows = await withTenant(app.db, a.id, (tx) => tx.select({ id: tenants.id }).from(tenants));
    expect(tenantRows).toEqual([{ id: a.id }]);
    const userRows = await withTenant(app.db, b.id, (tx) => tx.select({ tenantId: users.tenantId }).from(users));
    expect(userRows).toEqual([{ tenantId: b.id }]);
  });

  it("a tenant cannot write into another tenant or touch another tenant's rows", async () => {
    await expect(
      withTenant(app.db, a.id, (tx) =>
        tx.insert(places).values({ tenantId: b.id, slug: 'intruder', names: { sq: 'x' }, type: 'city' }),
      ),
    ).rejects.toThrow();

    const updated = await withTenant(app.db, a.id, (tx) =>
      tx.update(places).set({ type: 'hacked' }).where(eq(places.slug, 'theth')).returning({ id: places.id }),
    );
    expect(updated).toEqual([]);
    const deleted = await withTenant(app.db, a.id, (tx) =>
      tx.delete(places).where(eq(places.slug, 'theth')).returning({ id: places.id }),
    );
    expect(deleted).toEqual([]);
    const [still] = await fx.admin.db.select({ type: places.type }).from(places).where(eq(places.tenantId, b.id));
    expect(still?.type).toBe('village');
  });

  it('the tenant scope does not leak to the next query on the pool', async () => {
    await withTenant(app.db, a.id, (tx) => tx.select().from(places));
    for (let i = 0; i < 4; i++) expect(await app.db.select().from(places)).toEqual([]);
  });

  it('rejects a tenant id that is not a UUID', async () => {
    await expect(withTenant(app.db, "x'; drop table users; --", async () => 1)).rejects.toThrow(/UUID/);
  });

  it('the app role cannot create or delete tenants', async () => {
    await expect(app.db.insert(tenants).values({ name: 'evil', slug: 'evil' })).rejects.toThrow();
    await expect(withTenant(app.db, a.id, (tx) => tx.delete(tenants).where(eq(tenants.id, a.id)))).rejects.toThrow();
  });

  it('the app role cannot delete users (that would blank the history)', async () => {
    await expect(withTenant(app.db, a.id, (tx) => tx.delete(users))).rejects.toThrow();
  });

  it('the audit log is append-only for the app role', async () => {
    await withTenant(app.db, a.id, (tx) =>
      tx.insert(auditLog).values({ tenantId: a.id, action: 'test.event', entity: 'test', after: { ok: true } }),
    );
    const rows = await withTenant(app.db, a.id, (tx) => tx.select().from(auditLog));
    expect(rows).toHaveLength(1);
    await expect(withTenant(app.db, a.id, (tx) => tx.update(auditLog).set({ action: 'rewritten' }))).rejects.toThrow();
    await expect(withTenant(app.db, a.id, (tx) => tx.delete(auditLog))).rejects.toThrow();
    expect(await withTenant(app.db, b.id, (tx) => tx.select().from(auditLog))).toEqual([]);
  });

  it('the login lookup finds one user by e-mail, case-insensitively, and nothing else', async () => {
    const u = await fx.user(a.id, 'viewer');
    const found = await app.db.execute(sql`select * from auth_find_user_by_email(${u.email.toUpperCase()})`);
    expect(found.rows).toHaveLength(1);
    expect(found.rows[0]).toMatchObject({ id: u.id, tenant_id: a.id, role: 'viewer', active: true });
    const none = await app.db.execute(sql`select * from auth_find_user_by_email(${'%'})`);
    expect(none.rows).toEqual([]);
  });
});
