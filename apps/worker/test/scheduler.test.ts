import { eq, tenants, watchTargets, places, createDb, type DbHandle } from '@hub/db';
import { TestFixtures, dbTestsEnabled, type TestTenant } from '@hub/db/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { InMemoryJobQueue, PRIORITY } from '../src/queue.js';
import { capabilityFor, runNow, runSchedulerTick, tenantIds } from '../src/scheduler.js';

const JULY = new Date('2026-07-15T12:00:00Z');
const JANUARY = new Date('2026-01-15T12:00:00Z');
const MIN = 60_000;

describe('capabilityFor', () => {
  it('maps targets to what a connector is asked to do', () => {
    expect(capabilityFor('hashtag', 'tiktok')).toBe('search_hashtag');
    expect(capabilityFor('keyword', 'youtube')).toBe('search_keyword');
    expect(capabilityFor('account', 'tiktok')).toBe('account_feed');
    expect(capabilityFor('site', 'web')).toBe('site_articles');
    expect(capabilityFor('keyword', 'google_places')).toBe('search_keyword');
  });
  it('a Google place is never collected on a schedule (only its id may be stored)', () => {
    expect(capabilityFor('place', 'google_places')).toBeNull();
  });
});

describe.skipIf(!dbTestsEnabled())('scheduler', () => {
  let fx: TestFixtures;
  let app: DbHandle;
  let a: TestTenant;
  let b: TestTenant;

  beforeAll(async () => {
    fx = new TestFixtures();
    app = createDb(process.env.DATABASE_URL!, { max: 4 });
    a = await fx.tenant('sched-a');
    b = await fx.tenant('sched-b');
  });
  afterAll(async () => {
    await app?.close();
    await fx?.cleanup();
  });
  beforeEach(async () => {
    for (const t of [a, b]) {
      await fx.admin.db.delete(watchTargets).where(eq(watchTargets.tenantId, t.id));
      await fx.admin.db.update(tenants).set({ settings: {} }).where(eq(tenants.id, t.id));
    }
  });

  type NewTarget = Partial<typeof watchTargets.$inferInsert>;
  async function target(tenant: TestTenant, over: NewTarget = {}) {
    const [row] = await fx.admin.db
      .insert(watchTargets)
      .values({ tenantId: tenant.id, kind: 'hashtag', source: 'tiktok', value: `tag-${Math.random()}`, ...over })
      .returning();
    return row!;
  }
  const reload = async (id: string) => (await fx.admin.db.select().from(watchTargets).where(eq(watchTargets.id, id)))[0]!;
  /** Only this test's tenants: other suites' tenants may exist in the same database. */
  const ours = (queue: InMemoryJobQueue) => queue.collect.filter((j) => [a.id, b.id].includes(j.payload.tenantId));
  const tick = (queue: InMemoryJobQueue, now: Date, random = 0) => runSchedulerTick({ db: app.db, queue, now: () => now, random: () => random });

  it('sees every tenant through the app role, ids only', async () => {
    const ids = await tenantIds(app.db);
    expect(ids).toContain(a.id);
    expect(ids).toContain(b.id);
  });

  it('queues a job for each due target and sets its next run', async () => {
    const t = await target(a);
    const queue = new InMemoryJobQueue();
    await tick(queue, JULY);
    expect(ours(queue)).toEqual([{ payload: { tenantId: a.id, targetId: t.id, reason: 'schedule' }, jobId: `collect-${t.id}-${JULY.getTime()}`, priority: PRIORITY.scheduled }]);
    // Trending in high season: every 3 hours.
    expect((await reload(t.id)).nextRunAt).toEqual(new Date(JULY.getTime() + 180 * MIN));
  });

  it('does not queue again until the target is due', async () => {
    const t = await target(a);
    const queue = new InMemoryJobQueue();
    await tick(queue, JULY);
    await tick(queue, new Date(JULY.getTime() + 60 * MIN));
    await tick(queue, new Date(JULY.getTime() + 179 * MIN));
    expect(ours(queue)).toHaveLength(1);
    await tick(queue, new Date(JULY.getTime() + 180 * MIN));
    expect(ours(queue)).toHaveLength(2);
    expect(ours(queue)[1]!.payload.targetId).toBe(t.id);
  });

  it('after downtime a target runs once, not once per missed slot', async () => {
    const t = await target(a, { nextRunAt: new Date(JULY.getTime() - 3 * 24 * 60 * MIN) });
    const queue = new InMemoryJobQueue();
    await tick(queue, JULY);
    await tick(queue, new Date(JULY.getTime() + MIN));
    expect(ours(queue)).toHaveLength(1);
    expect((await reload(t.id)).nextRunAt!.getTime()).toBeGreaterThan(JULY.getTime());
  });

  it('tightens in high season and relaxes outside it', async () => {
    const summer = await target(a);
    await tick(new InMemoryJobQueue(), JULY);
    expect((await reload(summer.id)).nextRunAt).toEqual(new Date(JULY.getTime() + 3 * 60 * MIN));
    const winter = await target(a);
    await tick(new InMemoryJobQueue(), JANUARY);
    expect((await reload(winter.id)).nextRunAt).toEqual(new Date(JANUARY.getTime() + 6 * 60 * MIN));
  });

  it('uses the right default per data type', async () => {
    const account = await target(a, { kind: 'account', value: '@visit' });
    const site = await target(a, { kind: 'site', source: 'web', value: 'https://blog.example.al/' });
    await tick(new InMemoryJobQueue(), JANUARY);
    expect((await reload(account.id)).nextRunAt).toEqual(new Date(JANUARY.getTime() + 24 * 60 * MIN));
    expect((await reload(site.id)).nextRunAt).toEqual(new Date(JANUARY.getTime() + 24 * 60 * MIN));
  });

  it('adds up to 10% jitter so jobs do not all land together', async () => {
    const t = await target(a);
    await tick(new InMemoryJobQueue(), JULY, 1);
    expect((await reload(t.id)).nextRunAt).toEqual(new Date(JULY.getTime() + 198 * MIN));
    const many = await Promise.all(Array.from({ length: 20 }, () => target(a)));
    await runSchedulerTick({ db: app.db, queue: new InMemoryJobQueue(), now: () => JULY, random: Math.random });
    const offsets = await Promise.all(many.map(async (m) => (await reload(m.id)).nextRunAt!.getTime() - JULY.getTime()));
    expect(offsets.every((o) => o >= 180 * MIN && o <= 198 * MIN)).toBe(true);
    expect(new Set(offsets).size).toBeGreaterThan(10);
  });

  it('applies city weights by season, from the target or from its place', async () => {
    await fx.admin.db
      .update(tenants)
      .set({ settings: { cityWeights: { Sarandë: { highSeason: 2 }, Ksamil: { highSeason: 3 } } } })
      .where(eq(tenants.id, a.id));
    const [place] = await fx.admin.db.insert(places).values({ tenantId: a.id, slug: `ksamil-${Math.random()}`, names: { sq: 'Ksamil' }, type: 'village', city: 'Ksamil' }).returning();
    const sarande = await target(a, { city: 'Sarande' });
    const viaPlace = await target(a, { placeId: place!.id });
    const tirana = await target(a, { city: 'Tirana' });
    await tick(new InMemoryJobQueue(), JULY);
    expect((await reload(sarande.id)).nextRunAt).toEqual(new Date(JULY.getTime() + 90 * MIN));
    expect((await reload(viaPlace.id)).nextRunAt).toEqual(new Date(JULY.getTime() + 60 * MIN));
    expect((await reload(tirana.id)).nextRunAt).toEqual(new Date(JULY.getTime() + 180 * MIN));
    // Outside the season the weights do not apply.
    const winter = await target(a, { city: 'Sarandë' });
    await tick(new InMemoryJobQueue(), JANUARY);
    expect((await reload(winter.id)).nextRunAt).toEqual(new Date(JANUARY.getTime() + 360 * MIN));
  });

  it("honours the operator's frequency per data type and a target's own schedule", async () => {
    await fx.admin.db.update(tenants).set({ settings: { intervals: { trending: { highSeasonMinutes: 60 } } } }).where(eq(tenants.id, a.id));
    const byType = await target(a);
    const own = await target(a, { schedule: '30m' });
    await tick(new InMemoryJobQueue(), JULY);
    expect((await reload(byType.id)).nextRunAt).toEqual(new Date(JULY.getTime() + 60 * MIN));
    expect((await reload(own.id)).nextRunAt).toEqual(new Date(JULY.getTime() + 30 * MIN));
  });

  it('skips paused targets and Google place targets', async () => {
    await target(a, { active: false });
    const googlePlace = await target(a, { kind: 'place', source: 'google_places', value: '' });
    const queue = new InMemoryJobQueue();
    const result = await tick(queue, JULY);
    expect(ours(queue)).toEqual([]);
    expect(result.skipped).toBeGreaterThanOrEqual(1);
    // Rescheduled weekly so it is not looked at every minute.
    expect((await reload(googlePlace.id)).nextRunAt).toEqual(new Date(JULY.getTime() + 7 * 24 * 60 * MIN));
  });

  it('works through every tenant, each in its own scope', async () => {
    const ta = await target(a);
    const tb = await target(b);
    const queue = new InMemoryJobQueue();
    await tick(queue, JULY);
    expect(ours(queue).map((j) => [j.payload.tenantId, j.payload.targetId]).sort()).toEqual([[a.id, ta.id], [b.id, tb.id]].sort());
  });

  it('two schedulers running at once queue each target once', async () => {
    await Promise.all(Array.from({ length: 10 }, () => target(a)));
    const queue = new InMemoryJobQueue();
    await Promise.all([tick(queue, JULY), tick(queue, JULY), tick(queue, JULY)]);
    expect(ours(queue)).toHaveLength(10);
    expect(new Set(ours(queue).map((j) => j.jobId)).size).toBe(10);
  });

  describe('run now', () => {
    it('queues the same job with high priority and leaves the schedule alone', async () => {
      const next = new Date(JULY.getTime() + 60 * MIN);
      const t = await target(a, { nextRunAt: next });
      const queue = new InMemoryJobQueue();
      expect(await runNow({ db: app.db, queue, now: () => JULY }, a.id, t.id)).toBe(true);
      expect(queue.collect).toEqual([{ payload: { tenantId: a.id, targetId: t.id, reason: 'run_now' }, jobId: `collect-${t.id}-now-${JULY.getTime() / 1000}`, priority: PRIORITY.runNow }]);
      expect(PRIORITY.runNow).toBeLessThan(PRIORITY.scheduled);
      expect((await reload(t.id)).nextRunAt).toEqual(next);
    });

    it('a double click queues one job; a paused target can still be run by hand', async () => {
      const t = await target(a, { active: false });
      const queue = new InMemoryJobQueue();
      const deps = { db: app.db, queue, now: () => JULY };
      expect(await runNow(deps, a.id, t.id)).toBe(true);
      expect(await runNow(deps, a.id, t.id)).toBe(false);
      expect(queue.collect).toHaveLength(1);
    });

    it("refuses another tenant's target and targets with nothing to collect", async () => {
      const other = await target(b);
      const googlePlace = await target(a, { kind: 'place', source: 'google_places', value: '' });
      const queue = new InMemoryJobQueue();
      const deps = { db: app.db, queue, now: () => JULY };
      expect(await runNow(deps, a.id, other.id)).toBe(false);
      expect(await runNow(deps, a.id, googlePlace.id)).toBe(false);
      expect(queue.collect).toEqual([]);
    });
  });
});
