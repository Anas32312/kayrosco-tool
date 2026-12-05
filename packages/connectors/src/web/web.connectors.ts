/**
 * web.http and web.playwright: blogs, news and local tourism sites (tier 3, direct
 * fetch). Allowed only for the open web; the router's policy forbids tier 3 for
 * YouTube, Google, Meta and TikTok. Rules are in ./README.md.
 */
import { ConnectorError, toConnectorError } from '../errors.js';
import type { Capability, CollectionJob, Connector, Cursor, FetchContext, HealthStatus, Money, RawItem, RetentionRule } from '../types.js';
import { NO_COST } from '../types.js';
import { discoverArticles, visibleTextLength, type ArticleRef } from './discovery.js';
import { PoliteFetcher } from './polite-fetcher.js';

/** What a web connector yields for one article. */
export interface WebPagePayload {
  url: string;
  title?: string;
  html: string;
  truncated: boolean;
  discoveredVia: 'feed' | 'sitemap';
  fetchedWith: 'http' | 'browser';
  fetchedAt: string;
}

/** Renders a page in a real browser. Implemented with Playwright in the worker. */
export interface PageRenderer {
  render(url: string, options: { userAgent: string; timeoutMs: number; signal?: AbortSignal }): Promise<{ status: number; html: string; finalUrl: string }>;
}

const RETENTION: RetentionRule = {
  store: 'summary_and_link',
  maxAgeMonths: 24,
  note: 'Respect robots.txt and site terms. Keep our own summary and the link, not a full copy of the article.',
};

/** Pages with less visible text than this probably need JavaScript to show their content. */
const THIN_PAGE_CHARS = 200;
const MAX_BODY = 1_000_000;

abstract class WebConnector implements Connector {
  abstract readonly id: string;
  readonly source = 'web' as const;
  readonly tier = 3 as const;
  readonly capabilities: readonly Capability[] = ['site_articles'];
  readonly billing = 'free' as const;
  readonly retention = RETENTION;

  constructor(
    protected readonly fetcher: PoliteFetcher,
    protected readonly now: () => number = Date.now,
  ) {}

  estimateCost(): Money {
    return NO_COST;
  }

  /** One circuit and one rate limit per website, not one for the whole web. */
  scopeKey(job: CollectionJob): string {
    try {
      return `${this.id}:${new URL(job.query).hostname.toLowerCase()}`;
    } catch {
      return this.id;
    }
  }

  async health(): Promise<HealthStatus> {
    // There is no single endpoint to probe; each site has its own circuit.
    return { ok: true, checkedAt: new Date(this.now()).toISOString() };
  }

  protected abstract page(ref: ArticleRef, ctx: FetchContext | undefined): Promise<WebPagePayload>;

  async *fetch(job: CollectionJob, cursor: Cursor | undefined, ctx?: FetchContext): AsyncIterable<RawItem> {
    if (job.capability !== 'site_articles') throw new ConnectorError('bad_request', `${this.id} does not support ${job.capability}`);
    PoliteFetcher.publicUrl(job.query);

    let refs: ArticleRef[];
    try {
      refs = await discoverArticles(this.fetcher, job.query, ctx?.signal);
    } catch (err) {
      const error = toConnectorError(err);
      // The site says no (robots.txt, login, paywall, block). That is an answer, not a
      // fault: collect nothing and do not look for another way in.
      if (error.kind === 'forbidden') return;
      throw error;
    }

    // Incremental: only entries dated after the cursor. Undated entries (some sitemaps)
    // are taken on the first run only; without a date they cannot be told apart later.
    const fresh = refs.filter((r) => (r.publishedAt ? !cursor?.lastSeenAt || r.publishedAt > cursor.lastSeenAt : !cursor?.lastSeenAt));
    fresh.sort((a, b) => (b.publishedAt ?? '').localeCompare(a.publishedAt ?? ''));
    const seen = new Set<string>();
    const wanted = fresh.filter((r) => !seen.has(r.url) && seen.add(r.url)).slice(0, job.maxItems);

    let delivered = 0;
    let failed: ConnectorError | undefined;
    for (const ref of wanted) {
      let payload: WebPagePayload;
      try {
        payload = await this.page(ref, ctx);
      } catch (err) {
        const error = toConnectorError(err);
        if (error.kind === 'aborted') throw error;
        // One page that is gone or closed to us does not stop the others.
        if (error.kind === 'forbidden' || error.kind === 'not_found' || error.kind === 'bad_request') continue;
        failed = error;
        break;
      }
      delivered++;
      yield ref.publishedAt ? { externalId: payload.url, publishedAt: ref.publishedAt, payload } : { externalId: payload.url, payload };
    }
    if (failed) throw failed;
    this.afterRun(wanted.length, delivered);
  }

  protected afterRun(_wanted: number, _delivered: number): void {}
}

/** Plain HTTP fetch. Cheapest; fails over to web.playwright when pages need JavaScript. */
export class WebHttpConnector extends WebConnector {
  readonly id = 'web.http';
  private thin = 0;
  private pages = 0;

  protected async page(ref: ArticleRef, ctx: FetchContext | undefined): Promise<WebPagePayload> {
    const res = await this.fetcher.get(ref.url, ctx?.signal);
    if (res.contentType && !/html|xml/.test(res.contentType)) throw new ConnectorError('bad_request', 'web.http: not an HTML page');
    this.pages++;
    if (visibleTextLength(res.body) < THIN_PAGE_CHARS) this.thin++;
    return {
      url: res.url,
      ...(ref.title && { title: ref.title }),
      html: res.body,
      truncated: res.truncated,
      discoveredVia: ref.via,
      fetchedWith: 'http',
      fetchedAt: new Date(this.now()).toISOString(),
    };
  }

  override async *fetch(job: CollectionJob, cursor: Cursor | undefined, ctx?: FetchContext): AsyncIterable<RawItem> {
    this.thin = 0;
    this.pages = 0;
    // Hold items back until we know the pages have real content.
    const items: RawItem[] = [];
    for await (const item of super.fetch(job, cursor, ctx)) items.push(item);
    if (this.pages > 0 && this.thin === this.pages) {
      // Nothing readable without JavaScript: fail so the router falls back to the browser.
      throw new ConnectorError('bad_request', 'web.http: pages have no readable text without JavaScript');
    }
    yield* items;
  }
}

export interface WebPlaywrightOptions {
  fetcher: PoliteFetcher;
  renderer: PageRenderer;
  timeoutMs?: number;
  now?: () => number;
}

/** Renders pages in Chromium for sites that build their content with JavaScript. */
export class WebPlaywrightConnector extends WebConnector {
  readonly id = 'web.playwright';
  private readonly renderer: PageRenderer;
  private readonly timeoutMs: number;

  constructor(options: WebPlaywrightOptions) {
    super(options.fetcher, options.now);
    this.renderer = options.renderer;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  protected async page(ref: ArticleRef, ctx: FetchContext | undefined): Promise<WebPagePayload> {
    // Same gate as plain HTTP: address rules, robots.txt, the domain's rate limit.
    const url = await this.fetcher.gate(ref.url, ctx?.signal);
    let rendered;
    try {
      rendered = await this.renderer.render(url.toString(), {
        userAgent: this.fetcher.userAgent,
        timeoutMs: this.timeoutMs,
        ...(ctx?.signal && { signal: ctx.signal }),
      });
    } catch (err) {
      if (err instanceof ConnectorError) throw err;
      throw new ConnectorError('transient', `web.playwright: could not render a page on ${url.hostname}`);
    }
    this.fetcher.feedback(url.hostname, rendered.status);
    if (rendered.status === 429) throw new ConnectorError('rate_limited', `web.playwright: ${url.hostname} answered 429`, { status: 429 });
    if ([401, 402, 403].includes(rendered.status)) throw new ConnectorError('forbidden', `web.playwright: ${url.hostname} answered ${rendered.status}`, { status: rendered.status });
    if (rendered.status === 404 || rendered.status === 410) throw new ConnectorError('not_found', `web.playwright: ${url.hostname} answered ${rendered.status}`);
    if (rendered.status >= 500) throw new ConnectorError('transient', `web.playwright: ${url.hostname} answered ${rendered.status}`);
    // The browser may have been redirected: the page we ended on must be allowed too.
    if (rendered.finalUrl !== url.toString() && !(await this.fetcher.isAllowed(rendered.finalUrl, ctx?.signal))) {
      throw new ConnectorError('forbidden', 'web.playwright: redirected to a page robots.txt disallows');
    }
    const truncated = rendered.html.length > MAX_BODY;
    return {
      url: rendered.finalUrl,
      ...(ref.title && { title: ref.title }),
      html: truncated ? rendered.html.slice(0, MAX_BODY) : rendered.html,
      truncated,
      discoveredVia: ref.via,
      fetchedWith: 'browser',
      fetchedAt: new Date(this.now()).toISOString(),
    };
  }
}
