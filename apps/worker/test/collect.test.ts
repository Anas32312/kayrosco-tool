import type { Connector } from '@hub/connectors';
import { FakeConnector, PAID_ON, fakeClock, fakeItem } from '@hub/connectors/testing';
import { collectionRuns, connectors as connectorRows, createDb, cursors, eq, places, tenants, watchTargets, type DbHandle } from '@hub/db';
import { TestFixtures, dbTestsEnabled, type TestTenant } from '@hub/db/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { processCollectJob, type CollectDeps } from '../src/collect.js';
import { Metrics } from '../src/metrics.js';
import { InMemoryRawStore, rawKey } from '../src/pipeline/raw-store.js';
import { InMemoryJobQueue } from '../src/queue.js';
import { InMemoryStateStorage, createSharedState, loadState } from '../src/router-state.js';

describe.skipIf(!dbTestsEnabled())('collection job', () => {
  let fx: TestFixtures;
  let app: DbHandle;
  let tenant: TestTenant;
  let other: TestTenant;

  beforeAll(async () => {
    fx = new TestFixtures();
    app = createDb(process.env.DATABASE_URL!, { max: 4 });
    other = await fx.tenant('collect-other');
  });
  afterAll(async () => {
    await app?.close();
    await fx?.cleanup();
  });
  // A fresh tenant per test: runs, cursors and spend start empty.
  beforeEach(async () => {
    tenant = await fx.tenant('collect');
  });

  async function target(over: Partial<typeof watchTargets.$inferInsert> = {}, tenantId = tenant.id) {
    const [row] = await fx.admin.db.insert(watchTargets).values({ tenantId, kind: 'hashtag', source: 'tiktok', value: 'ksamil', ...over }).returning();
    return row!;
  }
  function setup(registry: Connector[], over: Partial<CollectDeps> = {}) {
    const clock = fakeClock();
    const queue = new InMemoryJobQueue();
    const raw = new InMemoryRawStore();
    const deps: CollectDeps = {
      db: app.db,
      queue,
      raw,
      connectors: registry,
      shared: createSharedState(clock.now, clock.sleep),
      now: clock.now,
      sleep: clock.sleep,
      random: () => 0,
      maxItems: 50,
      enableNewConnectors: true,
      spend: PAID_ON,
      ...over,
    };
    return { clock, queue, raw, deps };
  }
  const run = (deps: CollectDeps, targetId: string, reason: 'schedule' | 'run_now' = 'schedule', tenantId = tenant.id) => processCollectJob(deps, { tenantId, targetId, reason });
  const runs = () => fx.admin.db.select().from(collectionRuns).where(eq(collectionRuns.tenantId, tenant.id));
  const rows = async () => new Map((await fx.admin.db.select().from(connectorRows).where(eq(connectorRows.tenantId, tenant.id))).map((r) => [r.key, r]));

  const twoItems = [fakeItem('v2', '2026-07-15T10:00:00.000Z'), fakeItem('v1', '2026-07-14T10:00:00.000Z')];

  it('runs a connector, queues every item for the pipeline and records the run', async () => {
    const t = await target();
    const fake = new FakeConnector({ id: 'fake.tiktok', script: [{ items: twoItems, cost: { cents: 3.4, quota: [] } }] });
    const { deps, queue, raw, clock } = setup([fake]);

    const outcome = await run(deps, t.id);
    expect(outcome).toMatchObject({ status: 'succeeded', connectorId: 'fake.tiktok', items: 2, costCents: 3.4, attempts: 1, tenantBudget: 'ok' });

    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.job).toMatchObject({ tenantId: tenant.id, targetId: t.id, source: 'tiktok', capability: 'search_hashtag', query: 'ksamil', maxItems: 50 });
    expect(fake.calls[0]!.cursor).toBeUndefined();

    expect([...queue.ingest.values()].map((i) => i.externalId).sort()).toEqual(['v1', 'v2']);
    expect([...queue.ingest.values()][0]).toMatchObject({ tenantId: tenant.id, targetId: t.id, connectorId: 'fake.tiktok', source: 'tiktok', retention: 'metadata_and_link', rawKey: rawKey({ tenantId: tenant.id, source: 'tiktok', externalId: 'v2' }), publishedAt: '2026-07-15T10:00:00.000Z' });
    // The payload itself is in object storage, not in the queue.
    expect(await raw.get(rawKey({ tenantId: tenant.id, source: 'tiktok', externalId: 'v2' }))).toEqual({ id: 'v2' });
    expect(raw.objects.size).toBe(2);

    const recorded = await runs();
    expect(recorded).toHaveLength(1);
    const connector = (await rows()).get('fake.tiktok')!;
    expect(recorded[0]).toMatchObject({ targetId: t.id, connectorId: connector.id, status: 'succeeded', itemsFound: 2, itemsNew: 2, error: null });
    expect(Number(recorded[0]!.costCents)).toBe(3.4);
    expect(connector).toMatchObject({ source: 'tiktok', tier: 2, enabled: true, circuitState: 'closed' });
    expect(connector.score).toBeGreaterThan(0);

    const [after] = await fx.admin.db.select().from(watchTargets).where(eq(watchTargets.id, t.id));
    expect(after!.lastRunAt).toEqual(new Date(clock.now()));
  });

  it('saves a cursor per (target, connector) and hands it back on the next run', async () => {
    const t = await target();
    const fake = new FakeConnector({ id: 'fake.tiktok', script: [{ items: twoItems }, { items: [] }] });
    const { deps } = setup([fake]);

    await run(deps, t.id);
    const saved = await fx.admin.db.select().from(cursors).where(eq(cursors.targetId, t.id));
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ tenantId: tenant.id, lastSeenId: 'v2', lastSeenAt: new Date('2026-07-15T10:00:00.000Z') });

    await run(deps, t.id);
    expect(fake.calls[1]!.cursor).toEqual({ lastSeenId: 'v2', lastSeenAt: '2026-07-15T10:00:00.000Z' });
    // Nothing new: the cursor stays where it was, and there is still one row.
    const again = await fx.admin.db.select().from(cursors).where(eq(cursors.targetId, t.id));
    expect(again).toHaveLength(1);
    expect(again[0]).toMatchObject({ lastSeenId: 'v2' });
    expect(await runs()).toHaveLength(2);
  });

  it('the same job twice queues each item once', async () => {
    const t = await target();
    // A connector that ignores the cursor and returns the same items again.
    const fake = new FakeConnector({ id: 'fake.tiktok', script: [{ items: twoItems }] });
    const { deps, queue } = setup([fake]);
    await run(deps, t.id);
    await run(deps, t.id);
    expect(fake.calls).toHaveLength(2);
    expect(queue.ingest.size).toBe(2);
  });

  it('falls back to the next connector and records both attempts', async () => {
    const t = await target();
    const broken = new FakeConnector({ id: 'a.broken', tier: 1, script: [{ fail: 'auth' }] });
    const backup = new FakeConnector({ id: 'b.backup', tier: 2, script: [{ items: twoItems }] });
    const { deps, queue } = setup([broken, backup]);

    const outcome = await run(deps, t.id);
    expect(outcome).toMatchObject({ status: 'succeeded', connectorId: 'b.backup', items: 2 });
    expect(queue.ingest.size).toBe(2);

    const byKey = await rows();
    const recorded = await runs();
    const of = (key: string) => recorded.filter((r) => r.connectorId === byKey.get(key)!.id);
    expect(of('a.broken').length).toBeGreaterThanOrEqual(1);
    expect(of('a.broken').every((r) => r.status === 'failed' && r.error)).toBe(true);
    expect(of('b.backup')).toHaveLength(1);
    expect(of('b.backup')[0]).toMatchObject({ status: 'succeeded', itemsFound: 2 });
    // The cursor belongs to the connector that delivered.
    const saved = await fx.admin.db.select().from(cursors).where(eq(cursors.targetId, t.id));
    expect(saved.map((c) => c.connectorId)).toEqual([byKey.get('b.backup')!.id]);
  });

  it('when every connector fails, the job fails and the target is not marked as run', async () => {
    const t = await target();
    const { deps, queue } = setup([new FakeConnector({ id: 'a.broken', script: [{ fail: 'auth' }] })]);
    const outcome = await run(deps, t.id);
    expect(outcome).toMatchObject({ status: 'failed', items: 0 });
    expect(queue.ingest.size).toBe(0);
    const [after] = await fx.admin.db.select().from(watchTargets).where(eq(watchTargets.id, t.id));
    expect(after!.lastRunAt).toBeNull();
    expect(await fx.admin.db.select().from(cursors).where(eq(cursors.targetId, t.id))).toEqual([]);
  });

  it('a connector is off for a tenant until it is switched on', async () => {
    const t = await target();
    const fake = new FakeConnector({ id: 'fake.tiktok', script: [{ items: twoItems }] });
    const { deps } = setup([fake], { enableNewConnectors: false });

    const outcome = await run(deps, t.id);
    expect(outcome).toMatchObject({ status: 'failed', excluded: [{ connectorId: 'fake.tiktok', reason: 'disabled' }] });
    expect(fake.calls).toHaveLength(0);
    // The row exists, so the Sources screen can show it and switch it on.
    expect((await rows()).get('fake.tiktok')).toMatchObject({ enabled: false });

    await fx.admin.db.update(connectorRows).set({ enabled: true }).where(eq(connectorRows.tenantId, tenant.id));
    expect(await run(deps, t.id)).toMatchObject({ status: 'succeeded', items: 2 });
  });

  it('never routes a job to a connector for another source', async () => {
    const t = await target({ kind: 'keyword', source: 'youtube', value: 'Ksamil beach' });
    const tiktok = new FakeConnector({ id: 'fake.tiktok', capabilities: ['search_keyword'], script: [{ items: twoItems }] });
    const { deps } = setup([tiktok]);
    expect(await run(deps, t.id)).toMatchObject({ status: 'failed' });
    expect(tiktok.calls).toHaveLength(0);
  });

  describe('budgets', () => {
    const paid = () => new FakeConnector({ id: 'paid.provider', tier: 2, estimate: { cents: 10, quota: [] }, script: [{ items: [fakeItem('p1')], cost: { cents: 85, quota: [] } }] });
    const free = () => new FakeConnector({ id: 'free.official', tier: 1, script: [{ items: [fakeItem('f1')] }] });

    it('warns at 80% of the tenant budget, and at 100% only tier 1 keeps running', async () => {
      await fx.admin.db.update(tenants).set({ settings: { budget: { dailyCents: 100 } } }).where(eq(tenants.id, tenant.id));
      const t = await target();

      // Spend is read back from the recorded runs: every job starts with a fresh tracker.
      const first = await run(setup([paid()]).deps, t.id);
      expect(first).toMatchObject({ status: 'succeeded', connectorId: 'paid.provider', tenantBudget: 'warn' });

      const second = await run(setup([paid()]).deps, t.id);
      expect(second).toMatchObject({ status: 'succeeded', tenantBudget: 'exhausted' });

      const paidAgain = paid();
      const third = await run(setup([paidAgain, free()]).deps, t.id);
      expect(third).toMatchObject({ status: 'succeeded', connectorId: 'free.official', tenantBudget: 'exhausted' });
      expect(third.status !== 'skipped' && third.excluded).toEqual([{ connectorId: 'paid.provider', reason: 'over_budget' }]);
      expect(paidAgain.calls).toHaveLength(0);
    });

    it("a connector's own daily budget stops that connector only", async () => {
      const t = await target();
      await run(setup([paid()]).deps, t.id);
      await fx.admin.db.update(connectorRows).set({ dailyBudgetCents: 80 }).where(eq(connectorRows.tenantId, tenant.id));

      const blocked = paid();
      const outcome = await run(setup([blocked, free()]).deps, t.id);
      expect(outcome).toMatchObject({ status: 'succeeded', connectorId: 'free.official', tenantBudget: 'ok' });
      expect(blocked.calls).toHaveLength(0);
    });

    it("one tenant's spend does not count against another", async () => {
      await fx.admin.db.update(tenants).set({ settings: { budget: { dailyCents: 100 } } }).where(eq(tenants.id, other.id));
      const mine = await target();
      await run(setup([paid()]).deps, mine.id);
      await run(setup([paid()]).deps, mine.id);

      const theirs = await target({}, other.id);
      const outcome = await run(setup([paid()]).deps, theirs.id, 'schedule', other.id);
      expect(outcome).toMatchObject({ status: 'succeeded', connectorId: 'paid.provider', tenantBudget: 'warn' });
    });
  });

  describe('connector health', () => {
    it('opens the circuit after repeated failures, shows it on the connector row, and survives a restart', async () => {
      const t = await target();
      const flaky = new FakeConnector({ id: 'flaky.provider', script: [{ fail: 'transient' }] });
      const storage = new InMemoryStateStorage();
      const { deps } = setup([flaky], { storage });

      let excluded: { connectorId: string; reason: string }[] = [];
      for (let i = 0; i < 6 && excluded.length === 0; i++) {
        const outcome = await run(deps, t.id);
        expect(outcome.status).toBe('failed');
        if (outcome.status !== 'skipped') excluded = outcome.excluded;
      }
      expect(excluded).toEqual([{ connectorId: 'flaky.provider', reason: 'circuit_open' }]);
      expect(flaky.calls.length).toBeGreaterThanOrEqual(5);

      const row = (await rows()).get('flaky.provider')!;
      expect(row.circuitState).toBe('open');
      expect(row.circuitOpenedAt).toBeInstanceOf(Date);

      // A new process, same clock: the open circuit is restored from storage.
      const restarted = setup([flaky], { now: deps.now });
      restarted.deps.shared = createSharedState(deps.now);
      expect(await loadState(restarted.deps.shared, storage)).toBe(true);
      const calls = flaky.calls.length;
      const outcome = await run(restarted.deps, t.id);
      expect(outcome.status !== 'skipped' && outcome.excluded).toEqual([{ connectorId: 'flaky.provider', reason: 'circuit_open' }]);
      expect(flaky.calls).toHaveLength(calls);
    });

    it('a spent quota is remembered across a restart', async () => {
      const t = await target();
      const limits = [{ bucket: 'searches', perDay: 1, resetTimeZone: 'America/Los_Angeles' }];
      const metered = () =>
        new FakeConnector({ id: 'metered.api', tier: 1, quotaLimits: limits, estimate: { cents: 0, quota: [{ bucket: 'searches', units: 1 }] }, script: [{ items: [fakeItem('q1')], cost: { cents: 0, quota: [{ bucket: 'searches', units: 1 }] } }] });
      const storage = new InMemoryStateStorage();
      const first = setup([metered()], { storage });
      expect(await run(first.deps, t.id)).toMatchObject({ status: 'succeeded' });

      const second = setup([metered()], { storage });
      await loadState(second.deps.shared, storage);
      const outcome = await run(second.deps, t.id);
      expect(outcome.status !== 'skipped' && outcome.excluded).toEqual([{ connectorId: 'metered.api', reason: 'out_of_quota' }]);
    });
  });

  describe('targets', () => {
    it('skips a target that was deleted, or that belongs to another tenant', async () => {
      const fake = new FakeConnector({ id: 'fake.tiktok', script: [{ items: twoItems }] });
      const { deps } = setup([fake]);
      expect(await run(deps, '00000000-0000-4000-8000-000000000000')).toEqual({ status: 'skipped', reason: 'target_gone' });
      const theirs = await target({ value: 'not-mine' }, other.id);
      expect(await run(deps, theirs.id)).toEqual({ status: 'skipped', reason: 'target_gone' });
      expect(fake.calls).toHaveLength(0);
    });

    it('skips a paused target on schedule, but "Run now" still collects it', async () => {
      const t = await target({ active: false });
      const fake = new FakeConnector({ id: 'fake.tiktok', script: [{ items: twoItems }] });
      const { deps } = setup([fake]);
      expect(await run(deps, t.id, 'schedule')).toEqual({ status: 'skipped', reason: 'target_inactive' });
      expect(await run(deps, t.id, 'run_now')).toMatchObject({ status: 'succeeded', items: 2 });
    });

    it('does not collect Google place content, even when asked by hand', async () => {
      const [place] = await fx.admin.db.insert(places).values({ tenantId: tenant.id, slug: 'ksamil', names: { sq: 'Ksamil' }, type: 'village', googlePlaceId: 'ChIJ-test' }).returning();
      const t = await target({ kind: 'place', source: 'google_places', value: '', placeId: place!.id });
      const google = new FakeConnector({ id: 'google_places.api', source: 'google_places', tier: 1, capabilities: ['place_details'] });
      const { deps } = setup([google]);
      expect(await run(deps, t.id, 'run_now')).toEqual({ status: 'skipped', reason: 'nothing_to_collect' });
      expect(google.calls).toHaveLength(0);
    });
  });

  it('counts runs, items, errors and cost per connector for Prometheus', async () => {
    const t = await target();
    const metrics = new Metrics();
    const broken = new FakeConnector({ id: 'a.broken', tier: 1, script: [{ fail: 'auth' }] });
    const backup = new FakeConnector({ id: 'b.backup', tier: 2, script: [{ items: twoItems, cost: { cents: 3, quota: [] } }] });
    await run(setup([broken, backup], { metrics }).deps, t.id);

    const text = await metrics.registry.metrics();
    expect(text).toContain('hub_connector_runs_total{connector="b.backup",status="success"} 1');
    expect(text).toMatch(/hub_connector_runs_total\{connector="a\.broken",status="failure"\} \d/);
    expect(text).toMatch(/hub_connector_errors_total\{connector="a\.broken",kind="auth"\} \d/);
    expect(text).toContain('hub_connector_items_total{connector="b.backup"} 2');
    expect(text).toContain('hub_connector_cost_cents_total{connector="b.backup"} 3');
    expect(text).toContain('hub_collect_jobs_total{status="succeeded"} 1');
    expect(text).toContain(`hub_tenant_budget_level{tenant="${tenant.id}"} 0`);
  });

  it('serves the metrics over HTTP', async () => {
    const metrics = new Metrics();
    metrics.enqueued(3);
    const server = await metrics.serve(0);
    try {
      const { port } = server.address() as { port: number };
      const ok = await fetch(`http://127.0.0.1:${port}/metrics`);
      expect(ok.status).toBe(200);
      expect(await ok.text()).toContain('hub_scheduler_enqueued_total 3');
      expect((await fetch(`http://127.0.0.1:${port}/other`)).status).toBe(404);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
