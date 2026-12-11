/**
 * google_places.api: Places API (New), official only.
 * Every endpoint, field and price used here is listed in ./README.md with the doc page
 * it was checked against.
 *
 * Google's terms allow storing the place ID and nothing else, so this connector's
 * retention rule is "id_only": the pipeline keeps the id, and place facts and reviews
 * are fetched live for display through GooglePlacesLive (./live.ts).
 */
import { PaidServiceRefusedError, ZERO_SPEND, type SpendPolicy } from '@hub/core';
import { ConnectorError, kindFromStatus } from '../errors.js';
import { asArray, asString, defaultHttp, isRecord, requestJson, type HttpClient, type HttpRequest } from '../http.js';
import type { Capability, CollectionJob, Connector, Cursor, FetchContext, HealthStatus, Money, QuotaLimit, RawItem, RetentionRule } from '../types.js';

/** Billing tiers, lowest to highest. A request is billed at the highest tier its field mask touches. */
export type PlacesSku = 'ids_only' | 'essentials' | 'pro' | 'enterprise' | 'enterprise_atmosphere';
const SKU_ORDER: readonly PlacesSku[] = ['ids_only', 'essentials', 'pro', 'enterprise', 'enterprise_atmosphere'];

/** Place Details (New): which SKU each field we may request triggers. */
export const DETAILS_FIELD_SKU = {
  id: 'ids_only',
  name: 'ids_only',
  photos: 'ids_only',
  formattedAddress: 'essentials',
  location: 'essentials',
  types: 'essentials',
  displayName: 'pro',
  googleMapsUri: 'pro',
  primaryType: 'pro',
  businessStatus: 'pro',
  rating: 'enterprise',
  userRatingCount: 'enterprise',
  regularOpeningHours: 'enterprise',
  internationalPhoneNumber: 'enterprise',
  websiteUri: 'enterprise',
  reviews: 'enterprise_atmosphere',
} as const satisfies Record<string, PlacesSku>;
export type DetailsField = keyof typeof DETAILS_FIELD_SKU;

/** USD per 1,000 calls, first pricing tier, before the free monthly cap. */
export interface PlacesPricing {
  details: Record<PlacesSku, number>;
  /** Text Search has no Essentials tier. */
  textSearch: Record<Exclude<PlacesSku, 'essentials'>, number>;
}

export const DEFAULT_PLACES_PRICING: PlacesPricing = {
  details: { ids_only: 0, essentials: 5, pro: 17, enterprise: 20, enterprise_atmosphere: 25 },
  textSearch: { ids_only: 0, pro: 32, enterprise: 35, enterprise_atmosphere: 40 },
};

/** Place facts shown on the website. */
export const FACT_FIELDS: readonly DetailsField[] = [
  'id',
  'displayName',
  'formattedAddress',
  'location',
  'googleMapsUri',
  'types',
  'primaryType',
  'businessStatus',
  'rating',
  'userRatingCount',
  'regularOpeningHours',
  'internationalPhoneNumber',
  'websiteUri',
];
export const FACT_AND_REVIEW_FIELDS: readonly DetailsField[] = [...FACT_FIELDS, 'reviews'];

export function skuFor(fields: readonly DetailsField[]): PlacesSku {
  let highest = 0;
  for (const field of fields) highest = Math.max(highest, SKU_ORDER.indexOf(DETAILS_FIELD_SKU[field]));
  return SKU_ORDER[highest]!;
}

export interface GooglePlacesApiOptions {
  /** From the environment (GOOGLE_PLACES_API_KEY). Sent as a header, never in the URL. */
  apiKey: string;
  http?: HttpClient;
  baseUrl?: string;
  pricing?: PlacesPricing;
  /** The Places API is billed per call. Default: refuse every call (PAID_SERVICES_ENABLED=false). */
  spend?: SpendPolicy;
  /**
   * Our own ceiling on billed calls per day. This connector is tier 1, which keeps
   * running when a money budget is exhausted, so this cap is what bounds its spend.
   */
  billedCallsPerDay?: number;
  now?: () => number;
}

const SEARCH_PAGE_SIZE = 20;
/** Text Search (New) returns at most 60 results across all pages. */
const SEARCH_MAX_RESULTS = 60;
const BILLED_BUCKET = 'billed_calls';

export type PlaceIdRefresh = { status: 'current' } | { status: 'changed'; id: string } | { status: 'obsolete' };

export class GooglePlacesApiConnector implements Connector {
  readonly id = 'google_places.api';
  readonly source = 'google_places' as const;
  readonly tier = 1 as const;
  readonly capabilities: readonly Capability[] = ['search_keyword', 'place_details', 'reviews'];
  readonly billing = 'paid' as const;
  readonly retention: RetentionRule = {
    store: 'id_only',
    note: 'Places API policies: only the place ID may be stored (indefinitely). Do not pre-fetch, index or store names, addresses or reviews; fetch live, credit the author, link to Google Maps.',
  };
  readonly quotaLimits: readonly QuotaLimit[];

  private readonly spend: SpendPolicy;
  private readonly apiKey: string;
  private readonly http: HttpClient;
  private readonly baseUrl: string;
  private readonly pricing: PlacesPricing;
  private readonly now: () => number;

  constructor(options: GooglePlacesApiOptions) {
    if (!options.apiKey) throw new Error('google_places.api: apiKey is required');
    this.apiKey = options.apiKey;
    this.spend = options.spend ?? ZERO_SPEND;
    this.http = options.http ?? defaultHttp;
    this.baseUrl = options.baseUrl ?? 'https://places.googleapis.com/v1';
    this.pricing = options.pricing ?? DEFAULT_PLACES_PRICING;
    this.now = options.now ?? Date.now;
    this.quotaLimits = [{ bucket: BILLED_BUCKET, perDay: options.billedCallsPerDay ?? 1_000, resetTimeZone: 'UTC' }];
  }

  /** Cost of one Place Details call with this field mask. */
  detailsCost(fields: readonly DetailsField[]): Money {
    const usdPerThousand = this.pricing.details[skuFor(fields)];
    return usdPerThousand === 0
      ? { cents: 0, quota: [] }
      : { cents: usdPerThousand / 10, quota: [{ bucket: BILLED_BUCKET, units: 1 }] };
  }

  estimateCost(job: CollectionJob): Money {
    // Text search asks for ids only, which is the free SKU.
    if (job.capability === 'search_keyword') return { cents: 0, quota: [] };
    return this.detailsCost(job.capability === 'reviews' ? FACT_AND_REVIEW_FIELDS : FACT_FIELDS);
  }

  async *fetch(job: CollectionJob, _cursor: Cursor | undefined, ctx?: FetchContext): AsyncIterable<RawItem> {
    if (job.capability === 'search_keyword') {
      yield* this.searchIds(job, ctx);
    } else if (job.capability === 'place_details' || job.capability === 'reviews') {
      const fields = job.capability === 'reviews' ? FACT_AND_REVIEW_FIELDS : FACT_FIELDS;
      const place = await this.placeDetails(job.query, fields, { languageCode: job.language, regionCode: job.region }, ctx);
      yield { externalId: job.query, payload: place };
    } else {
      throw new ConnectorError('bad_request', `google_places.api does not support ${job.capability}`);
    }
  }

  /** Text Search (New) with an ids-only field mask: finds place IDs at no charge. */
  private async *searchIds(job: CollectionJob, ctx?: FetchContext): AsyncIterable<RawItem> {
    const limit = Math.min(job.maxItems, SEARCH_MAX_RESULTS);
    let pageToken: string | undefined;
    let yielded = 0;
    do {
      // Every parameter except pageToken must stay identical between pages.
      const body: Record<string, unknown> = { textQuery: job.query, pageSize: SEARCH_PAGE_SIZE };
      if (job.language) body.languageCode = job.language;
      if (job.region) body.regionCode = job.region;
      if (pageToken) body.pageToken = pageToken;
      const res = await this.call(
        'places:searchText',
        { method: 'POST', body: JSON.stringify(body) },
        'places.id,nextPageToken',
        { cents: 0, quota: [] },
        ctx,
      );
      for (const place of asArray(res.places)) {
        const id = isRecord(place) ? asString(place.id) : undefined;
        if (!id) continue;
        yield { externalId: id, payload: { id } };
        if (++yielded >= limit) return;
      }
      pageToken = asString(res.nextPageToken);
    } while (pageToken);
  }

  /** Place Details (New). The response must not be stored: see the retention rule. */
  async placeDetails(
    placeId: string,
    fields: readonly DetailsField[],
    locale: { languageCode?: string | undefined; regionCode?: string | undefined } = {},
    ctx?: FetchContext,
  ): Promise<Record<string, unknown>> {
    if (!placeId || /[/?#\s]/.test(placeId)) throw new ConnectorError('bad_request', 'google_places.api: invalid place id');
    const query = new URLSearchParams();
    if (locale.languageCode) query.set('languageCode', locale.languageCode);
    if (locale.regionCode) query.set('regionCode', locale.regionCode);
    const suffix = query.size ? `?${query}` : '';
    // The field mask is mandatory and may not contain spaces.
    return this.call(`places/${encodeURIComponent(placeId)}${suffix}`, { method: 'GET' }, fields.join(','), this.detailsCost(fields), ctx);
  }

  /**
   * Asks Google whether a stored place ID is still the right one (Google recommends this
   * for IDs older than 12 months). A Place Details call with the field mask "id" and
   * nothing else, which Google does not charge for. See README, "Place IDs change".
   */
  async refreshPlaceId(placeId: string, ctx?: FetchContext): Promise<PlaceIdRefresh> {
    let body: Record<string, unknown>;
    try {
      body = await this.placeDetails(placeId, ['id'], {}, ctx);
    } catch (err) {
      // Documented: NOT_FOUND means the ID is obsolete.
      if (err instanceof ConnectorError && err.kind === 'not_found') return { status: 'obsolete' };
      throw err;
    }
    const id = asString(body.id);
    if (!id) throw new ConnectorError('transient', 'google_places.api placeDetails: the answer has no id');
    return id === placeId ? { status: 'current' } : { status: 'changed', id };
  }

  async health(): Promise<HealthStatus> {
    const checkedAt = new Date(this.now()).toISOString();
    try {
      // An ids-only text search is free and proves the key and the API are enabled.
      await this.call(
        'places:searchText',
        { method: 'POST', body: JSON.stringify({ textQuery: 'Tirana', pageSize: 1 }) },
        'places.id',
        { cents: 0, quota: [] },
        undefined,
      );
      return { ok: true, checkedAt };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : 'unknown error', checkedAt };
    }
  }

  private async call(
    path: string,
    init: HttpRequest,
    fieldMask: string,
    cost: Money,
    ctx: FetchContext | undefined,
  ): Promise<Record<string, unknown>> {
    const label = `google_places.api ${path.split('?')[0]!.startsWith('places/') ? 'placeDetails' : 'searchText'}`;
    // Before anything leaves this process: the Places API is billed per call.
    try {
      this.spend.check(label);
    } catch (err) {
      if (err instanceof PaidServiceRefusedError) throw new ConnectorError('paid_disabled', err.message, { cause: err });
      throw err;
    }
    const request: HttpRequest = {
      ...init,
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': this.apiKey, 'X-Goog-FieldMask': fieldMask },
      ...(ctx?.signal && { signal: ctx.signal }),
    };
    const result = await requestJson(this.http, `${this.baseUrl}/${path}`, request, label);
    if (result.status >= 200 && result.status < 300 && isRecord(result.body)) {
      // Charged on success; failed requests are not counted as billable here.
      ctx?.onUsage?.(cost);
      return result.body;
    }
    // The error envelope is not documented for this API, so read it defensively.
    const error = isRecord(result.body) && isRecord(result.body.error) ? result.body.error : undefined;
    const statusText = asString(error?.status);
    const kind = statusText === 'RESOURCE_EXHAUSTED' ? 'rate_limited' : kindFromStatus(result.status);
    throw new ConnectorError(kind, `${label}: HTTP ${result.status}${statusText ? ` (${statusText})` : ''}`, { status: result.status });
  }
}
