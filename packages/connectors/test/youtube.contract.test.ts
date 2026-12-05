import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ConnectorError, YouTubeApiConnector, addMoney, NO_COST, type CollectionJob, type Cursor, type Money, type RawItem } from '../src/index.js';
import { fakeHttp, type FakeRoute, type RecordedRequest } from '../src/testing/index.js';

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/youtube/${name}.json`, import.meta.url), 'utf8'));
const API_KEY = 'test-key-DO-NOT-LEAK';
const job: CollectionJob = {
  tenantId: 't',
  source: 'youtube',
  capability: 'search_hashtag',
  query: 'ksamil',
  maxItems: 50,
  language: 'en',
  region: 'AL',
};

const endpoint = (req: RecordedRequest) => req.url.pathname.split('/').pop();

/** Serves the fixtures the way the API would: paged search, videos filtered by the ids asked for. */
const happyRoutes: FakeRoute[] = [
  (req) => (endpoint(req) === 'search' ? { body: fixture(req.url.searchParams.get('pageToken') === 'PAGE2' ? 'search.page2' : 'search.page1') } : undefined),
  (req) => {
    if (endpoint(req) !== 'videos') return undefined;
    const ids = (req.url.searchParams.get('id') ?? '').split(',');
    const all = fixture('videos');
    return { body: { ...all, items: all.items.filter((v: { id: string }) => ids.includes(v.id)) } };
  },
  (req) => (endpoint(req) === 'channels' ? { body: fixture('channels') } : undefined),
  (req) => (endpoint(req) === 'playlistItems' ? { body: fixture('playlistItems') } : undefined),
];

async function collect(connector: YouTubeApiConnector, j: CollectionJob = job, cursor?: Cursor) {
  const items: RawItem[] = [];
  let cost: Money = NO_COST;
  for await (const item of connector.fetch(j, cursor, { onUsage: (c) => (cost = addMoney(cost, c)) })) items.push(item);
  return { items, cost };
}

describe('youtube.api contract', () => {
  it('declares itself as an official, embed-only source with a 30-day refresh rule', () => {
    const c = new YouTubeApiConnector({ apiKey: API_KEY });
    expect(c).toMatchObject({ id: 'youtube.api', source: 'youtube', tier: 1 });
    expect(c.retention).toMatchObject({ store: 'metadata_and_link', refreshWithinDays: 30 });
    expect(c.quotaLimits).toEqual([
      { bucket: 'search', perDay: 100, resetTimeZone: 'America/Los_Angeles' },
      { bucket: 'units', perDay: 10_000, resetTimeZone: 'America/Los_Angeles' },
    ]);
    expect(() => new YouTubeApiConnector({ apiKey: '' })).toThrow();
  });

  it('hashtag search: sends the documented parameters', async () => {
    const { http, requests } = fakeHttp(happyRoutes);
    await collect(new YouTubeApiConnector({ apiKey: API_KEY, http }));
    const search = requests[0]!;
    expect(search.url.origin + search.url.pathname).toBe('https://youtube.googleapis.com/youtube/v3/search');
    expect(Object.fromEntries(search.url.searchParams)).toEqual({
      part: 'snippet',
      type: 'video',
      order: 'date',
      q: '#ksamil',
      maxResults: '50',
      regionCode: 'AL',
      relevanceLanguage: 'en',
      key: API_KEY,
    });
    const videos = requests[1]!;
    expect(endpoint(videos)).toBe('videos');
    expect(videos.url.searchParams.get('part')).toBe('snippet,contentDetails,statistics,recordingDetails,status');
    expect(videos.url.searchParams.get('id')).toBe('vidKsamil003,vidKsamil002');
  });

  it('keyword search sends the query as typed', async () => {
    const { http, requests } = fakeHttp(happyRoutes);
    await collect(new YouTubeApiConnector({ apiKey: API_KEY, http }), { ...job, capability: 'search_keyword', query: 'Ksamil beach' });
    expect(requests[0]!.url.searchParams.get('q')).toBe('Ksamil beach');
  });

  it('follows pages, skips non-video results and private videos, and yields the raw video resource', async () => {
    const { http } = fakeHttp(happyRoutes);
    const { items } = await collect(new YouTubeApiConnector({ apiKey: API_KEY, http }));
    expect(items.map((i) => i.externalId)).toEqual(['vidKsamil003', 'vidKsamil002', 'vidKsamil001']);
    expect(items[0]!.publishedAt).toBe('2026-07-03T09:00:00Z');
    // Raw first: the payload is the provider's resource, untouched (counts stay strings).
    expect(items[0]!.payload).toEqual(fixture('videos').items[0]);
    expect((items[0]!.payload as { statistics: { viewCount: unknown } }).statistics.viewCount).toBe('15234');
  });

  it('meters quota per call: search in its own bucket, everything else in units', async () => {
    const { http } = fakeHttp(happyRoutes);
    const c = new YouTubeApiConnector({ apiKey: API_KEY, http });
    const { cost } = await collect(c);
    expect(cost).toEqual({ cents: 0, quota: [{ bucket: 'search', units: 2 }, { bucket: 'units', units: 2 }] });
  });

  it('estimates cost without calling the network', () => {
    const { http, requests } = fakeHttp([]);
    const c = new YouTubeApiConnector({ apiKey: API_KEY, http });
    expect(c.estimateCost({ ...job, maxItems: 50 })).toEqual({ cents: 0, quota: [{ bucket: 'search', units: 1 }, { bucket: 'units', units: 1 }] });
    expect(c.estimateCost({ ...job, maxItems: 120 }).quota).toEqual([{ bucket: 'search', units: 3 }, { bucket: 'units', units: 3 }]);
    expect(c.estimateCost({ ...job, capability: 'account_feed', maxItems: 50 }).quota).toEqual([{ bucket: 'units', units: 3 }]);
    expect(requests).toHaveLength(0);
  });

  it('incremental: passes publishedAfter and yields only items newer than the cursor', async () => {
    const { http, requests } = fakeHttp(happyRoutes);
    const cursor = { lastSeenId: 'vidKsamil002', lastSeenAt: '2026-07-02T09:00:00Z' };
    const { items } = await collect(new YouTubeApiConnector({ apiKey: API_KEY, http }), job, cursor);
    expect(requests[0]!.url.searchParams.get('publishedAfter')).toBe('2026-07-02T09:00:00Z');
    expect(items.map((i) => i.externalId)).toEqual(['vidKsamil003']);
  });

  it('stops at maxItems and asks for no more than it needs', async () => {
    const { http, requests } = fakeHttp(happyRoutes);
    const { items } = await collect(new YouTubeApiConnector({ apiKey: API_KEY, http }), { ...job, maxItems: 1 });
    expect(items).toHaveLength(1);
    expect(requests[0]!.url.searchParams.get('maxResults')).toBe('1');
    expect(requests.filter((r) => endpoint(r) === 'search')).toHaveLength(1);
  });

  it('account feed by handle: channel, uploads playlist, then videos, for 3 units', async () => {
    const { http, requests } = fakeHttp(happyRoutes);
    const { items, cost } = await collect(new YouTubeApiConnector({ apiKey: API_KEY, http }), { ...job, capability: 'account_feed', query: '@balkandrone' });
    expect(requests.map(endpoint)).toEqual(['channels', 'playlistItems', 'videos']);
    expect(requests[0]!.url.searchParams.get('forHandle')).toBe('@balkandrone');
    expect(requests[0]!.url.searchParams.get('part')).toBe('contentDetails');
    expect(requests[1]!.url.searchParams.get('playlistId')).toBe('UUaaaaaaaaaaaaaaaaaaaaaa');
    expect(items.map((i) => i.externalId)).toEqual(['vidKsamil003', 'vidKsamil001']);
    expect(cost.quota).toEqual([{ bucket: 'units', units: 3 }]);
  });

  it('account feed by channel id uses the id filter, and skips the videos call when nothing is new', async () => {
    const { http, requests } = fakeHttp(happyRoutes);
    const cursor = { lastSeenId: 'zzz', lastSeenAt: '2026-08-01T00:00:00Z' };
    const { items } = await collect(new YouTubeApiConnector({ apiKey: API_KEY, http }), { ...job, capability: 'account_feed', query: 'UCaaaaaaaaaaaaaaaaaaaaaa' }, cursor);
    expect(requests[0]!.url.searchParams.get('id')).toBe('UCaaaaaaaaaaaaaaaaaaaaaa');
    expect(requests[0]!.url.searchParams.has('forHandle')).toBe(false);
    expect(items).toEqual([]);
    expect(requests.map(endpoint)).toEqual(['channels', 'playlistItems']);
  });

  it('an unknown channel is a not_found error', async () => {
    const { http } = fakeHttp([() => ({ body: { kind: 'youtube#channelListResponse', items: [] } })]);
    await expect(collect(new YouTubeApiConnector({ apiKey: API_KEY, http }), { ...job, capability: 'account_feed', query: '@nobody' })).rejects.toMatchObject({ kind: 'not_found' });
  });

  it.each([
    [403, fixture('error.quotaExceeded'), 'quota_exhausted'],
    [403, { error: { errors: [{ reason: 'rateLimitExceeded' }] } }, 'rate_limited'],
    [403, { error: { errors: [{ reason: 'forbidden' }] } }, 'forbidden'],
    [403, 'not json at all', 'forbidden'],
    [429, {}, 'rate_limited'],
    [400, { error: { errors: [{ reason: 'badRequest' }] } }, 'bad_request'],
    [401, {}, 'auth'],
    [503, { error: { errors: [{ reason: 'backendError' }] } }, 'transient'],
  ] as const)('maps HTTP %i to the right error kind', async (status, body, kind) => {
    const { http } = fakeHttp([() => ({ status, body })]);
    const error = await collect(new YouTubeApiConnector({ apiKey: API_KEY, http })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConnectorError);
    expect(error).toMatchObject({ kind, status });
  });

  it('a failed call still counts against quota', async () => {
    const { http } = fakeHttp([() => ({ status: 503, body: {} })]);
    let cost: Money = NO_COST;
    const run = async () => {
      for await (const _ of new YouTubeApiConnector({ apiKey: API_KEY, http }).fetch(job, undefined, { onUsage: (c) => (cost = addMoney(cost, c)) })) void _;
    };
    await expect(run()).rejects.toThrow();
    expect(cost.quota).toEqual([{ bucket: 'search', units: 1 }]);
  });

  it('never leaks the API key in an error, including network failures', async () => {
    const failing = [
      fakeHttp([() => ({ status: 403, body: fixture('error.quotaExceeded') })]).http,
      async (url: string) => {
        throw new Error(`connect ECONNREFUSED while fetching ${url}`);
      },
    ];
    for (const http of failing) {
      const error = (await collect(new YouTubeApiConnector({ apiKey: API_KEY, http })).catch((e: unknown) => e)) as ConnectorError;
      expect(error).toBeInstanceOf(ConnectorError);
      expect(`${error.message} ${error.stack} ${String(error.cause ?? '')}`).not.toContain(API_KEY);
    }
  });

  it('a network failure is transient (retryable)', async () => {
    const http = async () => {
      throw new Error('socket hang up');
    };
    await expect(collect(new YouTubeApiConnector({ apiKey: API_KEY, http }))).rejects.toMatchObject({ kind: 'transient', retryable: true });
  });

  it('refuses a capability it does not have', async () => {
    const { http } = fakeHttp(happyRoutes);
    await expect(collect(new YouTubeApiConnector({ apiKey: API_KEY, http }), { ...job, capability: 'reviews' })).rejects.toMatchObject({ kind: 'bad_request' });
  });

  it('health: one cheap call, ok on 200 and not ok (without the key) on failure', async () => {
    const good = fakeHttp([() => ({ body: { kind: 'youtube#videoListResponse', items: [] } })]);
    expect(await new YouTubeApiConnector({ apiKey: API_KEY, http: good.http, now: () => 0 }).health()).toEqual({ ok: true, checkedAt: '1970-01-01T00:00:00.000Z' });
    expect(good.requests).toHaveLength(1);
    expect(good.requests[0]!.url.searchParams.get('part')).toBe('id');

    const bad = fakeHttp([() => ({ status: 400, body: {} })]);
    const status = await new YouTubeApiConnector({ apiKey: API_KEY, http: bad.http }).health();
    expect(status.ok).toBe(false);
    expect(status.detail).not.toContain(API_KEY);
  });
});

describe('youtube.api engagement refresh', () => {
  it('re-reads counts with videos.list (statistics only), 50 ids per call, 1 unit each', async () => {
    const { http, requests } = fakeHttp(happyRoutes);
    const ids = ['vidKsamil001', 'vidKsamil002', 'vidDeleted999', ...Array.from({ length: 58 }, (_, i) => `filler${i}`)];
    let cost: Money = NO_COST;
    const counts = await new YouTubeApiConnector({ apiKey: API_KEY, http }).refreshEngagement(ids, { onUsage: (c) => (cost = addMoney(cost, c)) });

    expect(requests.map(endpoint)).toEqual(['videos', 'videos']);
    expect(requests[0]!.url.searchParams.get('part')).toBe('statistics');
    expect(requests[0]!.url.searchParams.get('id')!.split(',')).toHaveLength(50);
    expect(requests[1]!.url.searchParams.get('id')!.split(',')).toHaveLength(11);
    expect(cost.cents).toBe(0);
    expect(cost.quota).toEqual([{ bucket: 'units', units: 2 }]);
    // Counts arrive as strings and are stored as numbers; a deleted video is simply absent.
    expect(counts).toEqual([
      { externalId: 'vidKsamil002', views: 15234, likes: 812, comments: 47 },
      { externalId: 'vidKsamil001', views: 15234, likes: 812, comments: 47 },
    ]);
  });

  it('leaves out a count the owner has hidden instead of reporting zero', async () => {
    const { http } = fakeHttp([() => ({ body: { items: [{ id: 'v1', statistics: { viewCount: '10' } }] } })]);
    expect(await new YouTubeApiConnector({ apiKey: API_KEY, http }).refreshEngagement(['v1'])).toEqual([{ externalId: 'v1', views: 10 }]);
  });
});
