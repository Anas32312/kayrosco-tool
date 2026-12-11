/** The fixes from the M8 security review, each proven against the real API and database. */
import { auditLog, eq } from '@hub/db';
import { TestFixtures, dbTestsEnabled, type TestTenant, type TestUser } from '@hub/db/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { LoginThrottle } from '../src/auth/login-throttle.js';
import { harden } from '../src/harden.js';
import { IntegrationsService } from '../src/integrations/integrations.service.js';
import { BAD_KEY_LIMIT_PER_MINUTE } from '../src/v1/api-key.guard.js';

describe.skipIf(!dbTestsEnabled())('security hardening', () => {
  let trusting: NestExpressApplication;
  let plain: NestExpressApplication;
  let fx: TestFixtures;
  let tenant: TestTenant;
  let owner: TestUser, victim: TestUser, member: TestUser;
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  /** A client address nobody else uses, so tests do not share a throttle. */
  let n = 0;
  const run = Math.floor(Math.random() * 250);
  const address = () => `198.${run}.113.${++n}`;

  async function start(trustedProxies: string[]): Promise<NestExpressApplication> {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const app = moduleRef.createNestApplication<NestExpressApplication>();
    harden(app, { trustedProxies });
    await app.init();
    return app;
  }
  const login = (app: NestExpressApplication, u: TestUser, password = u.password, from = address()) =>
    request(app.getHttpServer()).post('/admin/auth/login').set('X-Forwarded-For', from).send({ email: u.email, password });

  beforeAll(async () => {
    fx = new TestFixtures();
    tenant = await fx.tenant('hardening');
    owner = await fx.user(tenant.id, 'owner');
    victim = await fx.user(tenant.id, 'moderator');
    member = await fx.user(tenant.id, 'moderator');
    trusting = await start(['loopback']);
    plain = await start([]);
  });
  afterAll(async () => {
    await trusting?.close();
    await plain?.close();
    await fx?.cleanup();
  });

  it('sends the protective headers and does not name the framework', async () => {
    const res = await request(plain.getHttpServer()).get('/admin/users');
    expect(res.status).toBe(401);
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
  });

  it('believes X-Forwarded-For only from a trusted proxy', async () => {
    const ips = async (action: string, userId: string) =>
      (await fx.admin.db.select().from(auditLog).where(eq(auditLog.tenantId, tenant.id))).filter((a) => a.action === action && a.userId === userId).map((a) => a.ip);
    expect((await login(trusting, owner, owner.password, '203.0.113.200')).status).toBe(200);
    expect(await ips('auth.login', owner.id)).toEqual(['203.0.113.200']);
    expect((await login(plain, member, member.password, '203.0.113.201')).status).toBe(200);
    const seen = await ips('auth.login', member.id);
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toBe('203.0.113.201');
    expect(seen[0]).toMatch(/127\.0\.0\.1|::1/);
  });

  it('guesses sent at the same moment get no more tries than guesses sent in turn', async () => {
    const from = address();
    const results = await Promise.all(Array.from({ length: 12 }, () => login(trusting, victim, 'wrong-password-123', from)));
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 401)).toHaveLength(LoginThrottle.MAX_FAILURES);
    expect(statuses.filter((s) => s === 429)).toHaveLength(12 - LoginThrottle.MAX_FAILURES);
    // The right password from that address is refused too, while the lock lasts ...
    expect((await login(trusting, victim, victim.password, from)).status).toBe(429);
    // ... but the owner of the account, somewhere else, is not locked out.
    expect((await login(trusting, victim)).status).toBe(200);
  });

  it('one address trying many accounts is stopped as well', async () => {
    const from = address();
    let last = 0;
    for (let i = 0; i <= LoginThrottle.MAX_FAILURES_PER_ADDRESS; i++) {
      last = (await request(trusting.getHttpServer()).post('/admin/auth/login').set('X-Forwarded-For', from).send({ email: `nobody-${i}@example.com`, password: 'wrong-password-123' })).status;
      if (i < LoginThrottle.MAX_FAILURES_PER_ADDRESS) expect(last).toBe(401);
    }
    expect(last).toBe(429);
  }, 60_000);

  it('a right password does not use up tries', async () => {
    const from = address();
    for (let i = 0; i < LoginThrottle.MAX_FAILURES + 3; i++) expect((await login(trusting, member, member.password, from)).status).toBe(200);
  });

  it('changing a password signs the user out everywhere', async () => {
    const old = (await login(trusting, member)).body.accessToken as string;
    const admin = (await login(trusting, owner)).body.accessToken as string;
    expect((await request(trusting.getHttpServer()).get('/admin/auth/2fa').set(bearer(old))).status).toBe(200);
    const newPassword = 'a-new-password-4321';
    expect((await request(trusting.getHttpServer()).patch(`/admin/users/${member.id}`).set(bearer(admin)).send({ password: newPassword })).status).toBe(200);
    const refused = await request(trusting.getHttpServer()).get('/admin/auth/2fa').set(bearer(old));
    expect(refused.status).toBe(401);
    expect(refused.body.message).toMatch(/Sign in again/);
    const fresh = await login(trusting, member, newPassword);
    expect(fresh.status).toBe(200);
    expect((await request(trusting.getHttpServer()).get('/admin/auth/2fa').set(bearer(fresh.body.accessToken as string))).status).toBe(200);
    // The owner's own session is untouched.
    expect((await request(trusting.getHttpServer()).get('/admin/auth/2fa').set(bearer(admin))).status).toBe(200);
  });

  it('guessing API keys is slowed per address', async () => {
    const from = address();
    const guess = (i: number) => request(trusting.getHttpServer()).get('/v1/content').set('X-Forwarded-For', from).set('X-API-Key', `hub_live_${'x'.repeat(30)}${i}`);
    for (let i = 0; i < BAD_KEY_LIMIT_PER_MINUTE - 1; i++) expect((await guess(i)).status).toBe(401);
    // The very first requests may be counted in this process while Redis connects, so allow a few more.
    let stopped = await guess(900);
    for (let i = 0; i < 5 && stopped.status === 401; i++) stopped = await guess(901 + i);
    expect(stopped.status).toBe(429);
    expect(stopped.headers['retry-after']).toBeDefined();
    // Another address is not affected.
    expect((await request(trusting.getHttpServer()).get('/v1/content').set('X-Forwarded-For', address())).status).toBe(401);
  });

  it('a site to watch must be a public web address', async () => {
    const admin = (await login(trusting, owner)).body.accessToken as string;
    const add = (value: string) => request(trusting.getHttpServer()).post('/admin/targets').set(bearer(admin)).send({ kind: 'site', source: 'web', value });
    for (const value of ['http://redis:6379/', 'http://localhost/x', 'http://127.0.0.1:4000/admin', 'http://169.254.169.254/latest/meta-data', 'http://[::1]/', 'https://user:pass@example.al/', 'http://intranet.local/']) {
      const res = await add(value);
      expect(res.status, value).toBe(400);
    }
  });

  it('e-mail alert channel: off until SMTP is set up, then sends through the mailer', async () => {
    const admin = (await login(trusting, owner)).body.accessToken as string;
    const http = () => request(trusting.getHttpServer());
    const service = trusting.get(IntegrationsService);
    service.mail = undefined;

    for (const to of ['not-an-address', 'a@example.al, b@example.al', 'Name <a@example.al>']) {
      expect((await http().post('/admin/alert-channels').set(bearer(admin)).send({ kind: 'email', name: 'inbox', to })).status, to).toBe(400);
    }
    const created = await http().post('/admin/alert-channels').set(bearer(admin)).send({ kind: 'email', name: 'inbox', to: 'operations@example.al' });
    expect(created.status).toBe(201);
    const id = created.body.id as string;

    const list = await http().get('/admin/alert-channels').set(bearer(admin));
    expect(list.body.emailConfigured).toBe(false);
    expect(list.body.items).toEqual([expect.objectContaining({ id, kind: 'email', target: 'op…@example.al' })]);

    const off = await http().post(`/admin/alert-channels/${id}/test`).set(bearer(admin));
    expect(off.body).toEqual({ ok: false, error: expect.stringContaining('SMTP_HOST') });

    const mails: string[][] = [];
    service.mail = async (to, subject, text) => (mails.push([to, subject, text]), { ok: true });
    expect((await http().get('/admin/alert-channels').set(bearer(admin))).body.emailConfigured).toBe(true);
    expect((await http().post(`/admin/alert-channels/${id}/test`).set(bearer(admin))).body).toEqual({ ok: true });
    expect(mails).toEqual([['operations@example.al', 'Albania Content Hub: Test message. Alerts will arrive at this address.', 'Test message. Alerts will arrive at this address.']]);
  });
});
