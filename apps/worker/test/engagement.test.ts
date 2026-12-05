import { ConnectorError, type Connector, type EngagementCounts } from '@hub/connectors';
import { FakeConnector, fakeClock } from '@hub/connectors/testing';
import { contentItems, createDb, engagementSnapshots, eq, tenants, type DbHandle } from '@hub/db';
import { TestFixtures, dbTestsEnabled, type TestTenant } from '@hub/db/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runEngagementTick, type EngagementDeps } from '../src/engagement.js';
import { createSharedState } from '../src/router-state.js';

const DAY = 24 * 60 * 60_000;

describe.skipIf(!dbTestsEnabled())('engagement refresh', () => {
  let fx: TestFixtures;
  let app: DbHandle;
  let tenant: TestTenant;
  const clock = fakeClock(); // 15 July 2026: high season, so daily.
  const created: string[] = [];

  beforeAll(async () => {
    fx = new TestFixtures();
    app = createDb(process.env.DATABASE_URL!, { max: 4 });
  });
  afterAll(async () => {
    await app?.close();
    await fx?.cleanup();
  });
  beforeEach(async () => {
    // Earlier tenants' items would otherwise be picked up by the next test's tick.
    for (const id of created.splice(0)) await fx.admin.db.delete(contentItems).where(eq(contentItems.tenantId, id));
    tenant = await fx.tenant('engagement');
    created.push(tenant.id);
  });

  type NewItem = Partial<typeof contentItems.$inferInsert>;
  async function item(externalId: string, over: NewItem = {}) {
    const [row] = await fx.admin.db
      .insert(contentItems)
      .values({
        tenantId: tenant.id,
        type: 'video',
        source: 'youtube',
        externalId,
        url: `https://www.youtube.com/watch?v=${externalId}`,
        publishedAt: new Date(clock.now() - 5 * DAY),
        status: 'published',
        refreshedAt: new Date(clock.now() - 10 * DAY),
        ...over,
      })
      .returning();
    return row!;
  }
  const reload = async (id: string) => (await fx.admin.db.select().from(contentItems).where(eq(contentItems.id, id)))[0]!;
  const snapshots = (id: string) => fx.admin.db.select().from(engagementSnapshots).where(eq(engagementSnapshots.contentItemId, id));

  /** A YouTube-like connector whose refresh answers from a table and records what it was asked. */
  function refresher(answers: Record<string, Omit<EngagementCounts, 'externalId'>>, options: { fail?: boolean; source?: 'youtube' | 'tiktok' } = {}) {
    const asked: string[][] = [];
    const base = new FakeConnector({ id: `${options.source ?? 'youtube'}.fake`, source: options.source ?? 'youtube', tier: 1 });
    const connector: Connector = Object.assign(base, {
      refreshEngagement: async (ids: readonly string[]) => {
        asked.push([...ids]);
        if (options.fail) throw new ConnectorError('transient', 'down', { status: 500 });
        return ids.filter((id) => answers[id]).map((id) => ({ externalId: id, ...answers[id] }));
      },
    });
    return { connector, asked };
  }
  const deps = (connectors: Connector[], over: Partial<EngagementDeps> = {}): EngagementDeps => ({ db: app.db, connectors, shared: createSharedState(clock.now, clock.sleep), now: clock.now, onlyTenants: [tenant.id], ...over });

  it('takes a snapshot of the counts and restarts the retention clock', async () => {
    const a = await item('a');
    const { connector, asked } = refresher({ a: { views: 1500, likes: 80, comments: 4 } });
    const result = await runEngagementTick(deps([connector]));

    expect(result).toEqual({ refreshed: 1, missing: 0, deferred: 0 });
    expect(asked).toEqual([['a']]);
    const snaps = await snapshots(a.id);
    expect(snaps).toHaveLength(1);
    expect(snaps[0]).toMatchObject({ tenantId: tenant.id, at: new Date(clock.now()), views: 1500, likes: 80, comments: 4, shares: null });
    const after = await reload(a.id);
    expect(after.engagementRefreshedAt).toEqual(new Date(clock.now()));
    expect(after.refreshedAt).toEqual(new Date(clock.now()));
  });

  it('keeps history: each refresh adds a snapshot, none is overwritten', async () => {
    const a = await item('a');
    await runEngagementTick(deps([refresher({ a: { views: 100 } }).connector]));
    const later = fakeClock(clock.now() + DAY);
    await runEngagementTick(deps([refresher({ a: { views: 250 } }).connector], { now: later.now, shared: createSharedState(later.now, later.sleep) }));
    expect((await snapshots(a.id)).map((s) => s.views).sort()).toEqual([100, 250]);
  });

  it('only refreshes items under 30 days old that are due', async () => {
    const fresh = await item('fresh', { engagementRefreshedAt: new Date(clock.now() - 2 * 60 * 60_000) });
    const due = await item('due', { engagementRefreshedAt: new Date(clock.now() - DAY) });
    const old = await item('old', { publishedAt: new Date(clock.now() - 31 * DAY) });
    const undated = await item('undated', { publishedAt: null });
    const { connector, asked } = refresher({ fresh: { views: 1 }, due: { views: 2 }, old: { views: 3 }, undated: { views: 4 } });
    await runEngagementTick(deps([connector]));

    expect(asked).toEqual([['due']]);
    for (const untouched of [fresh, old, undated]) expect(await snapshots(untouched.id)).toEqual([]);
    expect(await snapshots(due.id)).toHaveLength(1);
  });

  it('every 3 days outside the high season', async () => {
    const winter = fakeClock(Date.UTC(2026, 0, 15, 12));
    await item('two-days', { publishedAt: new Date(winter.now() - 5 * DAY), engagementRefreshedAt: new Date(winter.now() - 2 * DAY) });
    await item('three-days', { publishedAt: new Date(winter.now() - 5 * DAY), engagementRefreshedAt: new Date(winter.now() - 3 * DAY) });
    const { connector, asked } = refresher({});
    await runEngagementTick(deps([connector], { now: winter.now, shared: createSharedState(winter.now, winter.sleep) }));
    expect(asked).toEqual([['three-days']]);
  });

  it("honours the operator's own engagement interval", async () => {
    await fx.admin.db.update(tenants).set({ settings: { intervals: { engagement: { highSeasonMinutes: 60 } } } }).where(eq(tenants.id, tenant.id));
    await item('recent', { engagementRefreshedAt: new Date(clock.now() - 2 * 60 * 60_000) });
    const { connector, asked } = refresher({ recent: { views: 1 } });
    await runEngagementTick(deps([connector]));
    expect(asked).toEqual([['recent']]);
  });

  it('leaves rejected, unpublished and taken-down items alone', async () => {
    await item('rejected', { status: 'rejected' });
    await item('unpublished', { status: 'unpublished' });
    await item('taken', { status: 'taken_down' });
    const review = await item('review', { status: 'in_review' });
    const { connector, asked } = refresher({ review: { views: 9 } });
    await runEngagementTick(deps([connector]));
    expect(asked).toEqual([['review']]);
    expect(await snapshots(review.id)).toHaveLength(1);
  });

  it('an item the provider no longer returns is marked checked, without restarting its retention clock', async () => {
    const gone = await item('gone');
    const { connector } = refresher({});
    const result = await runEngagementTick(deps([connector]));

    expect(result).toEqual({ refreshed: 0, missing: 1, deferred: 0 });
    expect(await snapshots(gone.id)).toEqual([]);
    const after = await reload(gone.id);
    expect(after.engagementRefreshedAt).toEqual(new Date(clock.now()));
    expect(after.refreshedAt).toEqual(gone.refreshedAt);
  });

  it('when the provider fails the items stay due and the failure counts against its circuit', async () => {
    const a = await item('a');
    const { connector } = refresher({}, { fail: true });
    const d = deps([connector]);
    expect(await runEngagementTick(d)).toEqual({ refreshed: 0, missing: 0, deferred: 1 });
    expect((await reload(a.id)).engagementRefreshedAt).toBeNull();

    for (let i = 0; i < 5; i++) await runEngagementTick(d);
    expect(d.shared.breakers.for(connector.id).state()).toBe('open');
    // With the circuit open the provider is not called at all.
    const quiet = refresher({ a: { views: 1 } });
    Object.assign(connector, { refreshEngagement: quiet.connector.refreshEngagement });
    expect(await runEngagementTick(d)).toEqual({ refreshed: 0, missing: 0, deferred: 1 });
    expect(quiet.asked).toEqual([]);
  });

  it('defers items whose source has no connector that can refresh', async () => {
    const tiktok = await item('tt1', { source: 'tiktok', type: 'video', url: 'https://www.tiktok.com/@a/video/1' });
    const cannot = new FakeConnector({ id: 'tiktok.fake', source: 'tiktok', tier: 2 });
    const { connector } = refresher({});
    expect(await runEngagementTick(deps([connector, cannot]))).toEqual({ refreshed: 0, missing: 0, deferred: 1 });
    expect((await reload(tiktok.id)).engagementRefreshedAt).toBeNull();
  });

  it('charges the refresh to the shared daily quota and stops when it is spent', async () => {
    await item('a');
    const base = new FakeConnector({ id: 'youtube.fake', source: 'youtube', tier: 1, quotaLimits: [{ bucket: 'units', perDay: 1, resetTimeZone: 'America/Los_Angeles' }] });
    let calls = 0;
    const connector: Connector = Object.assign(base, {
      refreshEngagement: async (ids: readonly string[], ctx?: { onUsage?: (c: { cents: number; quota: { bucket: string; units: number }[] }) => void }) => {
        calls++;
        ctx?.onUsage?.({ cents: 0, quota: [{ bucket: 'units', units: 1 }] });
        return ids.map((id) => ({ externalId: id, views: 1 }));
      },
    });
    const d = deps([connector]);
    expect(await runEngagementTick(d)).toMatchObject({ refreshed: 1 });
    expect(d.shared.quotas.remaining('youtube.fake', 'units')).toBe(0);

    await item('b');
    expect(await runEngagementTick(d)).toEqual({ refreshed: 0, missing: 0, deferred: 1 });
    expect(calls).toBe(1);
  });

  it('respects the batch limit, oldest refresh first', async () => {
    await item('never');
    await item('older', { engagementRefreshedAt: new Date(clock.now() - 3 * DAY) });
    await item('newer', { engagementRefreshedAt: new Date(clock.now() - 2 * DAY) });
    const { connector, asked } = refresher({ never: { views: 1 }, older: { views: 1 }, newer: { views: 1 } });
    await runEngagementTick(deps([connector], { batchLimit: 2 }));
    expect(asked).toEqual([['never', 'older']]);
  });
});
