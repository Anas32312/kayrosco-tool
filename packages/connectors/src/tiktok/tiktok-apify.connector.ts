/**
 * tiktok.apify: public TikTok videos through an Apify actor (paid provider, tier 2).
 * We never open TikTok ourselves. Endpoints and fields are listed in ./README.md with
 * the doc page each was checked against.
 */
import { PaidServiceRefusedError, ZERO_SPEND, type SpendPolicy } from '@hub/core';
import { ConnectorError, kindFromStatus } from '../errors.js';
import { asArray, asString, defaultHttp, isRecord, requestJson, type HttpClient, type HttpRequest } from '../http.js';
import type { Capability, CollectionJob, Connector, Cursor, FetchContext, HealthStatus, Money, RawItem, RetentionRule } from '../types.js';

export interface TikTokApifyOptions {
  /** From the environment (APIFY_TOKEN). Sent as a Bearer header, never in the URL. */
  token: string;
  /** "owner~actor-name". The provider is an open decision; this is the one that was checked. */
  actorId?: string;
  /**
   * USD per 1,000 results, used for estimates and as the fallback when a run does not
   * report its cost. The actor's listing says "from $1.70 / 1,000 results".
   */
  usdPerThousandResults?: number;
  /** Apify is a paid service. Default: refuse every call (PAID_SERVICES_ENABLED=false). */
  spend?: SpendPolicy;
  /** Give up on a run after this long and abort it. */
  maxWaitMs?: number;
  http?: HttpClient;
  baseUrl?: string;
  now?: () => number;
}

const DEFAULT_ACTOR = 'clockworks~tiktok-scraper';
/** Statuses that mean "still going". Anything else is treated as finished. */
const IN_PROGRESS = new Set(['READY', 'RUNNING', 'TIMING-OUT', 'ABORTING']);
/** The API waits at most 60 seconds per call for a run to finish. */
const WAIT_FOR_FINISH_SECONDS = 60;
const DATASET_PAGE = 200;

export class TikTokApifyConnector implements Connector {
  readonly id = 'tiktok.apify';
  readonly source = 'tiktok' as const;
  readonly tier = 2 as const;
  readonly capabilities: readonly Capability[] = ['search_hashtag', 'search_keyword', 'account_feed'];
  readonly billing = 'paid' as const;
  readonly retention: RetentionRule = {
    store: 'metadata_and_link',
    maxAgeMonths: 24,
    note: 'Store metadata and the link; show with the official TikTok embed; credit the creator. Never download or re-host the video.',
  };

  private readonly spend: SpendPolicy;
  private readonly token: string;
  private readonly actorId: string;
  private readonly usdPerThousand: number;
  private readonly maxWaitMs: number;
  private readonly http: HttpClient;
  private readonly baseUrl: string;
  private readonly now: () => number;

  constructor(options: TikTokApifyOptions) {
    if (!options.token) throw new Error('tiktok.apify: token is required');
    this.token = options.token;
    this.spend = options.spend ?? ZERO_SPEND;
    this.actorId = options.actorId ?? DEFAULT_ACTOR;
    this.usdPerThousand = options.usdPerThousandResults ?? 1.7;
    this.maxWaitMs = options.maxWaitMs ?? 10 * 60_000;
    this.http = options.http ?? defaultHttp;
    this.baseUrl = options.baseUrl ?? 'https://api.apify.com/v2';
    this.now = options.now ?? Date.now;
  }

  private centsFor(results: number): number {
    return (results * this.usdPerThousand) / 10;
  }

  estimateCost(job: CollectionJob): Money {
    return { cents: this.centsFor(job.maxItems), quota: [] };
  }

  /** Actor input. Every download option is off: we link and embed, never re-host. */
  private input(job: CollectionJob): Record<string, unknown> {
    const base = {
      resultsPerPage: job.maxItems,
      shouldDownloadVideos: false,
      shouldDownloadCovers: false,
      shouldDownloadSlideshowImages: false,
      shouldDownloadAvatars: false,
      shouldDownloadMusicCovers: false,
    };
    if (job.capability === 'search_hashtag') return { ...base, hashtags: [job.query.replace(/^#/, '')] };
    if (job.capability === 'search_keyword') return { ...base, searchQueries: [job.query] };
    if (job.capability === 'account_feed') return { ...base, profiles: [job.query.replace(/^@/, '')], excludePinnedPosts: true };
    throw new ConnectorError('bad_request', `tiktok.apify does not support ${job.capability}`);
  }

  async *fetch(job: CollectionJob, cursor: Cursor | undefined, ctx?: FetchContext): AsyncIterable<RawItem> {
    const input = this.input(job);
    // Hard ceiling on what one run may charge: the estimate plus half, never less than 10 cents.
    const maxChargeUsd = Math.max(0.1, (this.centsFor(job.maxItems) * 1.5) / 100);
    const start = await this.call(
      'POST',
      `actors/${this.actorId}/runs?maxItems=${job.maxItems}&maxTotalChargeUsd=${maxChargeUsd.toFixed(2)}&waitForFinish=${WAIT_FOR_FINISH_SECONDS}`,
      input,
      ctx,
    );
    let run = runOf(start);
    const runId = run.id;
    if (!runId) throw new ConnectorError('transient', 'tiktok.apify: run was not created');

    let reported = false;
    const report = (items: number) => {
      if (reported) return;
      reported = true;
      // Prefer what Apify says the run cost; fall back to the listed price per result.
      const cents = run.usageTotalUsd !== undefined ? run.usageTotalUsd * 100 : this.centsFor(items);
      ctx?.onUsage?.({ cents, quota: [] });
    };

    try {
      const deadline = this.now() + this.maxWaitMs;
      while (IN_PROGRESS.has(run.status)) {
        if (ctx?.signal?.aborted || this.now() >= deadline) {
          await this.abort(runId);
          throw new ConnectorError(ctx?.signal?.aborted ? 'aborted' : 'transient', 'tiktok.apify: run did not finish in time; aborted');
        }
        run = runOf(await this.call('GET', `actor-runs/${runId}?waitForFinish=${WAIT_FOR_FINISH_SECONDS}`, undefined, ctx));
      }
      if (run.status !== 'SUCCEEDED') {
        throw new ConnectorError('transient', `tiktok.apify: run ended with status ${run.status || 'unknown'}`);
      }
      if (!run.datasetId) throw new ConnectorError('transient', 'tiktok.apify: run has no dataset');

      let yielded = 0;
      let seen = 0;
      for (let offset = 0; ; offset += DATASET_PAGE) {
        const page = asArray(await this.callRaw('GET', `datasets/${run.datasetId}/items?clean=true&offset=${offset}&limit=${DATASET_PAGE}`, undefined, ctx));
        seen += page.length;
        for (const raw of page) {
          const item = toRawItem(raw);
          if (!item || isKnown(item, cursor)) continue;
          yield item;
          if (++yielded >= job.maxItems) {
            report(seen);
            return;
          }
        }
        if (page.length < DATASET_PAGE) break;
      }
      report(seen);
    } finally {
      // A run that started costs money even when we fail or the caller stops early.
      report(0);
    }
  }

  async health(): Promise<HealthStatus> {
    const checkedAt = new Date(this.now()).toISOString();
    try {
      // Reading the actor's metadata is free and proves the token and the actor id.
      await this.call('GET', `actors/${this.actorId}`, undefined, undefined);
      return { ok: true, checkedAt };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : 'unknown error', checkedAt };
    }
  }

  private async abort(runId: string): Promise<void> {
    await this.callRaw('POST', `actor-runs/${runId}/abort`, undefined, undefined).catch(() => undefined);
  }

  /** A call whose JSON body is `{ data: {...} }`. */
  private async call(method: 'GET' | 'POST', path: string, body: unknown, ctx: FetchContext | undefined): Promise<Record<string, unknown>> {
    const json = await this.callRaw(method, path, body, ctx);
    return isRecord(json) && isRecord(json.data) ? json.data : {};
  }

  private async callRaw(method: 'GET' | 'POST', path: string, body: unknown, ctx: FetchContext | undefined): Promise<unknown> {
    const label = `tiktok.apify ${method} ${path.split('?')[0]!.replace(/[A-Za-z0-9]{12,}/g, ':id')}`;
    // Before anything leaves this process: Apify is a paid service.
    try {
      this.spend.check(label);
    } catch (err) {
      if (err instanceof PaidServiceRefusedError) throw new ConnectorError('paid_disabled', err.message, { cause: err });
      throw err;
    }
    const init: HttpRequest = {
      method,
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      ...(ctx?.signal && { signal: ctx.signal }),
    };
    const result = await requestJson(this.http, `${this.baseUrl}/${path}`, init, label);
    if (result.status >= 200 && result.status < 300) return result.body;
    const error = isRecord(result.body) && isRecord(result.body.error) ? result.body.error : undefined;
    const type = asString(error?.type);
    // 402 is Apify's "account limit exceeded" (out of credit or memory): not worth retrying.
    const kind = type === 'rate-limit-exceeded' ? 'rate_limited' : result.status === 402 ? 'quota_exhausted' : kindFromStatus(result.status);
    throw new ConnectorError(kind, `${label}: HTTP ${result.status}${type ? ` (${type})` : ''}`, { status: result.status });
  }
}

interface RunView {
  id: string | undefined;
  status: string;
  datasetId: string | undefined;
  usageTotalUsd: number | undefined;
}

function runOf(data: Record<string, unknown>): RunView {
  return {
    id: asString(data.id),
    status: asString(data.status) ?? '',
    datasetId: asString(data.defaultDatasetId),
    usageTotalUsd: typeof data.usageTotalUsd === 'number' ? data.usageTotalUsd : undefined,
  };
}

/** A dataset row becomes an item only if it is a public video with an id. Error rows are skipped. */
function toRawItem(raw: unknown): RawItem | undefined {
  if (!isRecord(raw) || raw.error !== undefined || raw.errorCode !== undefined) return undefined;
  const id = typeof raw.id === 'string' ? raw.id : typeof raw.id === 'number' ? String(raw.id) : undefined;
  if (!id) return undefined;
  // Public content only.
  if (isRecord(raw.authorMeta) && raw.authorMeta.privateAccount === true) return undefined;
  const publishedAt = asString(raw.createTimeISO);
  return publishedAt ? { externalId: id, publishedAt, payload: raw } : { externalId: id, payload: raw };
}

function isKnown(item: RawItem, cursor: Cursor | undefined): boolean {
  if (!cursor) return false;
  if (cursor.lastSeenId && item.externalId === cursor.lastSeenId) return true;
  return Boolean(cursor.lastSeenAt && item.publishedAt && item.publishedAt < cursor.lastSeenAt);
}
