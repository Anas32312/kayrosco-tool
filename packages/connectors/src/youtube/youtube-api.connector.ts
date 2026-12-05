/**
 * youtube.api: YouTube Data API v3 with an API key (public data only).
 * Every endpoint, parameter and field used here is listed in ./README.md with the doc
 * page it was checked against.
 */
import { ConnectorError, kindFromStatus } from '../errors.js';
import { asArray, asString, defaultHttp, isRecord, requestJson, type HttpClient } from '../http.js';
import type { Capability, CollectionJob, Connector, Cursor, EngagementCounts, FetchContext, HealthStatus, Money, QuotaCost, QuotaLimit, RawItem, RetentionRule } from '../types.js';

export interface YouTubeApiOptions {
  /** From the environment (YOUTUBE_API_KEY). Never logged; never put in error messages. */
  apiKey: string;
  http?: HttpClient;
  baseUrl?: string;
  /**
   * Daily allowances. They can be lowered but never raised above the free allocation
   * (100 search calls, 10,000 units): larger values are clamped.
   */
  searchCallsPerDay?: number;
  unitsPerDay?: number;
  /**
   * Asked before every HTTP call, including health checks. When it says no, the call is
   * not made. The worker backs it with the shared daily quota counter, so parallel jobs
   * and the engagement refresh cannot together pass the daily allowance.
   */
  quotaGate?: QuotaGate;
  now?: () => number;
}

/** Reserves quota for one call. Returns false when the day's allowance would be passed. */
export interface QuotaGate {
  tryReserve(cost: QuotaCost): boolean;
}

/** Google's free daily allocation for the YouTube Data API. The API has no paid tier. */
export const YOUTUBE_FREE_SEARCH_CALLS_PER_DAY = 100;
export const YOUTUBE_FREE_UNITS_PER_DAY = 10_000;
const clamp = (value: number | undefined, max: number) => Math.max(0, Math.min(Math.floor(value ?? max), max));

const PAGE_SIZE = 50;
/** `part` values requested from videos.list. */
const VIDEO_PARTS = 'snippet,contentDetails,statistics,recordingDetails,status';

/** search.list has its own daily bucket; everything else shares the unit bucket. */
const SEARCH: QuotaCost = { bucket: 'search', units: 1 };
const UNIT: QuotaCost = { bucket: 'units', units: 1 };

export class YouTubeApiConnector implements Connector {
  readonly id = 'youtube.api';
  readonly source = 'youtube' as const;
  readonly tier = 1 as const;
  readonly capabilities: readonly Capability[] = ['search_keyword', 'search_hashtag', 'account_feed'];
  readonly billing = 'free' as const;
  readonly retention: RetentionRule = {
    store: 'metadata_and_link',
    refreshWithinDays: 30,
    note: 'Embed only, never re-host. YouTube Developer Policies III.E.4: stored API data, including statistics, must be refreshed or deleted within 30 calendar days.',
  };
  readonly quotaLimits: readonly QuotaLimit[];

  private readonly apiKey: string;
  private readonly http: HttpClient;
  private readonly baseUrl: string;
  private readonly now: () => number;
  private readonly gate: QuotaGate | undefined;

  constructor(options: YouTubeApiOptions) {
    if (!options.apiKey) throw new Error('youtube.api: apiKey is required');
    this.apiKey = options.apiKey;
    this.http = options.http ?? defaultHttp;
    this.baseUrl = options.baseUrl ?? 'https://youtube.googleapis.com/youtube/v3';
    this.now = options.now ?? Date.now;
    this.gate = options.quotaGate;
    this.quotaLimits = [
      { bucket: 'search', perDay: clamp(options.searchCallsPerDay, YOUTUBE_FREE_SEARCH_CALLS_PER_DAY), resetTimeZone: 'America/Los_Angeles' },
      { bucket: 'units', perDay: clamp(options.unitsPerDay, YOUTUBE_FREE_UNITS_PER_DAY), resetTimeZone: 'America/Los_Angeles' },
    ];
  }

  estimateCost(job: CollectionJob): Money {
    const pages = Math.max(1, Math.ceil(job.maxItems / PAGE_SIZE));
    if (job.capability === 'account_feed') {
      // channels.list once, then playlistItems.list + videos.list per page.
      return { cents: 0, quota: [{ bucket: 'units', units: 1 + 2 * pages }] };
    }
    // search.list + videos.list per page.
    return { cents: 0, quota: [{ bucket: 'search', units: pages }, { bucket: 'units', units: pages }] };
  }

  async *fetch(job: CollectionJob, cursor: Cursor | undefined, ctx?: FetchContext): AsyncIterable<RawItem> {
    if (job.capability === 'account_feed') yield* this.fetchChannel(job, cursor, ctx);
    else if (job.capability === 'search_keyword' || job.capability === 'search_hashtag') yield* this.fetchSearch(job, cursor, ctx);
    else throw new ConnectorError('bad_request', `youtube.api does not support ${job.capability}`);
  }

  private async *fetchSearch(job: CollectionJob, cursor: Cursor | undefined, ctx?: FetchContext): AsyncIterable<RawItem> {
    const q = job.capability === 'search_hashtag' ? `#${job.query.replace(/^#/, '')}` : job.query;
    let pageToken: string | undefined;
    let yielded = 0;
    do {
      const search = await this.call(
        'search',
        {
          part: 'snippet',
          type: 'video',
          order: 'date',
          q,
          maxResults: String(Math.min(PAGE_SIZE, job.maxItems - yielded)),
          publishedAfter: cursor?.lastSeenAt,
          regionCode: job.region,
          relevanceLanguage: job.language,
          pageToken,
        },
        SEARCH,
        ctx,
      );
      const ids = asArray(search.items)
        .map((item) => (isRecord(item) && isRecord(item.id) ? asString(item.id.videoId) : undefined))
        .filter((id): id is string => id !== undefined);
      if (ids.length === 0) return;

      for (const video of await this.videos(ids, ctx)) {
        // publishedAfter may be inclusive and result order is not guaranteed: skip, do not stop.
        if (isKnown(video, cursor)) continue;
        yield video;
        if (++yielded >= job.maxItems) return;
      }
      pageToken = asString(search.nextPageToken);
    } while (pageToken);
  }

  private async *fetchChannel(job: CollectionJob, cursor: Cursor | undefined, ctx?: FetchContext): AsyncIterable<RawItem> {
    // A channel id starts with "UC"; anything else is treated as a handle.
    const filter = /^UC[\w-]{20,}$/.test(job.query) ? { id: job.query } : { forHandle: job.query };
    const channels = await this.call('channels', { part: 'contentDetails', ...filter }, UNIT, ctx);
    const channel = asArray(channels.items)[0];
    const uploads =
      isRecord(channel) && isRecord(channel.contentDetails) && isRecord(channel.contentDetails.relatedPlaylists)
        ? asString(channel.contentDetails.relatedPlaylists.uploads)
        : undefined;
    if (!uploads) throw new ConnectorError('not_found', 'youtube.api: channel not found or has no uploads playlist');

    let pageToken: string | undefined;
    let yielded = 0;
    do {
      const page = await this.call(
        'playlistItems',
        { part: 'contentDetails', playlistId: uploads, maxResults: String(PAGE_SIZE), pageToken },
        UNIT,
        ctx,
      );
      const fresh: string[] = [];
      for (const item of asArray(page.items)) {
        if (!isRecord(item) || !isRecord(item.contentDetails)) continue;
        const videoId = asString(item.contentDetails.videoId);
        const publishedAt = asString(item.contentDetails.videoPublishedAt);
        if (!videoId) continue;
        if (cursor?.lastSeenAt && publishedAt && publishedAt < cursor.lastSeenAt) continue;
        fresh.push(videoId);
      }
      // Playlist order is not documented, so stop only when a whole page had nothing new.
      if (fresh.length === 0) return;

      for (const video of await this.videos(fresh, ctx)) {
        if (isKnown(video, cursor)) continue;
        yield video;
        if (++yielded >= job.maxItems) return;
      }
      pageToken = asString(page.nextPageToken);
    } while (pageToken);
  }

  /** Full video resources for up to 50 ids, in the order asked, public videos only. */
  private async videos(ids: string[], ctx?: FetchContext): Promise<RawItem[]> {
    const res = await this.call('videos', { part: VIDEO_PARTS, id: ids.join(',') }, UNIT, ctx);
    const byId = new Map<string, RawItem>();
    for (const video of asArray(res.items)) {
      if (!isRecord(video)) continue;
      const id = asString(video.id);
      if (!id) continue;
      // Public content only.
      if (isRecord(video.status) && video.status.privacyStatus !== undefined && video.status.privacyStatus !== 'public') continue;
      const publishedAt = isRecord(video.snippet) ? asString(video.snippet.publishedAt) : undefined;
      byId.set(id, publishedAt ? { externalId: id, publishedAt, payload: video } : { externalId: id, payload: video });
    }
    return ids.map((id) => byId.get(id)).filter((v): v is RawItem => v !== undefined);
  }

  readonly engagementBatchSize = PAGE_SIZE;

  /** Engagement refresh: videos.list with statistics only, 1 unit per 50 videos. Counts arrive as strings. */
  async refreshEngagement(externalIds: readonly string[], ctx?: FetchContext): Promise<EngagementCounts[]> {
    const out: EngagementCounts[] = [];
    for (let i = 0; i < externalIds.length; i += PAGE_SIZE) {
      const res = await this.call('videos', { part: 'statistics', id: externalIds.slice(i, i + PAGE_SIZE).join(',') }, UNIT, ctx);
      for (const video of asArray(res.items)) {
        if (!isRecord(video)) continue;
        const id = asString(video.id);
        if (!id) continue;
        const stats = isRecord(video.statistics) ? video.statistics : {};
        const count = (v: unknown) => (typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : undefined);
        const counts: EngagementCounts = { externalId: id };
        const views = count(stats.viewCount);
        const likes = count(stats.likeCount);
        const comments = count(stats.commentCount);
        if (views !== undefined) counts.views = views;
        if (likes !== undefined) counts.likes = likes;
        if (comments !== undefined) counts.comments = comments;
        out.push(counts);
      }
    }
    return out;
  }

  async health(): Promise<HealthStatus> {
    const checkedAt = new Date(this.now()).toISOString();
    try {
      // Cheapest documented read (1 unit). An unknown id is fine: any 200 proves the key works.
      await this.call('videos', { part: 'id', id: 'health-check' }, UNIT, undefined);
      return { ok: true, checkedAt };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : 'unknown error', checkedAt };
    }
  }

  private async call(
    endpoint: 'search' | 'videos' | 'channels' | 'playlistItems',
    params: Record<string, string | undefined>,
    cost: QuotaCost,
    ctx: FetchContext | undefined,
  ): Promise<Record<string, unknown>> {
    const url = new URL(`${this.baseUrl}/${endpoint}`);
    for (const [name, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(name, value);
    url.searchParams.set('key', this.apiKey);

    // With a gate, the quota is reserved before the call and the call is not made when
    // the day's free allowance would be passed.
    if (this.gate && !this.gate.tryReserve(cost)) {
      throw new ConnectorError('quota_exhausted', `youtube.api ${endpoint}: daily free quota reached (${cost.bucket}); call not made`);
    }
    const init = ctx?.signal ? { signal: ctx.signal } : undefined;
    let result;
    try {
      result = await requestJson(this.http, url.toString(), init, `youtube.api ${endpoint}`);
    } finally {
      // Google counts the call against quota whether or not it succeeds. With a gate the
      // units were already counted when reserved, so they are not reported twice.
      ctx?.onUsage?.({ cents: 0, quota: this.gate ? [] : [cost] });
    }
    if (result.status >= 200 && result.status < 300 && isRecord(result.body)) return result.body;
    throw this.toError(endpoint, result.status, result.body);
  }

  private toError(endpoint: string, status: number, body: unknown): ConnectorError {
    // The reason strings are documented; the JSON envelope around them is not, so read it defensively.
    const error = isRecord(body) && isRecord(body.error) ? body.error : undefined;
    const first = asArray(error?.errors)[0];
    const reason = isRecord(first) ? asString(first.reason) : undefined;
    let kind = kindFromStatus(status);
    if (reason === 'quotaExceeded') kind = 'quota_exhausted';
    else if (reason === 'rateLimitExceeded') kind = 'rate_limited';
    return new ConnectorError(kind, `youtube.api ${endpoint}: HTTP ${status}${reason ? ` (${reason})` : ''}`, { status });
  }
}

function isKnown(item: RawItem, cursor: Cursor | undefined): boolean {
  if (!cursor) return false;
  if (cursor.lastSeenId && item.externalId === cursor.lastSeenId) return true;
  // Strictly older only: a different video published in the same second must not be lost.
  return Boolean(cursor.lastSeenAt && item.publishedAt && item.publishedAt < cursor.lastSeenAt);
}
