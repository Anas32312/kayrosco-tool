import { describe, expect, it } from 'vitest';
import { SmartRouter, connectorScope, tenantScope, type CollectionJob, type RawItem, type RouterOptions } from '../src/index.js';
import { FakeConnector, PAID_ON, fakeClock, fakeItem } from '../src/testing/index.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const job: CollectionJob = { tenantId: TENANT, source: 'tiktok', capability: 'search_hashtag', query: 'ksamil', maxItems: 10 };
const MIN = 60_000;

function setup(connectors: FakeConnector[], extra: Partial<RouterOptions> = {}) {
  const clock = fakeClock();
  const router = new SmartRouter({ connectors, now: clock.now, sleep: clock.sleep, random: () => 1, spend: PAID_ON, ...extra });
  const received: { item: RawItem; via: string }[] = [];
  const run = (j: CollectionJob = job) => router.run(j, { onItem: (item, c) => void received.push({ item, via: c.id }) });
  return { router, clock, received, run };
}

const order = async (router: SmartRouter, j: CollectionJob = job) => (await router.plan(j)).candidates.map((c) => c.connector.id);

describe('routing: who may run', () => {
  it('takes only connectors that serve the source and the capability', async () => {
    const { router } = setup([
      new FakeConnector({ id: 'tiktok.a' }),
      new FakeConnector({ id: 'youtube.x', source: 'youtube', tier: 1 }),
      new FakeConnector({ id: 'tiktok.accounts', capabilities: ['account_feed'] }),
    ]);
    expect(await order(router)).toEqual(['tiktok.a']);
  });

  it('drops tier 3 for TikTok and YouTube whatever the panel says, but allows it for the open web', async () => {
    const { router, run } = setup([
      new FakeConnector({ id: 'tiktok.browser', tier: 3 }),
      new FakeConnector({ id: 'youtube.browser', source: 'youtube', tier: 3 }),
      new FakeConnector({ id: 'web.playwright', source: 'web', tier: 3 }),
    ]);
    const plan = await router.plan(job);
    expect(plan.candidates).toEqual([]);
    expect(plan.excluded).toEqual([{ connectorId: 'tiktok.browser', reason: 'policy' }]);
    expect((await run()).ok).toBe(false);
    expect((await router.plan({ ...job, source: 'youtube' })).excluded[0]?.reason).toBe('policy');
    expect(await order(router, { ...job, source: 'web' })).toEqual(['web.playwright']);
  });

  it('respects the per-tenant on/off switch', async () => {
    const { router } = setup([new FakeConnector({ id: 'a' }), new FakeConnector({ id: 'b' })], { isEnabled: (id) => id !== 'a' });
    const plan = await router.plan(job);
    expect(plan.candidates.map((c) => c.connector.id)).toEqual(['b']);
    expect(plan.excluded).toEqual([{ connectorId: 'a', reason: 'disabled' }]);
  });

  it('refuses duplicate connector ids', () => {
    expect(() => setup([new FakeConnector({ id: 'a' }), new FakeConnector({ id: 'a' })])).toThrow(/Duplicate/);
  });
});

describe('routing: ranking', () => {
  it('with no history: official before paid, then cheapest', async () => {
    const { router } = setup([
      new FakeConnector({ id: 'paid.dear', tier: 2, estimate: { cents: 50, quota: [] } }),
      new FakeConnector({ id: 'paid.cheap', tier: 2, estimate: { cents: 20, quota: [] } }),
      new FakeConnector({ id: 'official', tier: 1 }),
    ]);
    expect(await order(router)).toEqual(['official', 'paid.cheap', 'paid.dear']);
  });

  it('learns: a connector that keeps failing drops below one that works', async () => {
    const flaky = new FakeConnector({ id: 'a.flaky', script: [{ fail: 'bad_request' }] });
    const solid = new FakeConnector({ id: 'b.solid', script: [{ items: [fakeItem('1')] }] });
    const { router, run, clock } = setup([flaky, solid]);
    expect(await order(router)).toEqual(['a.flaky', 'b.solid']);
    await run();
    clock.advance(MIN);
    expect(await order(router)).toEqual(['b.solid', 'a.flaky']);
  });

  it('prefers the higher-yield connector, and the cheaper one per useful item', async () => {
    const { router, clock } = setup([new FakeConnector({ id: 'a' }), new FakeConnector({ id: 'b' })]);
    const record = (connectorId: string, items: number, costCents: number) =>
      router.store.recordRun({ connectorId, tenantId: TENANT, at: clock.now(), ok: true, items, costCents, latencyMs: 1_000 });
    await record('a', 5, 0);
    await record('b', 50, 0);
    expect(await order(router)).toEqual(['b', 'a']);

    const two = setup([new FakeConnector({ id: 'a' }), new FakeConnector({ id: 'b' })]);
    await two.router.store.recordRun({ connectorId: 'a', tenantId: TENANT, at: two.clock.now(), ok: true, items: 50, costCents: 500, latencyMs: 1_000 });
    await two.router.store.recordRun({ connectorId: 'b', tenantId: TENANT, at: two.clock.now(), ok: true, items: 50, costCents: 10, latencyMs: 1_000 });
    expect(await order(two.router)).toEqual(['b', 'a']);
  });

  it('pipeline quality feedback changes the ranking', async () => {
    const { router, clock } = setup([new FakeConnector({ id: 'a' }), new FakeConnector({ id: 'b' })]);
    for (const id of ['a', 'b']) {
      await router.store.recordRun({ connectorId: id, tenantId: TENANT, at: clock.now(), ok: true, items: 10, costCents: 0, latencyMs: 1_000 });
    }
    for (let i = 0; i < 10; i++) {
      await router.store.recordQuality({ connectorId: 'a', at: clock.now(), useful: false, quality: 0.1 });
      await router.store.recordQuality({ connectorId: 'b', at: clock.now(), useful: true, quality: 0.9 });
    }
    expect(await order(router)).toEqual(['b', 'a']);
  });

  it('forgets runs older than 30 days', async () => {
    const flaky = new FakeConnector({ id: 'a.flaky', script: [{ fail: 'bad_request' }, { items: [] }] });
    const { router, run, clock } = setup([flaky, new FakeConnector({ id: 'b.solid' })]);
    await run();
    expect(await order(router)).toEqual(['b.solid', 'a.flaky']);
    clock.advance(31 * 24 * 60 * MIN);
    expect(await order(router)).toEqual(['a.flaky', 'b.solid']);
  });
});

describe('running: retry and fallback', () => {
  it('runs the best connector and reports items, cost and the next cursor', async () => {
    const c = new FakeConnector({
      id: 'a',
      script: [{ items: [fakeItem('new', '2026-07-03T00:00:00Z'), fakeItem('older', '2026-07-01T00:00:00Z')], cost: { cents: 4, quota: [] } }],
    });
    const { router, received } = setup([c]);
    const result = await router.run(job, {
      cursorFor: () => ({ lastSeenId: 'x', lastSeenAt: '2026-06-01T00:00:00Z' }),
      onItem: (item, conn) => void received.push({ item, via: conn.id }),
    });
    expect(result).toMatchObject({ ok: true, connectorId: 'a', items: 2, cost: { cents: 4 } });
    expect(result.nextCursor).toEqual({ lastSeenId: 'new', lastSeenAt: '2026-07-03T00:00:00Z' });
    expect(c.calls[0]?.cursor).toEqual({ lastSeenId: 'x', lastSeenAt: '2026-06-01T00:00:00Z' });
    expect(received.map((r) => r.item.externalId)).toEqual(['new', 'older']);
  });

  it('keeps the old cursor when nothing new arrived', async () => {
    const { router } = setup([new FakeConnector({ id: 'a' })]);
    const cursor = { lastSeenId: 'x', lastSeenAt: '2026-06-01T00:00:00Z' };
    const result = await router.run(job, { cursorFor: () => cursor, onItem: () => {} });
    expect(result).toMatchObject({ ok: true, items: 0 });
    expect(result.nextCursor).toEqual(cursor);
  });

  it('stops at maxItems', async () => {
    const items = Array.from({ length: 30 }, (_, i) => fakeItem(String(i)));
    const { run, received } = setup([new FakeConnector({ id: 'a', script: [{ items }] })]);
    expect((await run({ ...job, maxItems: 7 })).items).toBe(7);
    expect(received).toHaveLength(7);
  });

  it('retries a transient failure with growing backoff, then succeeds on the same connector', async () => {
    const a = new FakeConnector({ id: 'a', script: [{ fail: 'transient' }, { fail: 'transient' }, { items: [fakeItem('1')] }] });
    const b = new FakeConnector({ id: 'b' });
    const { run, clock } = setup([a, b]);
    const result = await run();
    expect(result).toMatchObject({ ok: true, connectorId: 'a' });
    expect(result.attempts.map((x) => x.ok)).toEqual([false, false, true]);
    expect(b.calls).toHaveLength(0);
    // Backoff 1 s then 2 s (jitter pinned to its maximum); the third sleep is the rate limiter's spacing.
    expect(clock.sleeps.filter((ms) => ms >= 1_000).slice(0, 2)).toEqual([1_000, 2_000]);
  });

  it('after 3 failed attempts falls back to the next connector', async () => {
    const a = new FakeConnector({ id: 'a', script: [{ fail: 'transient' }] });
    const b = new FakeConnector({ id: 'b', script: [{ items: [fakeItem('1')] }] });
    const { run, received } = setup([a, b]);
    const result = await run();
    expect(result).toMatchObject({ ok: true, connectorId: 'b', items: 1 });
    expect(a.calls).toHaveLength(3);
    expect(result.attempts.map((x) => `${x.connectorId}:${x.ok}`)).toEqual(['a:false', 'a:false', 'a:false', 'b:true']);
    expect(received[0]?.via).toBe('b');
  });

  it('does not retry an error that will not fix itself; falls back at once', async () => {
    for (const fail of ['auth', 'bad_request', 'forbidden', 'quota_exhausted', 'not_found'] as const) {
      const a = new FakeConnector({ id: 'a', script: [{ fail }] });
      const b = new FakeConnector({ id: 'b' });
      const { run } = setup([a, b]);
      expect((await run()).connectorId).toBe('b');
      expect(a.calls).toHaveLength(1);
    }
  });

  it('reports failure with every attempt when all connectors fail', async () => {
    const { run } = setup([
      new FakeConnector({ id: 'a', script: [{ fail: 'auth' }] }),
      new FakeConnector({ id: 'b', script: [{ fail: 'transient' }] }),
    ]);
    const result = await run();
    expect(result.ok).toBe(false);
    expect(result.connectorId).toBeUndefined();
    expect(result.attempts).toHaveLength(4);
    expect(result.attempts[0]).toMatchObject({ connectorId: 'a', errorKind: 'auth' });
  });

  it('cost spent on a failed connector is still counted', async () => {
    const a = new FakeConnector({ id: 'a', script: [{ fail: 'auth', cost: { cents: 3, quota: [] } }] });
    const b = new FakeConnector({ id: 'b', script: [{ items: [], cost: { cents: 5, quota: [] } }] });
    const { router, run } = setup([a, b]);
    expect((await run()).cost.cents).toBe(8);
    expect(router.budgets.usage(tenantScope(TENANT)).dailyCents).toBe(8);
    expect(router.budgets.usage(connectorScope('a', TENANT)).dailyCents).toBe(3);
  });

  it('a failure midway hands over the items already fetched, then falls back', async () => {
    const a = new FakeConnector({ id: 'a', script: [{ fail: 'auth', afterItems: [fakeItem('1')] }] });
    const b = new FakeConnector({ id: 'b', script: [{ items: [fakeItem('1'), fakeItem('2')] }] });
    const { run, received } = setup([a, b]);
    const result = await run();
    expect(result).toMatchObject({ ok: true, connectorId: 'b', items: 2 });
    // Item 1 arrived twice: this is why onItem must be idempotent.
    expect(received.map((r) => `${r.via}:${r.item.externalId}`)).toEqual(['a:1', 'b:1', 'b:2']);
  });
});

describe('protection: circuit breaker', () => {
  it('5 failures open the circuit; the connector is skipped for 30 minutes, then gets one test call', async () => {
    const a = new FakeConnector({ id: 'a', script: [{ fail: 'auth' }] });
    const { router, run, clock } = setup([a]);
    for (let i = 0; i < 5; i++) {
      await run();
      clock.advance(MIN);
    }
    expect(a.calls).toHaveLength(5);
    expect(router.breakers.for('a').state()).toBe('open');

    expect((await router.plan(job)).excluded).toEqual([{ connectorId: 'a', reason: 'circuit_open' }]);
    await run();
    expect(a.calls).toHaveLength(5);

    clock.advance(30 * MIN);
    expect(router.breakers.for('a').state()).toBe('half_open');
    await run();
    // Exactly one test call went out; it failed, so the circuit is open again.
    expect(a.calls).toHaveLength(6);
    expect(router.breakers.for('a').state()).toBe('open');
    await run();
    expect(a.calls).toHaveLength(6);
  });

  it('a successful test call closes the circuit', async () => {
    const a = new FakeConnector({ id: 'a', script: [...Array(5).fill({ fail: 'auth' }), { items: [fakeItem('1')] }] });
    const { router, run, clock } = setup([a]);
    for (let i = 0; i < 5; i++) await run();
    expect((await run()).ok).toBe(false);
    clock.advance(30 * MIN);
    expect(await run()).toMatchObject({ ok: true, connectorId: 'a' });
    expect(router.breakers.for('a').state()).toBe('closed');
  });

  it('stops retrying the moment the circuit opens', async () => {
    const a = new FakeConnector({ id: 'a', script: [{ fail: 'transient' }] });
    const { run } = setup([a]);
    await run(); // 3 failures
    await run(); // 2 more open it; the third attempt must not go out
    expect(a.calls).toHaveLength(5);
  });
});

describe('protection: adaptive rate limit', () => {
  it('halves the rate on 429 and on 403, not on other errors', async () => {
    for (const [fail, expected] of [['rate_limited', 30], ['forbidden', 30], ['transient', 60], ['auth', 60]] as const) {
      const a = new FakeConnector({ id: 'a', script: [{ fail }, { items: [] }] });
      const { router } = setup([a], { retry: { maxAttempts: 1 } });
      await router.run(job, { onItem: () => {} });
      expect(router.limiters.for('a').perMinute, fail).toBe(expected);
    }
  });

  it('repeated 429s keep halving; successes grow it back slowly', async () => {
    const a = new FakeConnector({ id: 'a', script: [{ fail: 'rate_limited' }, { fail: 'rate_limited' }, { items: [] }] });
    const { router, run } = setup([a]);
    expect((await run()).ok).toBe(true);
    // 60 -> 30 -> 15, then one success: 15 * 1.05.
    expect(router.limiters.for('a').perMinute).toBeCloseTo(15.75);
    await run();
    expect(router.limiters.for('a').perMinute).toBeLessThan(17);
  });
});

describe('protection: budgets', () => {
  const paid = () => new FakeConnector({ id: 'paid', tier: 2, estimate: { cents: 10, quota: [] }, script: [{ items: [], cost: { cents: 10, quota: [] } }] });
  const official = () => new FakeConnector({ id: 'official', tier: 1, script: [{ items: [] }] });

  it('reports "warn" at 80% of the tenant budget and still runs paid connectors', async () => {
    const { router } = setup([paid()]);
    router.budgets.setCaps(tenantScope(TENANT), { dailyCents: 100 });
    router.budgets.spend(tenantScope(TENANT), 80);
    const plan = await router.plan(job);
    expect(plan.tenantBudget).toBe('warn');
    expect(plan.candidates.map((c) => c.connector.id)).toEqual(['paid']);
  });

  it('at 100% of the tenant budget only tier 1 runs', async () => {
    const p = paid();
    const o = official();
    const { router, run } = setup([p, o]);
    router.budgets.setCaps(tenantScope(TENANT), { monthlyCents: 100 });
    router.budgets.spend(tenantScope(TENANT), 100);
    const plan = await router.plan(job);
    expect(plan.tenantBudget).toBe('exhausted');
    expect(plan.candidates.map((c) => c.connector.id)).toEqual(['official']);
    expect(plan.excluded).toEqual([{ connectorId: 'paid', reason: 'over_budget' }]);
    expect((await run()).connectorId).toBe('official');
    expect(p.calls).toHaveLength(0);
  });

  it('with the budget gone and no tier 1 connector, nothing runs and nothing is spent', async () => {
    const p = paid();
    const { router, run } = setup([p]);
    router.budgets.setCaps(tenantScope(TENANT), { dailyCents: 100 });
    router.budgets.spend(tenantScope(TENANT), 100);
    const result = await run();
    expect(result).toMatchObject({ ok: false, attempts: [], cost: { cents: 0 } });
    expect(p.calls).toHaveLength(0);
  });

  it("a connector's own cap cuts off that connector only", async () => {
    const p = paid();
    const other = new FakeConnector({ id: 'paid.other', tier: 2, estimate: { cents: 10, quota: [] } });
    const { router } = setup([p, other]);
    router.budgets.setCaps(connectorScope('paid', TENANT), { dailyCents: 30 });
    router.budgets.spend(connectorScope('paid', TENANT), 30);
    expect(await order(router)).toEqual(['paid.other']);
  });

  it('does not start a job whose estimate would pass the cap', async () => {
    const { router } = setup([paid()]);
    router.budgets.setCaps(connectorScope('paid', TENANT), { dailyCents: 30 });
    router.budgets.spend(connectorScope('paid', TENANT), 25);
    expect((await router.plan(job)).excluded).toEqual([{ connectorId: 'paid', reason: 'over_budget' }]);
  });

  it('spend accumulates run after run until the cut-off, and budgets are per tenant', async () => {
    const p = paid();
    const { router, run } = setup([p]);
    router.budgets.setCaps(tenantScope(TENANT), { dailyCents: 30 });
    expect((await run()).ok).toBe(true);
    expect((await run()).ok).toBe(true);
    expect((await run()).ok).toBe(true);
    expect((await run()).ok).toBe(false);
    expect(p.calls).toHaveLength(3);
    const otherTenant = { ...job, tenantId: '22222222-2222-4222-8222-222222222222' };
    expect((await run(otherTenant)).ok).toBe(true);
  });
});

describe('protection: quota', () => {
  const limits = [{ bucket: 'units', perDay: 10, resetTimeZone: 'America/Los_Angeles' }];
  const make = () =>
    new FakeConnector({
      id: 'official',
      tier: 1,
      quotaLimits: limits,
      estimate: { cents: 0, quota: [{ bucket: 'units', units: 4 }] },
      script: [{ items: [], cost: { cents: 0, quota: [{ bucket: 'units', units: 4 }] } }],
    });

  it('skips a connector that cannot afford the whole job, so a run never fails halfway', async () => {
    const o = make();
    const fallback = new FakeConnector({ id: 'paid', tier: 2 });
    const { router, run } = setup([o, fallback]);
    expect((await run()).connectorId).toBe('official');
    expect((await run()).connectorId).toBe('official');
    expect(router.quotas.remaining('official', 'units')).toBe(2);
    const result = await run();
    expect(result.connectorId).toBe('paid');
    expect(result.plan.excluded).toEqual([{ connectorId: 'official', reason: 'out_of_quota' }]);
    expect(o.calls).toHaveLength(2);
  });

  it('when the provider says the quota is gone, the connector is skipped until the reset', async () => {
    const o = new FakeConnector({ id: 'official', tier: 1, quotaLimits: limits, estimate: { cents: 0, quota: [{ bucket: 'units', units: 1 }] }, script: [{ fail: 'quota_exhausted' }, { items: [] }] });
    const { router, run, clock } = setup([o]);
    expect((await run()).ok).toBe(false);
    expect((await router.plan(job)).excluded).toEqual([{ connectorId: 'official', reason: 'out_of_quota' }]);
    clock.advance(24 * 60 * MIN);
    expect((await run()).ok).toBe(true);
  });
});
