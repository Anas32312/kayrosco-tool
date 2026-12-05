import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ConnectorError, NO_COST, TikTokApifyConnector, addMoney, type CollectionJob, type Cursor, type Money, type RawItem } from '../src/index.js';
import { PAID_ON, fakeHttp, type FakeRoute } from '../src/testing/index.js';

const dataset = JSON.parse(readFileSync(new URL('./fixtures/tiktok/dataset.json', import.meta.url), 'utf8')) as unknown[];
const TOKEN = 'apify-token-DO-NOT-LEAK';
const job: CollectionJob = { tenantId: 't', source: 'tiktok', capability: 'search_hashtag', query: '#ksamil', maxItems: 20 };

const run = (status: string, extra: object = {}) => ({ data: { id: 'RUNid0000000001', status, defaultDatasetId: 'DATASETid000001', ...extra } });

/** Run starts RUNNING, is SUCCEEDED on the first poll, then the dataset is read. */
function happy(statuses: string[] = ['SUCCEEDED']): FakeRoute[] {
  const polls = [...statuses];
  return [
    (req) => (req.method === 'POST' && req.url.pathname.endsWith('/runs') ? { status: 201, body: run('RUNNING') } : undefined),
    (req) => (req.method === 'POST' && req.url.pathname.endsWith('/abort') ? { body: run('ABORTED') } : undefined),
    (req) => (req.url.pathname.includes('/actor-runs/') ? { body: run(polls.length > 1 ? polls.shift()! : polls[0]!, { usageTotalUsd: 0.034 }) } : undefined),
    (req) => (req.url.pathname.includes('/datasets/') ? { body: dataset } : undefined),
    (req) => (req.url.pathname.endsWith('/actors/clockworks~tiktok-scraper') ? { body: { data: { id: 'x' } } } : undefined),
  ];
}

async function collect(c: TikTokApifyConnector, j: CollectionJob = job, cursor?: Cursor) {
  const items: RawItem[] = [];
  let cost: Money = NO_COST;
  for await (const item of c.fetch(j, cursor, { onUsage: (m) => (cost = addMoney(cost, m)) })) items.push(item);
  return { items, cost };
}

describe('tiktok.apify contract', () => {
  it('declares itself a paid provider (tier 2) that stores metadata and link only', () => {
    const c = new TikTokApifyConnector({ spend: PAID_ON, token: TOKEN });
    expect(c).toMatchObject({ id: 'tiktok.apify', source: 'tiktok', tier: 2 });
    expect(c.retention.store).toBe('metadata_and_link');
    expect(() => new TikTokApifyConnector({ spend: PAID_ON, token: '' })).toThrow();
  });

  it('starts the actor with a Bearer token, a result cap and a hard charge cap', async () => {
    const { http, requests } = fakeHttp(happy());
    await collect(new TikTokApifyConnector({ spend: PAID_ON, token: TOKEN, http }));
    const start = requests[0]!;
    expect(start.method).toBe('POST');
    expect(start.url.origin + start.url.pathname).toBe('https://api.apify.com/v2/actors/clockworks~tiktok-scraper/runs');
    expect(Object.fromEntries(start.url.searchParams)).toEqual({ maxItems: '20', maxTotalChargeUsd: '0.10', waitForFinish: '60' });
    expect(start.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(requests.every((r) => !r.url.toString().includes(TOKEN))).toBe(true);
  });

  it('never asks the actor to download media', async () => {
    const { http, requests } = fakeHttp(happy());
    await collect(new TikTokApifyConnector({ spend: PAID_ON, token: TOKEN, http }));
    expect(requests[0]!.body).toEqual({
      hashtags: ['ksamil'],
      resultsPerPage: 20,
      shouldDownloadVideos: false,
      shouldDownloadCovers: false,
      shouldDownloadSlideshowImages: false,
      shouldDownloadAvatars: false,
      shouldDownloadMusicCovers: false,
    });
  });

  it('builds the right input for keyword and account targets', async () => {
    const a = fakeHttp(happy());
    await collect(new TikTokApifyConnector({ spend: PAID_ON, token: TOKEN, http: a.http }), { ...job, capability: 'search_keyword', query: 'Ksamil beach' });
    expect(a.requests[0]!.body).toMatchObject({ searchQueries: ['Ksamil beach'] });
    const b = fakeHttp(happy());
    await collect(new TikTokApifyConnector({ spend: PAID_ON, token: TOKEN, http: b.http }), { ...job, capability: 'account_feed', query: '@visitalbania' });
    expect(b.requests[0]!.body).toMatchObject({ profiles: ['visitalbania'], excludePinnedPosts: true });
  });

  it('polls until the run finishes, then reads the dataset', async () => {
    const { http, requests } = fakeHttp(happy(['RUNNING', 'RUNNING', 'SUCCEEDED']));
    const { items } = await collect(new TikTokApifyConnector({ spend: PAID_ON, token: TOKEN, http }));
    const paths = requests.map((r) => r.url.pathname.replace('/v2/', ''));
    expect(paths).toEqual([
      'actors/clockworks~tiktok-scraper/runs',
      'actor-runs/RUNid0000000001',
      'actor-runs/RUNid0000000001',
      'actor-runs/RUNid0000000001',
      'datasets/DATASETid000001/items',
    ]);
    expect(requests[1]!.url.searchParams.get('waitForFinish')).toBe('60');
    expect(Object.fromEntries(requests[4]!.url.searchParams)).toEqual({ clean: 'true', offset: '0', limit: '200' });
    expect(items.length).toBeGreaterThan(0);
  });

  it('yields public videos only: skips error rows, private accounts and rows without an id', async () => {
    const { http } = fakeHttp(happy());
    const { items } = await collect(new TikTokApifyConnector({ spend: PAID_ON, token: TOKEN, http }));
    expect(items.map((i) => i.externalId)).toEqual(['7400000000000000003', '7400000000000000002', '7400000000000000001']);
    expect(items[0]!.publishedAt).toBe('2026-07-03T10:00:00.000Z');
    // Raw first: the payload is the provider's row, untouched.
    expect(items[0]!.payload).toEqual(dataset[0]);
  });

  it('incremental: yields only items newer than the cursor', async () => {
    const { http } = fakeHttp(happy());
    const cursor = { lastSeenId: '7400000000000000002', lastSeenAt: '2026-07-02T10:00:00.000Z' };
    const { items } = await collect(new TikTokApifyConnector({ spend: PAID_ON, token: TOKEN, http }), job, cursor);
    expect(items.map((i) => i.externalId)).toEqual(['7400000000000000003']);
  });

  it('reports what Apify says the run cost, once', async () => {
    const { http } = fakeHttp(happy());
    const { cost } = await collect(new TikTokApifyConnector({ spend: PAID_ON, token: TOKEN, http }));
    expect(cost.cents).toBeCloseTo(3.4);
  });

  it('falls back to the listed price per result when the run reports no cost', async () => {
    const routes = happy();
    routes[2] = (req) => (req.url.pathname.includes('/actor-runs/') ? { body: run('SUCCEEDED') } : undefined);
    const { http } = fakeHttp(routes);
    const { cost } = await collect(new TikTokApifyConnector({ spend: PAID_ON, token: TOKEN, http, usdPerThousandResults: 2 }));
    // 6 rows came back, billed whether or not we keep them: 6 * $2 / 1000 = 1.2 cents.
    expect(cost.cents).toBeCloseTo(1.2);
  });

  it('estimates from the configured price and scales the charge cap with the job', async () => {
    const { http, requests } = fakeHttp(happy());
    const c = new TikTokApifyConnector({ spend: PAID_ON, token: TOKEN, http });
    expect(c.estimateCost({ ...job, maxItems: 1000 }).cents).toBeCloseTo(170);
    await collect(c, { ...job, maxItems: 1000 });
    expect(requests[0]!.url.searchParams.get('maxTotalChargeUsd')).toBe('2.55');
  });

  it('a failed, timed-out or aborted run is an error, and its cost is still counted', async () => {
    for (const status of ['FAILED', 'TIMED-OUT', 'ABORTED']) {
      const { http } = fakeHttp(happy([status]));
      let cost: Money = NO_COST;
      const go = async () => {
        for await (const _ of new TikTokApifyConnector({ spend: PAID_ON, token: TOKEN, http }).fetch(job, undefined, { onUsage: (m) => (cost = addMoney(cost, m)) })) void _;
      };
      await expect(go()).rejects.toMatchObject({ kind: 'transient' });
      expect(cost.cents).toBeCloseTo(3.4);
    }
  });

  it('aborts a run that does not finish in time', async () => {
    let now = 0;
    const routes = happy(['RUNNING']);
    const { http, requests } = fakeHttp([
      (req) => {
        if (req.url.pathname.includes('/actor-runs/') && req.method === 'GET') now += 60_000;
        return undefined;
      },
      ...routes,
    ]);
    const c = new TikTokApifyConnector({ spend: PAID_ON, token: TOKEN, http, maxWaitMs: 3 * 60_000, now: () => now });
    await expect(collect(c)).rejects.toMatchObject({ kind: 'transient' });
    const last = requests.at(-1)!;
    expect(last.method).toBe('POST');
    expect(last.url.pathname).toBe('/v2/actor-runs/RUNid0000000001/abort');
  });

  it.each([
    [429, { error: { type: 'rate-limit-exceeded', message: 'x' } }, 'rate_limited'],
    [401, { error: { type: 'user-or-token-not-found', message: 'x' } }, 'auth'],
    [402, { error: { type: 'actor-memory-limit-exceeded', message: 'x' } }, 'quota_exhausted'],
    [403, { error: { type: 'insufficient-permissions', message: 'x' } }, 'forbidden'],
    [400, { error: { type: 'invalid-request', message: 'x' } }, 'bad_request'],
    [502, 'bad gateway', 'transient'],
  ] as const)('maps HTTP %i to the right error kind without leaking the token', async (status, body, kind) => {
    const { http } = fakeHttp([() => ({ status, body })]);
    const error = (await collect(new TikTokApifyConnector({ spend: PAID_ON, token: TOKEN, http })).catch((e: unknown) => e)) as ConnectorError;
    expect(error).toBeInstanceOf(ConnectorError);
    expect(error).toMatchObject({ kind, status });
    expect(error.message).not.toContain(TOKEN);
  });

  it('health reads the actor metadata', async () => {
    const { http, requests } = fakeHttp(happy());
    expect((await new TikTokApifyConnector({ spend: PAID_ON, token: TOKEN, http }).health()).ok).toBe(true);
    expect(requests[0]!.url.pathname).toBe('/v2/actors/clockworks~tiktok-scraper');
    const bad = fakeHttp([() => ({ status: 401, body: {} })]);
    expect((await new TikTokApifyConnector({ spend: PAID_ON, token: TOKEN, http: bad.http }).health()).ok).toBe(false);
  });
});
