import { auditLog, users } from '@hub/db';
import { TestFixtures, dbTestsEnabled, type TestTenant, type TestUser } from '@hub/db/testing';
import { Controller, Get, type INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { desc, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';

/** A handler somebody forgot to decorate: the guard must refuse it. */
@Controller('undeclared')
class UndeclaredController {
  @Get()
  get() {
    return { leaked: true };
  }
}

describe.skipIf(!dbTestsEnabled())('admin API: auth, roles, audit log', () => {
  let app: INestApplication;
  let fx: TestFixtures;
  let tenant: TestTenant;
  let other: TestTenant;
  let owner: TestUser, admin: TestUser, moderator: TestUser, viewer: TestUser, otherOwner: TestUser;
  const http = () => request(app.getHttpServer());

  async function login(u: TestUser): Promise<string> {
    const res = await http().post('/admin/auth/login').send({ email: u.email, password: u.password });
    expect(res.status).toBe(200);
    return res.body.accessToken as string;
  }
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const auditFor = (tenantId: string) =>
    fx.admin.db.select().from(auditLog).where(eq(auditLog.tenantId, tenantId)).orderBy(desc(auditLog.at), desc(auditLog.id));

  beforeAll(async () => {
    fx = new TestFixtures();
    tenant = await fx.tenant('api');
    other = await fx.tenant('api-other');
    owner = await fx.user(tenant.id, 'owner');
    admin = await fx.user(tenant.id, 'admin');
    moderator = await fx.user(tenant.id, 'moderator');
    viewer = await fx.user(tenant.id, 'viewer');
    otherOwner = await fx.user(other.id, 'owner');

    const moduleRef = await Test.createTestingModule({ imports: [AppModule], controllers: [UndeclaredController] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    await fx?.cleanup();
  });

  it('health is public', async () => {
    const res = await http().get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  describe('login', () => {
    it('returns a token and the user, never the password hash', async () => {
      const res = await http().post('/admin/auth/login').send({ email: owner.email.toUpperCase(), password: owner.password });
      expect(res.status).toBe(200);
      expect(res.body.user).toEqual({ id: owner.id, tenantId: tenant.id, email: owner.email, displayName: 'Test owner', role: 'owner' });
      expect(JSON.stringify(res.body)).not.toMatch(/scrypt|password/i);

      const me = await http().get('/admin/auth/me').set(bearer(res.body.accessToken));
      expect(me.status).toBe(200);
      expect(me.body.id).toBe(owner.id);
    });

    it('gives the same 401 for a wrong password and an unknown e-mail', async () => {
      const wrong = await http().post('/admin/auth/login').send({ email: viewer.email, password: 'wrong-password' });
      const unknown = await http().post('/admin/auth/login').send({ email: 'nobody@test.local', password: 'wrong-password' });
      expect(wrong.status).toBe(401);
      expect(unknown.status).toBe(401);
      expect(wrong.body.message).toBe(unknown.body.message);
    });

    it('audits successful and failed logins', async () => {
      await login(moderator);
      await http().post('/admin/auth/login').send({ email: moderator.email, password: 'wrong-password' });
      const rows = (await auditFor(tenant.id)).filter((r) => r.entityId === moderator.id);
      expect(rows.map((r) => r.action)).toEqual(['auth.login_failed', 'auth.login']);
      expect(rows[0]?.after).toEqual({ reason: 'bad_password' });
    });

    it('refuses a deactivated user even with the right password', async () => {
      const inactive = await fx.user(tenant.id, 'viewer', { active: false });
      const res = await http().post('/admin/auth/login').send({ email: inactive.email, password: inactive.password });
      expect(res.status).toBe(401);
    });

    it('locks out after 5 failures for the same e-mail', async () => {
      const victim = await fx.user(tenant.id, 'viewer');
      for (let i = 0; i < 5; i++) {
        const res = await http().post('/admin/auth/login').send({ email: victim.email, password: 'wrong-password' });
        expect(res.status).toBe(401);
      }
      const res = await http().post('/admin/auth/login').send({ email: victim.email, password: victim.password });
      expect(res.status).toBe(429);
    });

    it('validates the body', async () => {
      const res = await http().post('/admin/auth/login').send({ email: 'not-an-email' });
      expect(res.status).toBe(400);
    });
  });

  describe('authentication', () => {
    it('rejects missing, malformed and forged tokens', async () => {
      expect((await http().get('/admin/users')).status).toBe(401);
      expect((await http().get('/admin/users').set({ Authorization: 'Bearer nonsense' })).status).toBe(401);

      const forged = await new JwtService().signAsync({ sub: owner.id, tid: tenant.id }, { secret: 'x'.repeat(48) });
      expect((await http().get('/admin/users').set(bearer(forged))).status).toBe(401);
    });

    it('rejects an unsigned (alg none) token', async () => {
      const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
      const none = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: owner.id, tid: tenant.id })}.`;
      expect((await http().get('/admin/users').set(bearer(none))).status).toBe(401);
    });

    it('refuses an endpoint that declares no access rule, even for an owner', async () => {
      expect((await http().get('/undeclared')).status).toBe(401);
      const res = await http().get('/undeclared').set(bearer(await login(owner)));
      expect(res.status).toBe(403);
      expect(res.body.leaked).toBeUndefined();
    });

    it('a token stops working the moment its user is deactivated', async () => {
      const temp = await fx.user(tenant.id, 'admin');
      const token = await login(temp);
      expect((await http().get('/admin/users').set(bearer(token))).status).toBe(200);
      await fx.admin.db.update(users).set({ active: false }).where(eq(users.id, temp.id));
      expect((await http().get('/admin/users').set(bearer(token))).status).toBe(401);
    });

    it('a role change applies to an existing token', async () => {
      const temp = await fx.user(tenant.id, 'admin');
      const token = await login(temp);
      await fx.admin.db.update(users).set({ role: 'viewer' }).where(eq(users.id, temp.id));
      expect((await http().get('/admin/users').set(bearer(token))).status).toBe(403);
    });
  });

  describe('roles', () => {
    it('viewer and moderator cannot list or create users, or read the audit log', async () => {
      for (const u of [viewer, moderator]) {
        const token = await login(u);
        expect((await http().get('/admin/users').set(bearer(token))).status).toBe(403);
        expect((await http().get('/admin/audit-log').set(bearer(token))).status).toBe(403);
        const res = await http()
          .post('/admin/users')
          .set(bearer(token))
          .send({ email: 'x@test.local', displayName: 'X', role: 'viewer', password: 'long-enough-password' });
        expect(res.status).toBe(403);
      }
    });

    it('admin creates a user; the change and its audit row are written together', async () => {
      const token = await login(admin);
      const email = `new-${Date.now()}@test.local`;
      const res = await http()
        .post('/admin/users')
        .set(bearer(token))
        .send({ email, displayName: 'New Moderator', role: 'moderator', password: 'long-enough-password' });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ email, role: 'moderator', active: true });
      expect(res.body.passwordHash).toBeUndefined();

      const [row] = (await auditFor(tenant.id)).filter((r) => r.action === 'user.create' && r.entityId === res.body.id);
      expect(row).toMatchObject({ userId: admin.id, entity: 'user', before: null });
      expect(row?.after).toMatchObject({ email, role: 'moderator' });
      expect(JSON.stringify(row)).not.toMatch(/scrypt/);

      // The new user can log in with the password they were given.
      const created = await http().post('/admin/auth/login').send({ email, password: 'long-enough-password' });
      expect(created.status).toBe(200);
    });

    it('rejects a duplicate e-mail with 409 and writes no audit row', async () => {
      const token = await login(admin);
      const before = (await auditFor(tenant.id)).length;
      const res = await http()
        .post('/admin/users')
        .set(bearer(token))
        .send({ email: viewer.email, displayName: 'Dup', role: 'viewer', password: 'long-enough-password' });
      expect(res.status).toBe(409);
      expect((await auditFor(tenant.id)).length).toBe(before);
    });

    it('rejects a short password', async () => {
      const res = await http()
        .post('/admin/users')
        .set(bearer(await login(admin)))
        .send({ email: 'short@test.local', displayName: 'S', role: 'viewer', password: 'short' });
      expect(res.status).toBe(400);
    });

    it('admin cannot create an owner, promote to owner, or change an owner', async () => {
      const token = await login(admin);
      const create = await http()
        .post('/admin/users')
        .set(bearer(token))
        .send({ email: 'boss@test.local', displayName: 'Boss', role: 'owner', password: 'long-enough-password' });
      expect(create.status).toBe(403);
      expect((await http().patch(`/admin/users/${viewer.id}`).set(bearer(token)).send({ role: 'owner' })).status).toBe(403);
      expect((await http().patch(`/admin/users/${owner.id}`).set(bearer(token)).send({ active: false })).status).toBe(403);
    });

    it('nobody can change their own role or deactivate themselves', async () => {
      const token = await login(owner);
      expect((await http().patch(`/admin/users/${owner.id}`).set(bearer(token)).send({ role: 'viewer' })).status).toBe(400);
      expect((await http().patch(`/admin/users/${owner.id}`).set(bearer(token)).send({ active: false })).status).toBe(400);
      expect((await http().patch(`/admin/users/${owner.id}`).set(bearer(token)).send({ displayName: 'Still Owner' })).status).toBe(200);
    });

    it('owner updates a user; audit keeps before and after', async () => {
      const target = await fx.user(tenant.id, 'viewer');
      const token = await login(owner);
      const res = await http().patch(`/admin/users/${target.id}`).set(bearer(token)).send({ role: 'analyst', password: 'another-long-password' });
      expect(res.status).toBe(200);
      expect(res.body.role).toBe('analyst');

      const [row] = (await auditFor(tenant.id)).filter((r) => r.action === 'user.update' && r.entityId === target.id);
      expect(row?.before).toMatchObject({ role: 'viewer' });
      expect(row?.after).toMatchObject({ role: 'analyst', passwordChanged: true });
      expect(JSON.stringify(row)).not.toMatch(/scrypt|another-long-password/);

      const relogin = await http().post('/admin/auth/login').send({ email: target.email, password: 'another-long-password' });
      expect(relogin.status).toBe(200);
    });

    it('rejects unknown fields and empty updates', async () => {
      const token = await login(owner);
      expect((await http().patch(`/admin/users/${viewer.id}`).set(bearer(token)).send({})).status).toBe(400);
      expect((await http().patch(`/admin/users/${viewer.id}`).set(bearer(token)).send({ tenantId: other.id })).status).toBe(400);
      expect((await http().patch('/admin/users/not-a-uuid').set(bearer(token)).send({ active: true })).status).toBe(400);
    });
  });

  describe('tenant isolation', () => {
    it("lists only the caller's tenant", async () => {
      const res = await http().get('/admin/users').set(bearer(await login(owner)));
      expect(res.status).toBe(200);
      const emails = res.body.items.map((u: { email: string }) => u.email);
      expect(emails).toContain(admin.email);
      expect(emails).not.toContain(otherOwner.email);
    });

    it("cannot change another tenant's user: 404, row untouched", async () => {
      const res = await http().patch(`/admin/users/${otherOwner.id}`).set(bearer(await login(owner))).send({ active: false });
      expect(res.status).toBe(404);
      const [row] = await fx.admin.db.select({ active: users.active }).from(users).where(eq(users.id, otherOwner.id));
      expect(row?.active).toBe(true);
    });

    it("the audit log shows only the caller's tenant, newest first, and filters", async () => {
      const res = await http().get('/admin/audit-log?limit=200').set(bearer(await login(owner)));
      expect(res.status).toBe(200);
      const items = res.body.items as { tenantId: string; at: string; action: string }[];
      expect(items.length).toBeGreaterThan(3);
      expect(items.every((i) => i.tenantId === tenant.id)).toBe(true);
      const times = items.map((i) => Date.parse(i.at));
      expect(times).toEqual([...times].sort((x, y) => y - x));

      const filtered = await http().get('/admin/audit-log?action=user.create').set(bearer(await login(owner)));
      expect(filtered.body.items.length).toBeGreaterThan(0);
      expect(filtered.body.items.every((i: { action: string }) => i.action === 'user.create')).toBe(true);

      expect((await http().get('/admin/audit-log?limit=5000').set(bearer(await login(owner)))).status).toBe(400);
    });
  });
});
