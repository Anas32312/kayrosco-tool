/** Test doubles for the router and for code that uses connectors. Not used at runtime. */
import { createSpendPolicy, type ConnectorTier, type Source, type SpendPolicy } from '@hub/core';
import { ConnectorError, type ConnectorErrorKind } from '../errors.js';
import type { HttpClient, HttpRequest } from '../http.js';
import type { Capability, CollectionJob, Connector, Cursor, FetchContext, HealthStatus, Money, QuotaLimit, RawItem, RetentionRule } from '../types.js';

/** PAID_SERVICES_ENABLED=true, for tests of paid behaviour. Tests never reach a real provider. */
export const PAID_ON: SpendPolicy = createSpendPolicy({ paidServicesEnabled: true });

/** What a FakeConnector does on one call to fetch(). */
export type FakeBehaviour =
  | { items: RawItem[]; cost?: Money }
  | { fail: ConnectorErrorKind; afterItems?: RawItem[]; cost?: Money };

export interface FakeConnectorOptions {
  id: string;
  source?: Source;
  tier?: ConnectorTier;
  capabilities?: Capability[];
  /** Default: free. */
  billing?: 'free' | 'paid';
  estimate?: Money;
  quotaLimits?: QuotaLimit[];
  /** Consumed one per call; the last one repeats. Default: succeed with no items. */
  script?: FakeBehaviour[];
}

export class FakeConnector implements Connector {
  readonly id: string;
  readonly source: Source;
  readonly tier: ConnectorTier;
  readonly capabilities: readonly Capability[];
  readonly billing: 'free' | 'paid';
  readonly retention: RetentionRule = { store: 'metadata_and_link', note: 'fake' };
  readonly quotaLimits?: readonly QuotaLimit[];
  /** Every fetch() call, in order. */
  readonly calls: { job: CollectionJob; cursor: Cursor | undefined }[] = [];
  private readonly estimate: Money;
  private readonly script: FakeBehaviour[];

  constructor(options: FakeConnectorOptions) {
    this.id = options.id;
    this.source = options.source ?? 'tiktok';
    this.tier = options.tier ?? 2;
    this.capabilities = options.capabilities ?? ['search_hashtag'];
    this.billing = options.billing ?? 'free';
    this.estimate = options.estimate ?? { cents: 0, quota: [] };
    this.script = options.script ?? [{ items: [] }];
    if (options.quotaLimits) this.quotaLimits = options.quotaLimits;
  }

  estimateCost(): Money {
    return this.estimate;
  }

  async *fetch(job: CollectionJob, cursor: Cursor | undefined, ctx?: FetchContext): AsyncIterable<RawItem> {
    const step = this.script[Math.min(this.calls.length, this.script.length - 1)]!;
    this.calls.push({ job, cursor });
    if (step.cost) ctx?.onUsage?.(step.cost);
    if ('fail' in step) {
      for (const item of step.afterItems ?? []) yield item;
      const status = step.fail === 'rate_limited' ? 429 : step.fail === 'forbidden' ? 403 : 500;
      throw new ConnectorError(step.fail, `fake ${step.fail}`, { status });
    }
    for (const item of step.items) yield item;
  }

  async health(): Promise<HealthStatus> {
    return { ok: true, checkedAt: new Date(0).toISOString() };
  }
}

export function fakeItem(id: string, publishedAt?: string): RawItem {
  return publishedAt ? { externalId: id, publishedAt, payload: { id } } : { externalId: id, payload: { id } };
}

/** A clock and a sleep that advances it, so time-based logic runs instantly in tests. */
export function fakeClock(start = Date.UTC(2026, 6, 15, 12)) {
  let now = start;
  const sleeps: number[] = [];
  return {
    now: () => now,
    advance: (ms: number) => void (now += ms),
    sleep: async (ms: number) => {
      sleeps.push(ms);
      now += ms;
    },
    /** Every sleep requested, in order. */
    sleeps,
  };
}

export interface RecordedRequest {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  redirect: 'follow' | 'manual';
}

/** A string body is sent as is (HTML, XML); anything else as JSON. */
export type FakeRoute = (req: RecordedRequest) => { status?: number; body: unknown; headers?: Record<string, string> } | undefined;

/** An HttpClient that answers from handlers and records what was asked. No network. */
export function fakeHttp(routes: FakeRoute[]): { http: HttpClient; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const http: HttpClient = async (url: string, init?: HttpRequest) => {
    const req: RecordedRequest = {
      url: new URL(url),
      method: init?.method ?? 'GET',
      headers: init?.headers ?? {},
      body: init?.body ? JSON.parse(init.body) : undefined,
      redirect: init?.redirect ?? 'follow',
    };
    requests.push(req);
    for (const route of routes) {
      const hit = route(req);
      if (hit) {
        const headers = Object.fromEntries(Object.entries(hit.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
        return {
          status: hit.status ?? 200,
          text: async () => (typeof hit.body === 'string' ? hit.body : JSON.stringify(hit.body)),
          header: (name: string) => headers[name.toLowerCase()] ?? null,
        };
      }
    }
    throw new Error(`fakeHttp: no route for ${req.method} ${req.url.pathname}`);
  };
  return { http, requests };
}
