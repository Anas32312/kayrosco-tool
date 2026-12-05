import type { ConnectorTier, Source } from '@hub/core';

export const CAPABILITIES = [
  'search_keyword',
  'search_hashtag',
  'account_feed',
  'place_details',
  'reviews',
  'comments',
  /** New articles from one website (feed or sitemap, then the pages). */
  'site_articles',
] as const;
export type Capability = (typeof CAPABILITIES)[number];

/** Units of a provider quota, e.g. YouTube's daily "search" bucket. */
export interface QuotaCost {
  bucket: string;
  units: number;
}

/** What a job costs: money (cents, may be fractional) and provider quota units. */
export interface Money {
  cents: number;
  quota: QuotaCost[];
}

export const NO_COST: Money = { cents: 0, quota: [] };

export function addMoney(a: Money, b: Money): Money {
  const quota = new Map<string, number>();
  for (const q of [...a.quota, ...b.quota]) quota.set(q.bucket, (quota.get(q.bucket) ?? 0) + q.units);
  return { cents: a.cents + b.cents, quota: [...quota].map(([bucket, units]) => ({ bucket, units })) };
}

/** A provider quota that resets once a day in the provider's time zone. */
export interface QuotaLimit {
  bucket: string;
  perDay: number;
  /** IANA zone the daily reset follows, e.g. "America/Los_Angeles" for YouTube. */
  resetTimeZone: string;
}

export interface CollectionJob {
  tenantId: string;
  /** Watch target this job serves; absent for ad-hoc runs. */
  targetId?: string;
  source: Source;
  capability: Capability;
  /** Keyword, hashtag without "#", account handle or channel id, or a place id. */
  query: string;
  /** Stop after this many new items. */
  maxItems: number;
  /** BCP-47 language, e.g. "sq". */
  language?: string;
  /** Two-letter region, e.g. "AL". */
  region?: string;
}

/** Incremental position for one (target, connector): the newest item already seen. */
export interface Cursor {
  lastSeenId?: string;
  /** ISO 8601. */
  lastSeenAt?: string;
}

/** One raw payload exactly as the provider returned it. */
export interface RawItem {
  externalId: string;
  /** ISO 8601 when known. The router derives the next cursor from the newest item. */
  publishedAt?: string;
  payload: unknown;
}

export interface FetchContext {
  signal?: AbortSignal;
  /** Called after every provider call, successful or not, with what that call cost. */
  onUsage?(cost: Money): void;
}

export interface HealthStatus {
  ok: boolean;
  detail?: string;
  checkedAt: string;
}

/** What the platform's terms let us keep from this connector. Enforced by the pipeline. */
export interface RetentionRule {
  /**
   * metadata_and_link: store metadata and the link, embed the media.
   * id_only: store only the provider's id; everything else is fetched live for display.
   * summary_and_link: store our own summary and the link, not a full copy.
   * per_licence: open data, as its licence says.
   */
  store: 'metadata_and_link' | 'id_only' | 'summary_and_link' | 'per_licence';
  /** Stored data must be refreshed or deleted within this many days. */
  refreshWithinDays?: number;
  /** Hard upper age unless refreshed. */
  maxAgeMonths?: number;
  note: string;
}

/** Current counts for an item already stored. Missing fields were not reported by the provider. */
export interface EngagementCounts {
  externalId: string;
  views?: number;
  likes?: number;
  comments?: number;
  shares?: number;
}

/** Every collection method implements this. Adding a source is a new connector, not a rewrite. */
export interface Connector {
  /** "youtube.api", "tiktok.apify", "web.playwright". */
  readonly id: string;
  readonly source: Source;
  /** 1 official API, 2 paid provider, 3 direct scraping. */
  readonly tier: ConnectorTier;
  readonly capabilities: readonly Capability[];
  /**
   * "paid" when using the connector can cost money (a paid provider, or an official API
   * billed per call). Paid connectors are never selected while PAID_SERVICES_ENABLED is false.
   */
  readonly billing: 'free' | 'paid';
  readonly retention: RetentionRule;
  /** Daily provider quotas the router tracks so a run never fails halfway. */
  readonly quotaLimits?: readonly QuotaLimit[];
  /** Money and quota units this job is expected to use. Never makes a network call. */
  estimateCost(job: CollectionJob): Money;
  /** Yields raw items newer than `cursor`, newest information first where the provider allows. */
  fetch(job: CollectionJob, cursor: Cursor | undefined, ctx?: FetchContext): AsyncIterable<RawItem>;
  health(): Promise<HealthStatus>;
  /**
   * Engagement refresh: re-read counts for items already stored, without collecting
   * anything new. Ids the provider no longer returns are simply absent from the result.
   */
  refreshEngagement?(externalIds: readonly string[], ctx?: FetchContext): Promise<EngagementCounts[]>;
  /** How many ids one refreshEngagement call accepts. */
  readonly engagementBatchSize?: number;
  /**
   * Health scope for a job. Defaults to the connector id. Web connectors return one key
   * per domain, so one broken site does not open the circuit for every other site.
   */
  scopeKey?(job: CollectionJob): string;
}
