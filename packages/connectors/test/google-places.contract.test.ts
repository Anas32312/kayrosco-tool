import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ConnectorError,
  FACT_AND_REVIEW_FIELDS,
  FACT_FIELDS,
  GooglePlacesApiConnector,
  GooglePlacesLive,
  NO_COST,
  SmartRouter,
  addMoney,
  skuFor,
  type CollectionJob,
  type Money,
  type RawItem,
} from '../src/index.js';
import { PAID_ON, fakeClock, fakeHttp, type FakeRoute } from '../src/testing/index.js';

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/google-places/${name}.json`, import.meta.url), 'utf8'));
const API_KEY = 'test-key-DO-NOT-LEAK';
const PLACE_ID = 'ChIJplace_ksamil_beach_1';
const job: CollectionJob = { tenantId: 't', source: 'google_places', capability: 'place_details', query: PLACE_ID, maxItems: 1, language: 'en', region: 'AL' };

const routes: FakeRoute[] = [
  (req) => (req.url.pathname.endsWith('/places:searchText') ? { body: fixture(req.body && (req.body as { pageToken?: string }).pageToken ? 'searchText.page2' : 'searchText.page1') } : undefined),
  (req) => (req.url.pathname.includes('/places/') ? { body: fixture('placeDetails') } : undefined),
];

async function collect(connector: GooglePlacesApiConnector, j: CollectionJob) {
  const items: RawItem[] = [];
  let cost: Money = NO_COST;
  for await (const item of connector.fetch(j, undefined, { onUsage: (c) => (cost = addMoney(cost, c)) })) items.push(item);
  return { items, cost };
}

describe('google_places.api contract', () => {
  it('declares itself official-only and id-only for storage', () => {
    const c = new GooglePlacesApiConnector({ spend: PAID_ON, apiKey: API_KEY });
    expect(c).toMatchObject({ id: 'google_places.api', source: 'google_places', tier: 1 });
    expect(c.retention.store).toBe('id_only');
    expect(() => new GooglePlacesApiConnector({ spend: PAID_ON, apiKey: '' })).toThrow();
  });

  it('place details: GET with the key in a header and a field mask without spaces', async () => {
    const { http, requests } = fakeHttp(routes);
    const { items } = await collect(new GooglePlacesApiConnector({ spend: PAID_ON, apiKey: API_KEY, http }), job);
    const req = requests[0]!;
    expect(req.method).toBe('GET');
    expect(req.url.origin + req.url.pathname).toBe(`https://places.googleapis.com/v1/places/${PLACE_ID}`);
    expect(Object.fromEntries(req.url.searchParams)).toEqual({ languageCode: 'en', regionCode: 'AL' });
    expect(req.headers['X-Goog-Api-Key']).toBe(API_KEY);
    expect(req.url.toString()).not.toContain(API_KEY);
    expect(req.headers['X-Goog-FieldMask']).toBe(FACT_FIELDS.join(','));
    expect(req.headers['X-Goog-FieldMask']).not.toMatch(/\s/);
    expect(req.headers['X-Goog-FieldMask']).not.toContain('reviews');
    expect(items).toEqual([{ externalId: PLACE_ID, payload: fixture('placeDetails') }]);
  });

  it('bills by the highest SKU the field mask touches', () => {
    expect(skuFor(['id'])).toBe('ids_only');
    expect(skuFor(['id', 'location'])).toBe('essentials');
    expect(skuFor(['id', 'displayName'])).toBe('pro');
    expect(skuFor(FACT_FIELDS)).toBe('enterprise');
    expect(skuFor(FACT_AND_REVIEW_FIELDS)).toBe('enterprise_atmosphere');
  });

  it('costs: facts $20 per 1,000, facts with reviews $25 per 1,000, id search free', async () => {
    const { http } = fakeHttp(routes);
    const c = new GooglePlacesApiConnector({ spend: PAID_ON, apiKey: API_KEY, http });
    expect(c.estimateCost(job)).toEqual({ cents: 2, quota: [{ bucket: 'billed_calls', units: 1 }] });
    expect(c.estimateCost({ ...job, capability: 'reviews' })).toEqual({ cents: 2.5, quota: [{ bucket: 'billed_calls', units: 1 }] });
    expect(c.estimateCost({ ...job, capability: 'search_keyword' })).toEqual({ cents: 0, quota: [] });
    expect(c.detailsCost(['id'])).toEqual({ cents: 0, quota: [] });
    // What a call reports matches what was estimated.
    expect((await collect(c, job)).cost).toEqual(c.estimateCost(job));
    expect((await collect(c, { ...job, capability: 'reviews' })).cost).toEqual(c.estimateCost({ ...job, capability: 'reviews' }));
  });

  it('reviews capability adds the reviews field', async () => {
    const { http, requests } = fakeHttp(routes);
    await collect(new GooglePlacesApiConnector({ spend: PAID_ON, apiKey: API_KEY, http }), { ...job, capability: 'reviews' });
    expect(requests[0]!.headers['X-Goog-FieldMask']).toBe(FACT_AND_REVIEW_FIELDS.join(','));
  });

  it('text search: POST, ids-only mask (the free SKU), follows the page token with identical parameters', async () => {
    const { http, requests } = fakeHttp(routes);
    const { items, cost } = await collect(new GooglePlacesApiConnector({ spend: PAID_ON, apiKey: API_KEY, http }), { ...job, capability: 'search_keyword', query: 'beaches in Ksamil', maxItems: 60 });
    expect(requests).toHaveLength(2);
    expect(requests[0]!.method).toBe('POST');
    expect(requests[0]!.url.toString()).toBe('https://places.googleapis.com/v1/places:searchText');
    expect(requests[0]!.headers['X-Goog-FieldMask']).toBe('places.id,nextPageToken');
    expect(requests[0]!.body).toEqual({ textQuery: 'beaches in Ksamil', pageSize: 20, languageCode: 'en', regionCode: 'AL' });
    expect(requests[1]!.body).toEqual({ textQuery: 'beaches in Ksamil', pageSize: 20, languageCode: 'en', regionCode: 'AL', pageToken: 'NEXT' });
    expect(items.map((i) => i.externalId)).toEqual(['ChIJplace_ksamil_beach_1', 'ChIJplace_ksamil_beach_2', 'ChIJplace_ksamil_beach_3']);
    // Only the id is yielded: nothing else may be stored.
    expect(items[0]!.payload).toEqual({ id: 'ChIJplace_ksamil_beach_1' });
    expect(cost).toEqual({ cents: 0, quota: [] });
  });

  it('text search stops at maxItems', async () => {
    const { http, requests } = fakeHttp(routes);
    const { items } = await collect(new GooglePlacesApiConnector({ spend: PAID_ON, apiKey: API_KEY, http }), { ...job, capability: 'search_keyword', query: 'x', maxItems: 2 });
    expect(items).toHaveLength(2);
    expect(requests).toHaveLength(1);
  });

  it('rejects a place id that could change the request path', async () => {
    const { http, requests } = fakeHttp(routes);
    const c = new GooglePlacesApiConnector({ spend: PAID_ON, apiKey: API_KEY, http });
    for (const bad of ['', 'a/b', 'x?fields=*', 'has space']) {
      await expect(collect(c, { ...job, query: bad })).rejects.toMatchObject({ kind: 'bad_request' });
    }
    expect(requests).toHaveLength(0);
  });

  it.each([
    [429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }, 'rate_limited'],
    [403, { error: { code: 403, status: 'PERMISSION_DENIED' } }, 'forbidden'],
    [404, { error: { code: 404, status: 'NOT_FOUND' } }, 'not_found'],
    [400, { error: { code: 400, status: 'INVALID_ARGUMENT' } }, 'bad_request'],
    [500, 'oops', 'transient'],
  ] as const)('maps HTTP %i to the right error kind and charges nothing', async (status, body, kind) => {
    const { http } = fakeHttp([() => ({ status, body })]);
    let cost: Money = NO_COST;
    const run = async () => {
      for await (const _ of new GooglePlacesApiConnector({ spend: PAID_ON, apiKey: API_KEY, http }).fetch(job, undefined, { onUsage: (c) => (cost = addMoney(cost, c)) })) void _;
    };
    const error = await run().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConnectorError);
    expect(error).toMatchObject({ kind, status });
    expect((error as Error).message).not.toContain(API_KEY);
    expect(cost).toEqual(NO_COST);
  });

  describe('place ID refresh', () => {
    const answering = (route: FakeRoute) => {
      const { http, requests } = fakeHttp([route]);
      return { c: new GooglePlacesApiConnector({ spend: PAID_ON, apiKey: API_KEY, http }), requests };
    };

    it('asks for the id and nothing else (the free SKU), with the key in a header', async () => {
      const { c, requests } = answering(() => ({ body: { id: PLACE_ID } }));
      let cost: Money = NO_COST;
      expect(await c.refreshPlaceId(PLACE_ID, { onUsage: (m) => (cost = addMoney(cost, m)) })).toEqual({ status: 'current' });
      expect(requests).toHaveLength(1);
      expect(requests[0]!.method).toBe('GET');
      expect(requests[0]!.url.pathname).toBe(`/v1/places/${PLACE_ID}`);
      expect(requests[0]!.url.search).toBe('');
      expect(requests[0]!.headers['X-Goog-FieldMask']).toBe('id');
      expect(requests[0]!.headers['X-Goog-Api-Key']).toBe(API_KEY);
      expect(cost).toEqual(NO_COST);
    });

    it('a different id in the answer is the new id', async () => {
      const { c } = answering(() => ({ body: { id: 'ChIJnew_id_for_the_place' } }));
      expect(await c.refreshPlaceId(PLACE_ID)).toEqual({ status: 'changed', id: 'ChIJnew_id_for_the_place' });
    });

    it('NOT_FOUND means the id is obsolete; other failures are errors, not verdicts', async () => {
      expect(await answering(() => ({ status: 404, body: { error: { status: 'NOT_FOUND' } } })).c.refreshPlaceId(PLACE_ID)).toEqual({ status: 'obsolete' });
      await expect(answering(() => ({ status: 500, body: {} })).c.refreshPlaceId(PLACE_ID)).rejects.toMatchObject({ kind: 'transient' });
      await expect(answering(() => ({ status: 403, body: {} })).c.refreshPlaceId(PLACE_ID)).rejects.toMatchObject({ kind: 'forbidden' });
      await expect(answering(() => ({ body: {} })).c.refreshPlaceId(PLACE_ID)).rejects.toBeInstanceOf(ConnectorError);
    });

    it('is refused while paid services are off, free or not: nothing is sent', async () => {
      const { http, requests } = fakeHttp([() => ({ body: { id: PLACE_ID } })]);
      const c = new GooglePlacesApiConnector({ apiKey: API_KEY, http });
      await expect(c.refreshPlaceId(PLACE_ID)).rejects.toMatchObject({ kind: 'paid_disabled' });
      expect(requests).toHaveLength(0);
    });
  });

  it('health uses the free ids-only search', async () => {
    const { http, requests } = fakeHttp(routes);
    expect((await new GooglePlacesApiConnector({ spend: PAID_ON, apiKey: API_KEY, http }).health()).ok).toBe(true);
    expect(requests[0]!.headers['X-Goog-FieldMask']).toBe('places.id');
    const bad = fakeHttp([() => ({ status: 403, body: {} })]);
    expect((await new GooglePlacesApiConnector({ spend: PAID_ON, apiKey: API_KEY, http: bad.http }).health()).ok).toBe(false);
  });

  it('through the router: the daily billed-call cap stops spend even though tier 1 ignores money budgets', async () => {
    const { http, requests } = fakeHttp(routes);
    const clock = fakeClock();
    const connector = new GooglePlacesApiConnector({ spend: PAID_ON, apiKey: API_KEY, http, billedCallsPerDay: 2 });
    const router = new SmartRouter({ connectors: [connector], now: clock.now, sleep: clock.sleep, spend: PAID_ON });
    const run = () => router.run(job, { onItem: () => {} });
    expect((await run()).ok).toBe(true);
    expect((await run()).cost.cents).toBe(2);
    const third = await run();
    expect(third.ok).toBe(false);
    expect(third.plan.excluded).toEqual([{ connectorId: 'google_places.api', reason: 'out_of_quota' }]);
    expect(requests).toHaveLength(2);
    // The free id search still works.
    expect((await router.run({ ...job, capability: 'search_keyword', query: 'x', maxItems: 1 }, { onItem: () => {} })).ok).toBe(true);
  });
});

describe('GooglePlacesLive (live fetch with a short cache and author credit)', () => {
  function live(ttlMs?: number) {
    const { http, requests } = fakeHttp(routes);
    const clock = fakeClock();
    const used: Money[] = [];
    const connector = new GooglePlacesApiConnector({ spend: PAID_ON, apiKey: API_KEY, http });
    const service = new GooglePlacesLive({ connector, now: clock.now, onUsage: (c) => used.push(c), ...(ttlMs !== undefined && { ttlMs }) });
    return { service, requests, clock, used };
  }

  it('maps the place for display, with a Google Maps link and attribution', async () => {
    const { service } = live();
    const place = await service.getPlace(PLACE_ID, { languageCode: 'en', withReviews: true });
    expect(place).toMatchObject({
      placeId: PLACE_ID,
      name: 'Ksamil Beach',
      address: 'Rruga Riviera, Ksamil 9706, Albania',
      location: { latitude: 39.7689, longitude: 20.0003 },
      rating: 4.6,
      userRatingCount: 2310,
      phone: '+355 69 000 0000',
      website: 'https://example.al/ksamil-beach',
      googleMapsUri: 'https://maps.google.com/?cid=1234567890',
      attribution: { provider: 'Google Maps', reviewOrder: 'relevance' },
    });
    expect(place.openingHours).toHaveLength(7);
  });

  it('every review carries its author credit; a review without an author is dropped; order is kept', async () => {
    const { service } = live();
    const { reviews } = await service.getPlace(PLACE_ID, { withReviews: true });
    expect(reviews).toHaveLength(2);
    expect(reviews[0]).toEqual({
      rating: 5,
      text: 'Clear water and small islands you can swim to.',
      textLanguage: 'en',
      originalText: 'Ujë i pastër dhe ishuj të vegjël ku mund të notosh.',
      relativePublishTimeDescription: '2 months ago',
      publishTime: '2026-05-10T10:15:00Z',
      author: { displayName: 'Test Reviewer One', uri: 'https://www.google.com/maps/contrib/1/reviews', photoUri: 'https://lh3.googleusercontent.com/a/photo1' },
      googleMapsUri: 'https://www.google.com/maps/reviews/data=rev1',
      flagContentUri: 'https://www.google.com/local/review/rap/report?postId=rev1',
    });
    expect(reviews[1]!.author).toEqual({ displayName: 'Test Reviewer Two' });
    expect(reviews.every((r) => r.author.displayName.length > 0)).toBe(true);
  });

  it('reuses a result for 5 minutes, then fetches again; each fetch is metered', async () => {
    const { service, requests, clock, used } = live();
    await service.getPlace(PLACE_ID, { withReviews: true });
    await service.getPlace(PLACE_ID, { withReviews: true });
    expect(requests).toHaveLength(1);
    clock.advance(5 * 60_000 - 1);
    await service.getPlace(PLACE_ID, { withReviews: true });
    expect(requests).toHaveLength(1);
    clock.advance(1);
    await service.getPlace(PLACE_ID, { withReviews: true });
    expect(requests).toHaveLength(2);
    expect(used.map((c) => c.cents)).toEqual([2.5, 2.5]);
  });

  it('facts without reviews use the cheaper mask and a separate cache entry per language', async () => {
    const { service, requests, used } = live();
    await service.getPlace(PLACE_ID, { languageCode: 'sq' });
    await service.getPlace(PLACE_ID, { languageCode: 'de' });
    await service.getPlace(PLACE_ID, { languageCode: 'sq' });
    expect(requests).toHaveLength(2);
    expect(requests[0]!.headers['X-Goog-FieldMask']).not.toContain('reviews');
    expect(requests[0]!.url.searchParams.get('languageCode')).toBe('sq');
    expect(used.map((c) => c.cents)).toEqual([2, 2]);
  });

  it('concurrent requests for the same place share one billed call', async () => {
    const { service, requests } = live();
    await Promise.all([service.getPlace(PLACE_ID), service.getPlace(PLACE_ID), service.getPlace(PLACE_ID)]);
    expect(requests).toHaveLength(1);
  });

  it('forget() drops a place immediately; a failure is not cached', async () => {
    const { service, requests } = live();
    await service.getPlace(PLACE_ID);
    service.forget(PLACE_ID);
    await service.getPlace(PLACE_ID);
    expect(requests).toHaveLength(2);

    let fail = true;
    const flaky = fakeHttp([() => (fail ? { status: 500, body: {} } : { body: fixture('placeDetails') })]);
    const s = new GooglePlacesLive({ connector: new GooglePlacesApiConnector({ spend: PAID_ON, apiKey: API_KEY, http: flaky.http }) });
    await expect(s.getPlace(PLACE_ID)).rejects.toBeInstanceOf(ConnectorError);
    fail = false;
    expect((await s.getPlace(PLACE_ID)).name).toBe('Ksamil Beach');
  });
});
