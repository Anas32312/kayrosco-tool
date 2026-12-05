/**
 * Zero spend: with PAID_SERVICES_ENABLED=false (the default) no code path that would
 * cost money runs. Each test also proves that no HTTP request left the process.
 */
import { createSpendPolicy } from '@hub/core';
import { describe, expect, it } from 'vitest';
import {
  ConnectorError,
  GooglePlacesApiConnector,
  GooglePlacesLive,
  QuotaTracker,
  SmartRouter,
  TikTokApifyConnector,
  YouTubeApiConnector,
  type CollectionJob,
  type RawItem,
} from '../src/index.js';
import { FakeConnector, PAID_ON, fakeClock, fakeHttp, fakeItem } from '../src/testing/index.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const tiktokJob: CollectionJob = { tenantId: TENANT, source: 'tiktok', capability: 'search_hashtag', query: 'ksamil', maxItems: 10 };
const anything = () => fakeHttp([() => ({ body: { data: { id: 'run1', status: 'SUCCEEDED', defaultDatasetId: 'd' }, places: [], items: [] } })]);
const refusal = () => {
  const logged: string[] = [];
  return { logged, spend: createSpendPolicy({ paidServicesEnabled: false, log: (m) => logged.push(m) }) };
};
async function drain(iterable: AsyncIterable<RawItem>) {
  const out: RawItem[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

describe('paid connectors refuse to make any call', () => {
  it('tiktok.apify: fetch and health are refused, with a clear log line and no request', async () => {
    for (const withPolicy of [false, true]) {
      const { http, requests } = anything();
      const { spend, logged } = refusal();
      // Without a policy the connector falls back to its default, which also refuses.
      const connector = withPolicy ? new TikTokApifyConnector({ token: 'apify-token', http, spend }) : new TikTokApifyConnector({ token: 'apify-token', http });
      expect(connector.billing).toBe('paid');
      const error = await drain(connector.fetch(tiktokJob, undefined)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ConnectorError);
      expect((error as ConnectorError).kind).toBe('paid_disabled');
      expect((error as ConnectorError).message).toContain('PAID_SERVICES_ENABLED is false');
      expect((await connector.health()).ok).toBe(false);
      expect(requests).toEqual([]);
      if (withPolicy) {
        expect(logged.length).toBeGreaterThanOrEqual(2);
        expect(logged[0]).toMatch(/^PAID_SERVICES_ENABLED is false: refused tiktok\.apify POST actors/);
      }
    }
  });

  it('google_places.api: search, details, live reviews and health are refused, even the free ids-only search', async () => {
    const { http, requests } = anything();
    const { spend, logged } = refusal();
    const connector = new GooglePlacesApiConnector({ apiKey: 'google-key', http, spend });
    expect(connector.billing).toBe('paid');
    const job: CollectionJob = { tenantId: TENANT, source: 'google_places', capability: 'search_keyword', query: 'Ksamil', maxItems: 5 };
    await expect(drain(connector.fetch(job, undefined))).rejects.toMatchObject({ kind: 'paid_disabled' });
    await expect(new GooglePlacesLive({ connector }).getPlace('ChIJ-test', { withReviews: true })).rejects.toMatchObject({ kind: 'paid_disabled' });
    expect((await connector.health()).ok).toBe(false);
    expect(requests).toEqual([]);
    expect(logged.every((m) => m.startsWith('PAID_SERVICES_ENABLED is false: refused google_places.api'))).toBe(true);
    expect(logged.length).toBeGreaterThanOrEqual(3);
  });

  it('the same connectors do call out when paid services are switched on', async () => {
    const { http, requests } = anything();
    await new TikTokApifyConnector({ token: 'apify-token', http, spend: PAID_ON }).health();
    expect(requests).toHaveLength(1);
  });
});

describe('the router never selects anything that costs money', () => {
  const paid = () => new FakeConnector({ id: 'paid.provider', tier: 2, billing: 'paid', script: [{ items: [fakeItem('p1')], cost: { cents: 5, quota: [] } }] });
  const free = () => new FakeConnector({ id: 'free.official', tier: 1, script: [{ items: [fakeItem('f1')] }] });

  it('by default a paid connector is excluded and never called', async () => {
    const clock = fakeClock();
    const connector = paid();
    const { spend, logged } = refusal();
    const router = new SmartRouter({ connectors: [connector], now: clock.now, sleep: clock.sleep, spend });
    const result = await router.run(tiktokJob, { onItem: () => undefined });
    expect(result).toMatchObject({ ok: false, items: 0, cost: { cents: 0 } });
    expect(result.plan.excluded).toEqual([{ connectorId: 'paid.provider', reason: 'paid_disabled' }]);
    expect(connector.calls).toHaveLength(0);
    expect(logged).toEqual(['PAID_SERVICES_ENABLED is false: refused connector paid.provider for a tiktok search_hashtag job. Nothing was called and nothing was spent.']);
  });

  it('a router built with no policy at all also refuses (safe default)', async () => {
    const connector = paid();
    const result = await new SmartRouter({ connectors: [connector] }).run(tiktokJob, { onItem: () => undefined });
    expect(result.plan.excluded).toEqual([{ connectorId: 'paid.provider', reason: 'paid_disabled' }]);
    expect(connector.calls).toHaveLength(0);
  });

  it('a connector that calls itself free but estimates a cost is excluded too', async () => {
    const sneaky = new FakeConnector({ id: 'sneaky', tier: 2, billing: 'free', estimate: { cents: 1, quota: [] }, script: [{ items: [fakeItem('s1')] }] });
    const result = await new SmartRouter({ connectors: [sneaky], spend: refusal().spend }).run(tiktokJob, { onItem: () => undefined });
    expect(result.plan.excluded).toEqual([{ connectorId: 'sneaky', reason: 'paid_disabled' }]);
    expect(sneaky.calls).toHaveLength(0);
  });

  it('free connectors still run, and the paid one is skipped even when it would rank first', async () => {
    const p = paid();
    const f = free();
    const got: string[] = [];
    const result = await new SmartRouter({ connectors: [p, f], spend: refusal().spend }).run(tiktokJob, { onItem: (item) => void got.push(item.externalId) });
    expect(result).toMatchObject({ ok: true, connectorId: 'free.official', cost: { cents: 0 } });
    expect(got).toEqual(['f1']);
    expect(p.calls).toHaveLength(0);
  });

  it('a real paid connector that slips into a router is refused twice over: by the plan and by itself', async () => {
    const { http, requests } = anything();
    const { spend } = refusal();
    const tiktok = new TikTokApifyConnector({ token: 'apify-token', http, spend });
    const result = await new SmartRouter({ connectors: [tiktok], spend }).run(tiktokJob, { onItem: () => undefined });
    expect(result.ok).toBe(false);
    expect(requests).toEqual([]);
  });

  it('with paid services on, the paid connector runs', async () => {
    const connector = paid();
    const result = await new SmartRouter({ connectors: [connector], spend: PAID_ON }).run(tiktokJob, { onItem: () => undefined });
    expect(result).toMatchObject({ ok: true, connectorId: 'paid.provider' });
  });
});

describe('YouTube stays inside the free daily quota', () => {
  const ytJob: CollectionJob = { tenantId: TENANT, source: 'youtube', capability: 'search_keyword', query: 'Ksamil', maxItems: 50 };

  it('is a free connector, and its limits cannot be raised above the free allocation', () => {
    const c = new YouTubeApiConnector({ apiKey: 'k', searchCallsPerDay: 5_000, unitsPerDay: 1_000_000 });
    expect(c.billing).toBe('free');
    expect(c.estimateCost(ytJob).cents).toBe(0);
    expect(c.quotaLimits).toEqual([
      { bucket: 'search', perDay: 100, resetTimeZone: 'America/Los_Angeles' },
      { bucket: 'units', perDay: 10_000, resetTimeZone: 'America/Los_Angeles' },
    ]);
    expect(new YouTubeApiConnector({ apiKey: 'k', searchCallsPerDay: 10, unitsPerDay: 500 }).quotaLimits.map((l) => l.perDay)).toEqual([10, 500]);
  });

  /** The gate the worker uses: check and count in one step against the shared counter. */
  function gated(limits: { searchCallsPerDay: number; unitsPerDay: number }, now: () => number) {
    const quotas = new QuotaTracker(now);
    const { http, requests } = fakeHttp([() => ({ body: { items: [] } })]);
    const connector = new YouTubeApiConnector({
      apiKey: 'k',
      http,
      ...limits,
      quotaGate: {
        tryReserve: (cost) => {
          if (!quotas.canAfford('youtube.api', [cost])) return false;
          quotas.consume('youtube.api', [cost]);
          return true;
        },
      },
    });
    quotas.setLimits(connector.id, connector.quotaLimits);
    return { connector, requests, quotas };
  }

  it('makes exactly as many calls as the day allows, then refuses without calling', async () => {
    const clock = fakeClock();
    const { connector, requests, quotas } = gated({ searchCallsPerDay: 3, unitsPerDay: 10_000 }, clock.now);
    const outcomes: string[] = [];
    for (let i = 0; i < 10; i++) {
      outcomes.push(await drain(connector.fetch(ytJob, undefined)).then(() => 'ok', (e: ConnectorError) => e.kind));
    }
    expect(outcomes).toEqual(['ok', 'ok', 'ok', ...Array<string>(7).fill('quota_exhausted')]);
    expect(requests.filter((r) => r.url.pathname.endsWith('/search'))).toHaveLength(3);
    expect(quotas.remaining('youtube.api', 'search')).toBe(0);
  });

  it('many jobs at once cannot pass the limit together', async () => {
    const clock = fakeClock();
    const { connector, requests } = gated({ searchCallsPerDay: 100, unitsPerDay: 10_000 }, clock.now);
    await Promise.allSettled(Array.from({ length: 250 }, () => drain(connector.fetch(ytJob, undefined))));
    expect(requests.filter((r) => r.url.pathname.endsWith('/search'))).toHaveLength(100);
  });

  it('health checks and engagement refreshes count too', async () => {
    const clock = fakeClock();
    const { connector, requests } = gated({ searchCallsPerDay: 100, unitsPerDay: 2 }, clock.now);
    expect((await connector.health()).ok).toBe(true);
    await connector.refreshEngagement(['a']);
    expect((await connector.health()).ok).toBe(false);
    await expect(connector.refreshEngagement(['b'])).rejects.toMatchObject({ kind: 'quota_exhausted' });
    expect(requests).toHaveLength(2);
  });

  it('the allowance comes back at midnight Pacific Time', async () => {
    const clock = fakeClock();
    const { connector, requests } = gated({ searchCallsPerDay: 1, unitsPerDay: 10_000 }, clock.now);
    await drain(connector.fetch(ytJob, undefined));
    await expect(drain(connector.fetch(ytJob, undefined))).rejects.toMatchObject({ kind: 'quota_exhausted' });
    clock.advance(24 * 60 * 60_000);
    await drain(connector.fetch(ytJob, undefined));
    expect(requests.filter((r) => r.url.pathname.endsWith('/search'))).toHaveLength(2);
  });
});
