/** M6 worker jobs: webhook delivery, alerts, and the purge of taken-down raw payloads. */
import { alertChannels, alertState, collectionRuns, connectors, contentItems, createDb, eq, reviews, places, takedownRequests, tenants, watchTargets, webhookDeliveries, webhooks, type DbHandle } from '@hub/db';
import { TestFixtures, dbTestsEnabled, type TestTenant } from '@hub/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runAlertTick } from '../src/alerts.js';
import { PLACE_ID_MAX_AGE_MS, runPlaceIdRefreshTick } from '../src/place-ids.js';
import { ConnectorError, type PlaceIdRefresh } from '@hub/connectors';
import { auditLog } from '@hub/db';
import { InMemoryRawStore } from '../src/pipeline/raw-store.js';
import { runPurgeTick } from '../src/purge.js';
import { backoffMs, MAX_ATTEMPTS, refuseReason, runWebhookTick, sign } from '../src/webhooks.js';
import { createHmac } from 'node:crypto';

describe('webhook helpers', () => {
  it('signs the raw body with HMAC-SHA256', () => {
    expect(sign('s3cret', '{"a":1}')).toBe(`sha256=${createHmac('sha256', 's3cret').update('{"a":1}').digest('hex')}`);
  });
  it('waits longer after each failure, up to six hours', () => {
    expect([1, 2, 3, 4].map(backoffMs)).toEqual([60_000, 120_000, 240_000, 480_000]);
    expect(backoffMs(30)).toBe(6 * 3_600_000);
  });
  it('refuses private addresses, including names that resolve to them', async () => {
    const strict = { allowPrivate: false };
    expect(await refuseReason('http://example.al/h', strict)).toMatch(/https/);
    expect(await refuseReason('https://127.0.0.1/h', strict)).toBeTruthy();
    expect(await refuseReason('https://10.0.0.5/h', strict)).toBeTruthy();
    expect(await refuseReason('https://rebind.example.al/h', { ...strict, resolve: async () => ['93.184.216.34', '169.254.169.254'] })).toMatch(/private/);
    expect(await refuseReason('https://ok.example.al/h', { ...strict, resolve: async () => ['93.184.216.34'] })).toBeNull();
    expect(await refuseReason('https://gone.example.al/h', { ...strict, resolve: async () => { throw new Error('ENOTFOUND'); } })).toMatch(/resolve/);
  });
});

describe.skipIf(!dbTestsEnabled())('M6 jobs', () => {
  let fx: TestFixtures;
  let app: DbHandle;
  let tenant: TestTenant;
  let hookId: string;
  let place: string;
  const T0 = Date.parse('2026-07-15T12:00:00Z');
  let now = T0;

  beforeAll(async () => {
    fx = new TestFixtures();
    app = createDb(process.env.DATABASE_URL!, { max: 4 });
    tenant = await fx.tenant('m6-jobs');
    [{ id: place }] = (await fx.admin.db.insert(places).values({ tenantId: tenant.id, slug: 'ksamil', names: { sq: 'Ksamil', en: 'Ksamil' }, type: 'village' }).returning({ id: places.id })) as [{ id: string }];
    [{ id: hookId }] = (await fx.admin.db.insert(webhooks).values({ tenantId: tenant.id, url: 'https://hooks.example.al/in', secret: 'whsec_test', events: ['content.published'] }).returning({ id: webhooks.id })) as [{ id: string }];
  });
  afterAll(async () => {
    await app?.close();
    await fx?.cleanup();
  });

  const queue = async (n = 1) => {
    await fx.admin.db.insert(webhookDeliveries).values(Array.from({ length: n }, (_, i) => ({ tenantId: tenant.id, webhookId: hookId, event: 'content.published', payload: { event: 'content.published', n: i }, nextAttemptAt: new Date(now) })));
  };
  const rows = () => fx.admin.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.tenantId, tenant.id));
  const resolvePublic = async () => ['93.184.216.34'];

  describe('webhook delivery', () => {
    it('sends signed JSON and marks the delivery done', async () => {
      await queue();
      const seen: { url: string; headers: Record<string, string>; body: string }[] = [];
      const fakeFetch = (async (url: string, init: RequestInit) => {
        seen.push({ url, headers: init.headers as Record<string, string>, body: init.body as string });
        return new Response('ok', { status: 200 });
      }) as unknown as typeof fetch;
      const result = await runWebhookTick({ db: app.db, now: () => now, fetch: fakeFetch, resolve: resolvePublic, onlyTenants: [tenant.id] });
      expect(result).toEqual({ delivered: 1, retrying: 0, failed: 0 });
      expect(seen[0]!.url).toBe('https://hooks.example.al/in');
      expect(seen[0]!.headers['x-hub-signature']).toBe(sign('whsec_test', seen[0]!.body));
      expect(seen[0]!.headers['x-hub-event']).toBe('content.published');
      expect(JSON.parse(seen[0]!.body)).toMatchObject({ event: 'content.published' });
      expect((await rows())[0]).toMatchObject({ status: 'delivered', attempts: 1, lastStatusCode: 200 });
      // Delivered rows are never sent again.
      expect(await runWebhookTick({ db: app.db, now: () => now, fetch: fakeFetch, resolve: resolvePublic, onlyTenants: [tenant.id] })).toEqual({ delivered: 0, retrying: 0, failed: 0 });
    });

    it('retries failures with backoff, then gives up after the last attempt', async () => {
      await fx.admin.db.delete(webhookDeliveries).where(eq(webhookDeliveries.tenantId, tenant.id));
      await queue();
      let calls = 0;
      const failing = (async () => {
        calls++;
        return new Response('no', { status: 503 });
      }) as unknown as typeof fetch;
      const tick = () => runWebhookTick({ db: app.db, now: () => now, fetch: failing, resolve: resolvePublic, onlyTenants: [tenant.id] });
      expect(await tick()).toEqual({ delivered: 0, retrying: 1, failed: 0 });
      // Not due yet: nothing is sent.
      expect(await tick()).toEqual({ delivered: 0, retrying: 0, failed: 0 });
      expect(calls).toBe(1);
      for (let attempt = 2; attempt < MAX_ATTEMPTS; attempt++) {
        now += backoffMs(attempt - 1) + 1;
        expect(await tick()).toEqual({ delivered: 0, retrying: 1, failed: 0 });
      }
      now += 7 * 3_600_000;
      expect(await tick()).toEqual({ delivered: 0, retrying: 0, failed: 1 });
      expect((await rows())[0]).toMatchObject({ status: 'failed', attempts: MAX_ATTEMPTS, lastStatusCode: 503, lastError: 'Receiver answered 503' });
    });

    it('never calls an address that resolves to a private one, and does not retry it', async () => {
      await fx.admin.db.delete(webhookDeliveries).where(eq(webhookDeliveries.tenantId, tenant.id));
      await queue();
      const fetchSpy = (async () => {
        throw new Error('must not be called');
      }) as unknown as typeof fetch;
      const result = await runWebhookTick({ db: app.db, now: () => now, fetch: fetchSpy, resolve: async () => ['169.254.169.254'], onlyTenants: [tenant.id] });
      expect(result).toEqual({ delivered: 0, retrying: 0, failed: 1 });
      expect((await rows())[0]!.lastError).toMatch(/private/);
    });

    it('does not follow redirects and treats them as failures', async () => {
      await fx.admin.db.delete(webhookDeliveries).where(eq(webhookDeliveries.tenantId, tenant.id));
      await queue();
      let redirect: string | undefined;
      const f = (async (_u: string, init: RequestInit) => {
        redirect = init.redirect;
        return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } });
      }) as unknown as typeof fetch;
      const result = await runWebhookTick({ db: app.db, now: () => now, fetch: f, resolve: resolvePublic, onlyTenants: [tenant.id] });
      expect(redirect).toBe('manual');
      expect(result.retrying).toBe(1);
    });

    it('fails deliveries of a switched-off webhook', async () => {
      await fx.admin.db.delete(webhookDeliveries).where(eq(webhookDeliveries.tenantId, tenant.id));
      await fx.admin.db.update(webhooks).set({ active: false }).where(eq(webhooks.id, hookId));
      await queue();
      const result = await runWebhookTick({ db: app.db, now: () => now, resolve: resolvePublic, onlyTenants: [tenant.id] });
      expect(result.failed).toBe(1);
      await fx.admin.db.update(webhooks).set({ active: true }).where(eq(webhooks.id, hookId));
    });
  });

  describe('alerts', () => {
    const sent: string[] = [];
    const send = async (_c: unknown, text: string) => {
      sent.push(text);
      return { ok: true } as const;
    };
    const tick = () => runAlertTick({ db: app.db, now: () => now, send, onlyTenants: [tenant.id] });

    it('finds problems but sends nothing without a channel, and remembers nothing', async () => {
      await fx.admin.db.insert(reviews).values({ tenantId: tenant.id, placeId: place, source: 'google_places', externalId: 'rv1', rating: '1.0', text: 'Dirty', createdAt: new Date(now - 3_600_000) });
      const result = await tick();
      expect(result).toMatchObject({ found: 1, sent: 0 });
      expect(await fx.admin.db.select().from(alertState).where(eq(alertState.tenantId, tenant.id))).toHaveLength(0);
    });

    it('sends each condition once, and again only after its cooldown', async () => {
      await fx.admin.db.insert(alertChannels).values({ tenantId: tenant.id, kind: 'slack', name: 'ops', config: { url: 'https://hooks.slack.com/services/T/B/x' } });
      // A failing connector: three failed runs in the last day.
      const [conn] = await fx.admin.db.insert(connectors).values({ tenantId: tenant.id, key: 'youtube.api', source: 'youtube', tier: 1, enabled: true }).returning();
      const [target] = await fx.admin.db.insert(watchTargets).values({ tenantId: tenant.id, kind: 'keyword', source: 'youtube', value: 'x' }).returning();
      await fx.admin.db.insert(collectionRuns).values([1, 2, 3].map((i) => ({ tenantId: tenant.id, targetId: target!.id, connectorId: conn!.id, status: 'failed' as const, startedAt: new Date(now - i * 3_600_000), error: 'quota' })));

      sent.length = 0;
      const first = await tick();
      expect(first.sent).toBe(2); // negative review + failing source
      expect(sent.some((t) => /Dirty/.test(t))).toBe(true);
      expect(sent.some((t) => /Source failing/.test(t))).toBe(true);

      // Same conditions a minute later: nothing new goes out.
      now += 60_000;
      sent.length = 0;
      const second = await tick();
      expect(second).toMatchObject({ sent: 0, suppressed: 2 });
      expect(sent).toHaveLength(0);

      // The review alert is once-only; the failing source repeats after its 6-hour cooldown.
      now += 7 * 3_600_000;
      await fx.admin.db.insert(collectionRuns).values({ tenantId: tenant.id, targetId: target!.id, connectorId: conn!.id, status: 'failed' as const, startedAt: new Date(now - 1000), error: 'quota' });
      await fx.admin.db.update(reviews).set({ createdAt: new Date(now - 3_600_000) }).where(eq(reviews.externalId, 'rv1'));
      sent.length = 0;
      await tick();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatch(/Source failing/);
    });

    it('warns at 80% and at 100% of the monthly budget', async () => {
      await fx.admin.db.update(tenants).set({ settings: { budget: { monthlyCents: 1000 } } }).where(eq(tenants.id, tenant.id));
      const [conn] = await fx.admin.db.select().from(connectors).where(eq(connectors.tenantId, tenant.id));
      const [target] = await fx.admin.db.select().from(watchTargets).where(eq(watchTargets.tenantId, tenant.id));
      const run = (cents: string) => fx.admin.db.insert(collectionRuns).values({ tenantId: tenant.id, targetId: target!.id, connectorId: conn!.id, status: 'succeeded' as const, startedAt: new Date(now - 60_000), costCents: cents });
      await run('850');
      sent.length = 0;
      await tick();
      expect(sent.some((t) => /80%/.test(t))).toBe(true);
      await run('200');
      sent.length = 0;
      await tick();
      expect(sent.some((t) => /used up/.test(t))).toBe(true);
    });

    it('reports a takedown that is overdue', async () => {
      await fx.admin.db.insert(takedownRequests).values({ tenantId: tenant.id, requester: 'A creator', scope: 'place', placeId: place, receivedAt: new Date(now - 80 * 3_600_000), dueAt: new Date(now - 8 * 3_600_000) });
      sent.length = 0;
      await tick();
      expect(sent.some((t) => /OVERDUE/.test(t))).toBe(true);
    });

    it('an e-mail channel gets the alert through the mailer, and reports "not set up" without one', async () => {
      await fx.admin.db.delete(alertState).where(eq(alertState.tenantId, tenant.id));
      await fx.admin.db.update(alertChannels).set({ enabled: false }).where(eq(alertChannels.tenantId, tenant.id));
      const [channel] = await fx.admin.db.insert(alertChannels).values({ tenantId: tenant.id, kind: 'email', name: 'inbox', config: { to: 'ops@example.al' } }).returning();
      // No mailer (SMTP not configured): nothing is sent and nothing is recorded as sent.
      const off = await runAlertTick({ db: app.db, now: () => now, onlyTenants: [tenant.id] });
      expect(off.found).toBeGreaterThan(0);
      expect(off.sent).toBe(0);
      const mails: { to: string; subject: string; text: string }[] = [];
      const on = await runAlertTick({ db: app.db, now: () => now, onlyTenants: [tenant.id], mail: async (to, subject, text) => (mails.push({ to, subject, text }), { ok: true }) });
      expect(on.sent).toBe(off.found);
      expect(mails).toHaveLength(off.found);
      expect(mails.every((m) => m.to === 'ops@example.al' && m.subject.startsWith('Albania Content Hub: ') && m.text.length > 0)).toBe(true);
      await fx.admin.db.delete(alertChannels).where(eq(alertChannels.id, channel!.id));
      await fx.admin.db.update(alertChannels).set({ enabled: true }).where(eq(alertChannels.tenantId, tenant.id));
    });

    it('does not record an alert as sent when every channel fails', async () => {
      await fx.admin.db.delete(alertState).where(eq(alertState.tenantId, tenant.id));
      const res = await runAlertTick({ db: app.db, now: () => now, send: async () => ({ ok: false, error: 'down' }), onlyTenants: [tenant.id] });
      expect(res.sent).toBe(0);
      expect(await fx.admin.db.select().from(alertState).where(eq(alertState.tenantId, tenant.id))).toHaveLength(0);
    });
  });

  describe('yearly check of Google place IDs', () => {
    const DAY = 24 * 3_600_000;
    const add = async (slug: string, googlePlaceId: string | null, checkedDaysAgo: number | null) => {
      const [row] = await fx.admin.db
        .insert(places)
        .values({ tenantId: tenant.id, slug, names: { sq: slug }, type: 'beach', googlePlaceId, googlePlaceIdCheckedAt: checkedDaysAgo === null ? null : new Date(T0 - checkedDaysAgo * DAY) })
        .returning({ id: places.id });
      return row!.id;
    };
    const read = async (id: string) => (await fx.admin.db.select().from(places).where(eq(places.id, id)))[0]!;
    const refresher = (answers: Record<string, PlaceIdRefresh | Error>) => {
      const asked: string[] = [];
      return { asked, refreshPlaceId: async (id: string) => {
        asked.push(id);
        const a = answers[id] ?? { status: 'current' as const };
        if (a instanceof Error) throw a;
        return a;
      } };
    };
    const tick = (r: ReturnType<typeof refresher> | undefined, over: object = {}) => runPlaceIdRefreshTick({ db: app.db, refresher: r, now: () => T0, onlyTenants: [tenant.id], ...over });

    it('does nothing at all while Google is switched off', async () => {
      const old = await add('pid-off', 'ChIJold_off_0001', 400);
      expect(await tick(undefined)).toEqual({ checked: 0, changed: 0, obsolete: 0, failed: 0, skipped: 'google_off' });
      expect((await read(old)).googlePlaceId).toBe('ChIJold_off_0001');
      await fx.admin.db.delete(places).where(eq(places.id, old));
    });

    it('asks only about IDs older than 11 months or of unknown age; keeps, replaces or clears them, and writes it down', async () => {
      const fresh = await add('pid-fresh', 'ChIJfresh_000001', 30);
      const same = await add('pid-same', 'ChIJsame_0000001', 340);
      const unknown = await add('pid-unknown', 'ChIJunknown_0001', null);
      const moved = await add('pid-moved', 'ChIJmoved_000001', 400);
      const gone = await add('pid-gone', 'ChIJgone_0000001', 500);
      const none = await add('pid-none', null, null);

      const r = refresher({ ChIJmoved_000001: { status: 'changed', id: 'ChIJmoved_NEW001' }, ChIJgone_0000001: { status: 'obsolete' } });
      expect(await tick(r)).toEqual({ checked: 4, changed: 1, obsolete: 1, failed: 0 });
      expect(r.asked.sort()).toEqual(['ChIJgone_0000001', 'ChIJmoved_000001', 'ChIJsame_0000001', 'ChIJunknown_0001']);

      expect(await read(fresh)).toMatchObject({ googlePlaceId: 'ChIJfresh_000001', googlePlaceIdCheckedAt: new Date(T0 - 30 * DAY) });
      expect(await read(same)).toMatchObject({ googlePlaceId: 'ChIJsame_0000001', googlePlaceIdCheckedAt: new Date(T0) });
      expect(await read(unknown)).toMatchObject({ googlePlaceId: 'ChIJunknown_0001', googlePlaceIdCheckedAt: new Date(T0) });
      expect(await read(moved)).toMatchObject({ googlePlaceId: 'ChIJmoved_NEW001', googlePlaceIdCheckedAt: new Date(T0) });
      expect(await read(gone)).toMatchObject({ googlePlaceId: null, googlePlaceIdCheckedAt: null });
      expect((await read(none)).googlePlaceId).toBeNull();

      const log = (await fx.admin.db.select().from(auditLog).where(eq(auditLog.tenantId, tenant.id))).filter((a) => a.action.startsWith('place.google_id'));
      expect(log.map((a) => [a.action, a.entityId, a.userId]).sort()).toEqual([['place.google_id_changed', moved, null], ['place.google_id_obsolete', gone, null]].sort());
      expect(log.find((a) => a.entityId === moved)).toMatchObject({ before: { googlePlaceId: 'ChIJmoved_000001' }, after: expect.objectContaining({ googlePlaceId: 'ChIJmoved_NEW001' }) });

      // Everything is fresh now: the next run asks Google nothing.
      const again = refresher({});
      expect(await tick(again)).toEqual({ checked: 0, changed: 0, obsolete: 0, failed: 0 });
      expect(again.asked).toEqual([]);
      expect(PLACE_ID_MAX_AGE_MS).toBeLessThan(365 * DAY);
    });

    it('one failing place does not stop the rest; a bad key or "paid services off" stops the run and changes nothing', async () => {
      const a = await add('pid-err-a', 'ChIJerr_a_000001', 400);
      const b = await add('pid-err-b', 'ChIJerr_b_000001', 399);
      const flaky = refresher({ ChIJerr_a_000001: new ConnectorError('transient', 'HTTP 500') });
      expect(await tick(flaky)).toEqual({ checked: 1, changed: 0, obsolete: 0, failed: 1 });
      expect((await read(a)).googlePlaceIdCheckedAt).toEqual(new Date(T0 - 400 * DAY));
      expect((await read(b)).googlePlaceIdCheckedAt).toEqual(new Date(T0));

      const refused = refresher({ ChIJerr_a_000001: new ConnectorError('paid_disabled', 'PAID_SERVICES_ENABLED is false') });
      expect(await tick(refused)).toMatchObject({ checked: 0, stopped: 'paid_disabled' });
      expect((await read(a)).googlePlaceId).toBe('ChIJerr_a_000001');
    });

    it('asks about a few places per run, oldest first', async () => {
      const r = refresher({});
      await add('pid-batch-1', 'ChIJbatch_000001', 700);
      await add('pid-batch-2', 'ChIJbatch_000002', 600);
      expect((await tick(r, { batchLimit: 2 })).checked).toBe(2);
      expect(r.asked).toEqual(['ChIJbatch_000001', 'ChIJbatch_000002']);
    });
  });

  describe('purge of taken-down raw payloads', () => {
    it('deletes the stored object and clears the key; other items keep theirs', async () => {
      const raw = new InMemoryRawStore();
      await raw.put('raw/a', { x: 1 });
      await raw.put('raw/b', { x: 2 });
      const base = { tenantId: tenant.id, type: 'video' as const, source: 'youtube' as const, url: 'https://www.youtube.com/watch?v=p' };
      await fx.admin.db.insert(contentItems).values([
        { ...base, externalId: 'p1', status: 'taken_down', rawKey: 'raw/a' },
        { ...base, externalId: 'p2', status: 'published', rawKey: 'raw/b' },
      ]);
      expect(await runPurgeTick({ db: app.db, raw, onlyTenants: [tenant.id] })).toEqual({ purged: 1, failed: 0 });
      expect(await raw.get('raw/a')).toBeUndefined();
      expect(await raw.get('raw/b')).toEqual({ x: 2 });
      const [gone] = await fx.admin.db.select().from(contentItems).where(eq(contentItems.externalId, 'p1'));
      expect(gone!.rawKey).toBeNull();
      expect(await runPurgeTick({ db: app.db, raw, onlyTenants: [tenant.id] })).toEqual({ purged: 0, failed: 0 });
    });
  });
});
