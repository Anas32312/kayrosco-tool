/**
 * Zero spend at the worker level: with PAID_SERVICES_ENABLED=false (the default) paid
 * connectors are not built, not scheduled into a run, and not called.
 */
import { FakeConnector, fakeClock, fakeItem } from '@hub/connectors/testing';
import { createSpendPolicy } from '@hub/core';
import { collectionRuns, createDb, eq, watchTargets, type DbHandle } from '@hub/db';
import { TestFixtures, dbTestsEnabled, type TestTenant } from '@hub/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { processCollectJob } from '../src/collect.js';
import { loadConfig } from '../src/config.js';
import { InMemoryRawStore } from '../src/pipeline/raw-store.js';
import { InMemoryJobQueue } from '../src/queue.js';
import { buildRegistry } from '../src/registry.js';
import { createSharedState } from '../src/router-state.js';

const base = { DATABASE_URL: 'postgres://x', REDIS_URL: 'redis://x', S3_ACCESS_KEY: 'k', S3_SECRET_KEY: 's' };
const everyCredential = { ...base, YOUTUBE_API_KEY: 'yt', GOOGLE_PLACES_API_KEY: 'gp', APIFY_TOKEN: 'ap', CRAWLER_USER_AGENT: 'TestBot/1.0 (+https://example.al/bot; bot@example.al)' };
const ids = (env: Record<string, string>, paidServicesEnabled: boolean) => {
  const config = loadConfig(env);
  expect(config.PAID_SERVICES_ENABLED).toBe(env.PAID_SERVICES_ENABLED === 'true');
  return buildRegistry(config, { spend: createSpendPolicy({ paidServicesEnabled, log: () => undefined }) });
};

describe('configuration', () => {
  it('paid services and both paid connectors are off by default', () => {
    const config = loadConfig(base);
    expect(config).toMatchObject({ PAID_SERVICES_ENABLED: false, APIFY_ENABLED: false, GOOGLE_PLACES_ENABLED: false });
  });

  it('YouTube ceilings cannot be configured above the free allocation', () => {
    expect(loadConfig(base)).toMatchObject({ YOUTUBE_DAILY_SEARCH_CALLS: 100, YOUTUBE_DAILY_UNITS: 10_000 });
    expect(() => loadConfig({ ...base, YOUTUBE_DAILY_UNITS: '10001' })).toThrow(/YOUTUBE_DAILY_UNITS/);
    expect(() => loadConfig({ ...base, YOUTUBE_DAILY_SEARCH_CALLS: '101' })).toThrow(/YOUTUBE_DAILY_SEARCH_CALLS/);
  });
});

describe('registry', () => {
  it('with every credential present, only the free connectors are built', () => {
    const registry = ids(everyCredential, false);
    expect(registry.connectors.map((c) => c.id)).toEqual(['youtube.api', 'web.http']);
    expect(registry.connectors.every((c) => c.billing === 'free')).toBe(true);
    expect(registry.missing).toContainEqual({ id: 'tiktok.apify', reason: 'paid service: PAID_SERVICES_ENABLED is false' });
    expect(registry.missing).toContainEqual({ id: 'google_places.api', reason: 'paid service: PAID_SERVICES_ENABLED is false' });
  });

  it('the connector flags alone do not switch a paid connector on', () => {
    const registry = ids({ ...everyCredential, APIFY_ENABLED: 'true', GOOGLE_PLACES_ENABLED: 'true' }, false);
    expect(registry.connectors.map((c) => c.id)).toEqual(['youtube.api', 'web.http']);
  });

  it('the global flag alone does not either: each paid connector needs its own flag', () => {
    const registry = ids({ ...everyCredential, PAID_SERVICES_ENABLED: 'true' }, true);
    expect(registry.connectors.map((c) => c.id)).toEqual(['youtube.api', 'web.http']);
    expect(registry.missing).toContainEqual({ id: 'tiktok.apify', reason: 'paid service: APIFY_ENABLED is false' });
  });

  it('both flags and the credential together build it', () => {
    const registry = ids({ ...everyCredential, PAID_SERVICES_ENABLED: 'true', APIFY_ENABLED: 'true' }, true);
    expect(registry.connectors.map((c) => c.id)).toEqual(['youtube.api', 'tiktok.apify', 'web.http']);
  });

  it('a registry built with no policy refuses paid connectors (safe default)', () => {
    const registry = buildRegistry(loadConfig({ ...everyCredential, PAID_SERVICES_ENABLED: 'true', APIFY_ENABLED: 'true', GOOGLE_PLACES_ENABLED: 'true' }));
    expect(registry.connectors.map((c) => c.id)).toEqual(['youtube.api', 'web.http']);
  });
});

describe.skipIf(!dbTestsEnabled())('collection job with paid services off', () => {
  let fx: TestFixtures;
  let app: DbHandle;
  let tenant: TestTenant;

  beforeAll(async () => {
    fx = new TestFixtures();
    app = createDb(process.env.DATABASE_URL!, { max: 2 });
    tenant = await fx.tenant('zero-spend');
  });
  afterAll(async () => {
    await app?.close();
    await fx?.cleanup();
  });

  it('never calls a paid connector, spends nothing, logs why, and still uses the free one', async () => {
    const [target] = await fx.admin.db.insert(watchTargets).values({ tenantId: tenant.id, kind: 'hashtag', source: 'tiktok', value: 'ksamil' }).returning();
    const paid = new FakeConnector({ id: 'paid.provider', tier: 2, billing: 'paid', estimate: { cents: 9, quota: [] }, script: [{ items: [fakeItem('p1')], cost: { cents: 9, quota: [] } }] });
    const free = new FakeConnector({ id: 'free.official', tier: 1, script: [{ items: [fakeItem('f1')] }] });
    const clock = fakeClock();
    const logged: string[] = [];
    const deps = (connectors: FakeConnector[], withPolicy: boolean) => ({
      db: app.db,
      queue: new InMemoryJobQueue(),
      raw: new InMemoryRawStore(),
      connectors,
      shared: createSharedState(clock.now, clock.sleep),
      now: clock.now,
      sleep: clock.sleep,
      maxItems: 10,
      enableNewConnectors: true,
      ...(withPolicy && { spend: createSpendPolicy({ paidServicesEnabled: false, log: (m: string) => logged.push(m) }) }),
    });
    const payload = { tenantId: tenant.id, targetId: target!.id, reason: 'run_now' as const };

    // Only the paid connector available: the job fails rather than spend. No policy passed at all.
    const alone = await processCollectJob(deps([paid], false), payload);
    expect(alone).toMatchObject({ status: 'failed', items: 0, costCents: 0, excluded: [{ connectorId: 'paid.provider', reason: 'paid_disabled' }] });

    const both = await processCollectJob(deps([paid, free], true), payload);
    expect(both).toMatchObject({ status: 'succeeded', connectorId: 'free.official', costCents: 0 });

    expect(paid.calls).toHaveLength(0);
    expect(logged).toEqual(['PAID_SERVICES_ENABLED is false: refused connector paid.provider for a tiktok search_hashtag job. Nothing was called and nothing was spent.']);
    const runs = await fx.admin.db.select().from(collectionRuns).where(eq(collectionRuns.tenantId, tenant.id));
    expect(runs.reduce((sum, r) => sum + Number(r.costCents), 0)).toBe(0);
  });
});
