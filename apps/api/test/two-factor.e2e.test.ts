/** Two-factor sign-in, end to end against the real API and database. */
import { auditLog, eq, users } from '@hub/db';
import { TestFixtures, dbTestsEnabled, type TestTenant, type TestUser } from '@hub/db/testing';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { LoginThrottle } from '../src/auth/login-throttle.js';
import { codeForStep, stepAt } from '../src/auth/totp.js';
import { TwoFactorService } from '../src/auth/two-factor.service.js';

describe.skipIf(!dbTestsEnabled())('two-factor sign-in', () => {
  let app: INestApplication;
  let fx: TestFixtures;
  let tenant: TestTenant;
  let other: TestTenant;
  let user: TestUser, owner: TestUser, viewer: TestUser, otherOwner: TestUser;
  let twoFactor: TwoFactorService;
  let throttle: LoginThrottle;
  /** The service's clock, moved forward so every code is from a step not used before. */
  let now = Date.now();
  const http = () => request(app.getHttpServer());
  const login = (u: TestUser, code?: string) => http().post('/admin/auth/login').send({ email: u.email, password: u.password, ...(code !== undefined && { code }) });
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const row = async (id: string) => (await fx.admin.db.select().from(users).where(eq(users.id, id)))[0]!;
  const audits = async (action: string) => (await fx.admin.db.select().from(auditLog).where(eq(auditLog.tenantId, tenant.id))).filter((a) => a.action === action);
  const nextCode = (secret: string) => {
    now += 30_000;
    return codeForStep(secret, stepAt(now));
  };

  let token: string;
  let secret: string;
  let recoveryCodes: string[];

  beforeAll(async () => {
    fx = new TestFixtures();
    tenant = await fx.tenant('2fa');
    other = await fx.tenant('2fa-other');
    user = await fx.user(tenant.id, 'moderator');
    owner = await fx.user(tenant.id, 'owner');
    viewer = await fx.user(tenant.id, 'viewer');
    otherOwner = await fx.user(other.id, 'owner');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    twoFactor = app.get(TwoFactorService);
    throttle = app.get(LoginThrottle);
    twoFactor.now = () => now;
    token = (await login(user)).body.accessToken as string;
  });
  afterAll(async () => {
    await app?.close();
    await fx?.cleanup();
  });

  it('is off to begin with, and needs a session', async () => {
    expect((await http().get('/admin/auth/2fa')).status).toBe(401);
    expect((await http().get('/admin/auth/2fa').set(bearer(token))).body).toEqual({ enabled: false, enabledAt: null, recoveryCodesLeft: 0, required: false });
  });

  it('setup needs the password and returns a secret that is stored encrypted', async () => {
    expect((await http().post('/admin/auth/2fa/setup').set(bearer(token)).send({ password: 'wrong-password-123' })).status).toBe(401);
    const res = await http().post('/admin/auth/2fa/setup').set(bearer(token)).send({ password: user.password });
    expect(res.status).toBe(200);
    secret = res.body.secret as string;
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(res.body.otpauthUrl).toContain(`secret=${secret}`);
    const stored = await row(user.id);
    expect(stored.totpSecret).toMatch(/^v1\./);
    expect(stored.totpSecret).not.toContain(secret);
    // Not in force yet: sign-in still works with the password alone.
    expect(stored.totpEnabledAt).toBeNull();
    expect((await login(user)).status).toBe(200);
  });

  it('a wrong code does not switch it on; the right one does and gives ten recovery codes once', async () => {
    expect((await http().post('/admin/auth/2fa/enable').set(bearer(token)).send({ code: '000000' })).status).toBe(400);
    expect((await row(user.id)).totpEnabledAt).toBeNull();

    const res = await http().post('/admin/auth/2fa/enable').set(bearer(token)).send({ code: nextCode(secret) });
    expect(res.status).toBe(200);
    recoveryCodes = res.body.recoveryCodes as string[];
    expect(recoveryCodes).toHaveLength(10);
    const stored = await row(user.id);
    expect(stored.totpEnabledAt).not.toBeNull();
    expect(stored.totpRecoveryHashes).toHaveLength(10);
    for (const code of recoveryCodes) expect(JSON.stringify(stored.totpRecoveryHashes)).not.toContain(code);
    expect((await http().get('/admin/auth/2fa').set(bearer(token))).body).toMatchObject({ enabled: true, recoveryCodesLeft: 10 });
    expect(await audits('auth.2fa_enabled')).toHaveLength(1);
    // Neither the secret nor the codes are written to the audit log.
    expect(JSON.stringify(await audits('auth.2fa_enabled'))).not.toContain(secret);
    expect((await http().post('/admin/auth/2fa/enable').set(bearer(token)).send({ code: nextCode(secret) })).status).toBe(409);
    expect((await http().post('/admin/auth/2fa/setup').set(bearer(token)).send({ password: user.password })).status).toBe(409);
  });

  it('sign-in now needs the code: none, wrong, right', async () => {
    const none = await login(user);
    expect(none.status).toBe(401);
    expect(none.body).toMatchObject({ twoFactorRequired: true });
    expect(none.body.accessToken).toBeUndefined();

    const wrong = await login(user, '000000');
    expect(wrong.status).toBe(401);
    expect(wrong.body).toMatchObject({ twoFactorRequired: true, message: 'That code is not right' });
    expect((await audits('auth.login_failed')).some((a) => (a.after as { reason?: string }).reason === 'bad_2fa_code')).toBe(true);

    // A wrong password never reveals that two-factor is on.
    const badPassword = await http().post('/admin/auth/login').send({ email: user.email, password: 'wrong-password-123', code: nextCode(secret) });
    expect(badPassword.status).toBe(401);
    expect(badPassword.body.twoFactorRequired).toBeUndefined();

    const ok = await login(user, nextCode(secret));
    expect(ok.status).toBe(200);
    expect(ok.body.accessToken).toEqual(expect.any(String));
    throttle.reset(`${user.email.toLowerCase()}|::ffff:127.0.0.1`);
  });

  it('a code works once', async () => {
    const code = nextCode(secret);
    expect((await login(user, code)).status).toBe(200);
    expect((await login(user, code)).status).toBe(401);
    throttle.reset(twoFactor.throttleKey(user.id));
  });

  it('a recovery code signs in once and is then gone', async () => {
    const code = recoveryCodes[0]!;
    const first = await login(user, code.toUpperCase());
    expect(first.status).toBe(200);
    expect((await login(user, code)).status).toBe(401);
    expect((await row(user.id)).totpRecoveryHashes).toHaveLength(9);
    const signIns = await audits('auth.login');
    expect(signIns.some((a) => (a.after as { secondFactor?: string } | null)?.secondFactor === 'recovery')).toBe(true);
    throttle.reset(twoFactor.throttleKey(user.id));
  });

  it('guessing codes is cut off per account, even with the right password', async () => {
    for (let i = 0; i < LoginThrottle.MAX_FAILURES; i++) expect((await login(user, '111111')).status).toBe(401);
    const locked = await login(user, nextCode(secret));
    expect(locked.status).toBe(429);
    throttle.reset(twoFactor.throttleKey(user.id));
    expect((await login(user, nextCode(secret))).status).toBe(200);
  });

  it('new recovery codes need a current app code and replace the old ones', async () => {
    expect((await http().post('/admin/auth/2fa/recovery-codes').set(bearer(token)).send({ code: recoveryCodes[1] })).status).toBe(400);
    throttle.reset(twoFactor.throttleKey(user.id));
    const res = await http().post('/admin/auth/2fa/recovery-codes').set(bearer(token)).send({ code: nextCode(secret) });
    expect(res.status).toBe(200);
    expect(res.body.recoveryCodes).toHaveLength(10);
    expect((await login(user, recoveryCodes[2])).status).toBe(401);
    throttle.reset(twoFactor.throttleKey(user.id));
    recoveryCodes = res.body.recoveryCodes as string[];
  });

  it('switching it off needs the password and a code', async () => {
    expect((await http().post('/admin/auth/2fa/disable').set(bearer(token)).send({ password: 'wrong-password-123', code: nextCode(secret) })).status).toBe(401);
    expect((await http().post('/admin/auth/2fa/disable').set(bearer(token)).send({ password: user.password, code: '000000' })).status).toBe(400);
    expect((await row(user.id)).totpEnabledAt).not.toBeNull();
    throttle.reset(twoFactor.throttleKey(user.id));
    const res = await http().post('/admin/auth/2fa/disable').set(bearer(token)).send({ password: user.password, code: nextCode(secret) });
    expect(res.status).toBe(200);
    expect(await row(user.id)).toMatchObject({ totpSecret: null, totpEnabledAt: null, totpLastStep: null, totpRecoveryHashes: [] });
    expect((await login(user)).status).toBe(200);
    expect(await audits('auth.2fa_disabled')).toHaveLength(1);
  });

  it('an owner can switch it off for someone who lost their phone; lower roles and other tenants cannot', async () => {
    const setup = await http().post('/admin/auth/2fa/setup').set(bearer(token)).send({ password: user.password });
    secret = setup.body.secret as string;
    expect((await http().post('/admin/auth/2fa/enable').set(bearer(token)).send({ code: nextCode(secret) })).status).toBe(200);
    expect((await login(user)).status).toBe(401);

    const ownerToken = (await login(owner)).body.accessToken as string;
    const viewerToken = (await login(viewer)).body.accessToken as string;
    const otherToken = (await login(otherOwner)).body.accessToken as string;
    const listed = await http().get('/admin/users').set(bearer(ownerToken));
    expect(listed.body.items.find((u: { id: string }) => u.id === user.id)).toMatchObject({ twoFactor: true });
    expect(JSON.stringify(listed.body)).not.toMatch(/totp|v1\./i);

    expect((await http().patch(`/admin/users/${user.id}`).set(bearer(viewerToken)).send({ resetTwoFactor: true })).status).toBe(403);
    expect((await http().patch(`/admin/users/${user.id}`).set(bearer(otherToken)).send({ resetTwoFactor: true })).status).toBe(404);
    expect((await row(user.id)).totpEnabledAt).not.toBeNull();

    expect((await http().patch(`/admin/users/${user.id}`).set(bearer(ownerToken)).send({ resetTwoFactor: true })).status).toBe(200);
    expect(await row(user.id)).toMatchObject({ totpSecret: null, totpEnabledAt: null, totpRecoveryHashes: [] });
    expect((await login(user)).status).toBe(200);
    const updates = await audits('user.update');
    expect(updates.some((a) => (a.after as { twoFactorReset?: boolean }).twoFactorReset === true && a.userId === owner.id)).toBe(true);
  });

  describe('required by the owner', () => {
    let admin: TestUser;
    let ownerToken: string, adminToken: string, ownerSecret: string, adminSecret: string;
    const get = (path: string, t: string) => http().get(path).set(bearer(t));
    const setRule = (rule: string, t: string) => http().patch('/admin/auth/security').set(bearer(t)).send({ requireTwoFactor: rule });
    const enrol = async (u: TestUser, t: string) => {
      const setup = await http().post('/admin/auth/2fa/setup').set(bearer(t)).send({ password: u.password });
      expect(setup.status).toBe(200);
      const key = setup.body.secret as string;
      expect((await http().post('/admin/auth/2fa/enable').set(bearer(t)).send({ code: nextCode(key) })).status).toBe(200);
      return key;
    };

    it('only an owner sets the rule, and only once they use two-factor themselves', async () => {
      admin = await fx.user(tenant.id, 'admin');
      ownerToken = (await login(owner)).body.accessToken as string;
      adminToken = (await login(admin)).body.accessToken as string;
      const viewerToken = (await login(viewer)).body.accessToken as string;

      expect((await get('/admin/auth/security', ownerToken)).body).toMatchObject({ requireTwoFactor: 'none', enrolledUsers: 0, waitingUsers: 0 });
      expect((await get('/admin/auth/security', viewerToken)).status).toBe(403);
      expect((await setRule('everyone', viewerToken)).status).toBe(403);
      expect((await setRule('everyone', adminToken)).status).toBe(403);
      expect((await setRule('sometimes', ownerToken)).status).toBe(400);
      // The owner has no two-factor yet: requiring it of others is refused.
      const early = await setRule('admins', ownerToken);
      expect(early.status).toBe(400);
      expect(early.body.message).toMatch(/your own account first/);

      ownerSecret = await enrol(owner, ownerToken);
      const set = await setRule('admins', ownerToken);
      expect(set.status).toBe(200);
      // The admin is the one person the rule now holds back.
      expect(set.body).toMatchObject({ requireTwoFactor: 'admins', enrolledUsers: 1, waitingUsers: 1 });
    });

    it('a user it is required of can sign in, but reaches only their account until it is set up', async () => {
      adminToken = (await login(admin)).body.accessToken as string;
      const me = await get('/admin/auth/me', adminToken);
      expect(me.status).toBe(200);
      expect(me.body.twoFactorSetupRequired).toBe(true);
      for (const path of ['/admin/users', '/admin/places', '/admin/audit-log', '/admin/auth/security']) {
        const res = await get(path, adminToken);
        expect(res.status, path).toBe(403);
        expect(res.body.twoFactorSetupRequired, path).toBe(true);
      }
      expect((await http().post('/admin/users').set(bearer(adminToken)).send({ email: 'x@example.al', displayName: 'X', role: 'viewer', password: 'a-long-password-1' })).status).toBe(403);
      expect((await get('/admin/auth/2fa', adminToken)).body).toMatchObject({ enabled: false, required: true });

      adminSecret = await enrol(admin, adminToken);
      expect((await get('/admin/users', adminToken)).status).toBe(200);
      expect((await get('/admin/auth/me', adminToken)).body.twoFactorSetupRequired).toBeUndefined();
      expect((await get('/admin/auth/security', ownerToken)).body).toMatchObject({ enrolledUsers: 2, waitingUsers: 0 });
    });

    it('where it is required it cannot be switched off by the user; roles it is not required of are untouched', async () => {
      const off = await http().post('/admin/auth/2fa/disable').set(bearer(adminToken)).send({ password: admin.password, code: nextCode(adminSecret) });
      expect(off.status).toBe(403);
      expect((await row(admin.id)).totpEnabledAt).not.toBeNull();

      const modToken = (await login(user)).body.accessToken as string;
      expect((await get('/admin/auth/2fa', modToken)).body).toMatchObject({ enabled: false, required: false });
      expect((await get('/admin/places', modToken)).status).toBe(200);
    });

    it('"everyone" holds every role; another tenant is not affected', async () => {
      expect((await setRule('everyone', ownerToken)).body).toMatchObject({ requireTwoFactor: 'everyone' });
      const modToken = (await login(user)).body.accessToken as string;
      expect((await get('/admin/places', modToken)).status).toBe(403);
      expect((await get('/admin/auth/me', modToken)).body.twoFactorSetupRequired).toBe(true);
      const otherToken = (await login(otherOwner)).body.accessToken as string;
      expect((await get('/admin/users', otherToken)).status).toBe(200);
      expect((await get('/admin/auth/security', otherToken)).body.requireTwoFactor).toBe('none');
    });

    it('after a reset for a lost phone the user must set it up again; lifting the rule frees everyone', async () => {
      expect((await http().patch(`/admin/users/${admin.id}`).set(bearer(ownerToken)).send({ resetTwoFactor: true })).status).toBe(200);
      // The reset ended the admin's session; they sign in with the password alone and are held again.
      expect((await get('/admin/users', adminToken)).status).toBe(401);
      adminToken = (await login(admin)).body.accessToken as string;
      expect((await get('/admin/users', adminToken)).status).toBe(403);

      expect((await setRule('none', ownerToken)).body).toMatchObject({ requireTwoFactor: 'none', waitingUsers: 0 });
      expect((await get('/admin/users', adminToken)).status).toBe(200);
      const changes = await audits('auth.2fa_policy');
      expect(changes.map((a) => (a.after as { requireTwoFactor: string }).requireTwoFactor).sort()).toEqual(['admins', 'everyone', 'none']);
      expect(changes.every((a) => a.userId === owner.id)).toBe(true);
      void ownerSecret;
    });
  });
});
