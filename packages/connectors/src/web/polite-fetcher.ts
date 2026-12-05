/**
 * The one way web connectors touch a website. It enforces the rules every direct fetch
 * must follow: identify our crawler, obey robots.txt, limit the rate per domain, never
 * get around a login, paywall or block.
 */
import robotsParser from 'robots-parser';
import { ConnectorError } from '../errors.js';
import { defaultHttp, type HttpClient } from '../http.js';
import { RateLimiters } from '../router/rate-limiter.js';

export interface PoliteFetcherOptions {
  /**
   * Full User-Agent, e.g. "AlbaniaContentHubBot/0.1 (+https://example.al/bot; bot@example.al)".
   * It must say who we are and how to reach us.
   */
  userAgent: string;
  http?: HttpClient;
  /** Per-domain limiters. Default ceiling: 6 requests a minute per domain. */
  limiters?: RateLimiters;
  now?: () => number;
  /** How long a robots.txt is reused. Default 1 hour. */
  robotsTtlMs?: number;
  /** Bodies larger than this are cut. Default 1 MB. */
  maxBodyBytes?: number;
}

export interface FetchedPage {
  url: string;
  status: number;
  contentType: string;
  body: string;
  truncated: boolean;
}

type Robots = ReturnType<typeof robotsParser>;
/** 'unreachable': robots.txt could not be read, so we do not know and must not fetch (RFC 9309). */
type RobotsRules = Robots | 'allow_all' | 'deny_all' | 'unreachable';

const MAX_REDIRECTS = 5;

export class PoliteFetcher {
  readonly userAgent: string;
  /** The product token robots.txt rules are matched against: the part before "/". */
  readonly botName: string;
  readonly limiters: RateLimiters;
  private readonly http: HttpClient;
  private readonly now: () => number;
  private readonly robotsTtlMs: number;
  private readonly maxBodyBytes: number;
  private readonly robotsCache = new Map<string, { expiresAt: number; rules: RobotsRules }>();

  constructor(options: PoliteFetcherOptions) {
    if (!/^[\w-]+\/[\w.-]+ \(.*(https?:\/\/|@).*\)$/.test(options.userAgent)) {
      throw new Error('PoliteFetcher: userAgent must look like "BotName/1.0 (+https://site/bot; contact@site)"');
    }
    this.userAgent = options.userAgent;
    this.botName = options.userAgent.split('/')[0]!;
    this.http = options.http ?? defaultHttp;
    this.now = options.now ?? Date.now;
    this.limiters = options.limiters ?? new RateLimiters({ maxPerMinute: 6, minPerMinute: 0.5, recoveryFactor: 1.05 }, this.now);
    this.robotsTtlMs = options.robotsTtlMs ?? 60 * 60_000;
    this.maxBodyBytes = options.maxBodyBytes ?? 1_000_000;
  }

  /** Throws unless `url` is a public http(s) address. Returns it parsed. */
  static publicUrl(url: string): URL {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new ConnectorError('bad_request', 'web: not a valid URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new ConnectorError('bad_request', 'web: only http and https are fetched');
    if (parsed.username || parsed.password) throw new ConnectorError('bad_request', 'web: URLs with credentials are not fetched');
    if (isPrivateHost(parsed.hostname)) throw new ConnectorError('bad_request', 'web: private and local addresses are not fetched');
    return parsed;
  }

  private async rules(origin: string, signal?: AbortSignal): Promise<RobotsRules> {
    const cached = this.robotsCache.get(origin);
    if (cached && cached.expiresAt > this.now()) return cached.rules;

    const robotsUrl = `${origin}/robots.txt`;
    let rules: RobotsRules;
    try {
      await this.limiters.for(new URL(origin).hostname).acquire();
      const res = await this.http(robotsUrl, { headers: this.headers(), ...(signal && { signal }) });
      if (res.status >= 200 && res.status < 300) rules = robotsParser(robotsUrl, await res.text());
      // No robots.txt: nothing is forbidden. Access denied to it: treat the site as closed to us.
      else if (res.status === 401 || res.status === 403) rules = 'deny_all';
      else if (res.status >= 400 && res.status < 500) rules = 'allow_all';
      // Server trouble: we may not fetch until robots.txt can be read again.
      else rules = 'unreachable';
    } catch {
      rules = 'unreachable';
    }
    // An outage is re-checked after 5 minutes, not after the full hour.
    const ttl = rules === 'unreachable' ? Math.min(this.robotsTtlMs, 5 * 60_000) : this.robotsTtlMs;
    this.robotsCache.set(origin, { expiresAt: this.now() + ttl, rules });

    if (typeof rules !== 'string') {
      // Crawl-delay is in seconds between requests.
      const delay = rules.getCrawlDelay(this.botName);
      if (delay && delay > 0) this.limiters.configure(new URL(origin).hostname, { maxPerMinute: Math.min(6, 60 / delay) });
    }
    return rules;
  }

  async isAllowed(url: string, signal?: AbortSignal): Promise<boolean> {
    const parsed = PoliteFetcher.publicUrl(url);
    const rules = await this.rules(parsed.origin, signal);
    if (rules === 'allow_all') return true;
    if (rules === 'deny_all') return false;
    // Not a refusal by the site: a fault. Reported as such so outages are visible.
    if (rules === 'unreachable') throw new ConnectorError('transient', `web: ${parsed.hostname} is unreachable (robots.txt could not be read)`);
    return rules.isAllowed(parsed.toString(), this.botName) !== false;
  }

  /** Sitemaps listed in the site's robots.txt. */
  async sitemaps(origin: string, signal?: AbortSignal): Promise<string[]> {
    const rules = await this.rules(PoliteFetcher.publicUrl(origin).origin, signal);
    return typeof rules === 'string' ? [] : rules.getSitemaps();
  }

  /** Check a URL and wait for its domain's next slot. For callers that fetch by other means (a browser). */
  async gate(url: string, signal?: AbortSignal): Promise<URL> {
    const parsed = PoliteFetcher.publicUrl(url);
    if (!(await this.isAllowed(url, signal))) throw new ConnectorError('forbidden', 'web: disallowed by robots.txt');
    await this.limiters.for(parsed.hostname).acquire();
    return parsed;
  }

  /** Report how a fetch made outside get() went, so the domain's rate adapts. */
  feedback(hostname: string, status: number): void {
    if (status === 429 || status === 403) this.limiters.for(hostname).penalize();
    else if (status >= 200 && status < 400) this.limiters.for(hostname).onSuccess();
  }

  /**
   * GET a page. Redirects are followed by hand so that every hop is checked against the
   * address rules and that host's robots.txt. A 401, 402, 403 or 429 is final: we do
   * not retry around a login, a paywall or a block.
   */
  async get(url: string, signal?: AbortSignal): Promise<FetchedPage> {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const parsed = await this.gate(current, signal);
      let res;
      try {
        res = await this.http(parsed.toString(), { headers: this.headers(), redirect: 'manual', ...(signal && { signal }) });
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') throw new ConnectorError('aborted', 'web: aborted');
        throw new ConnectorError('transient', `web: could not reach ${parsed.hostname}`);
      }
      this.feedback(parsed.hostname, res.status);

      if (res.status >= 300 && res.status < 400) {
        const location = res.header?.('location');
        if (!location) throw new ConnectorError('transient', `web: redirect without a location from ${parsed.hostname}`);
        current = new URL(location, parsed).toString();
        continue;
      }
      if (res.status === 429) throw new ConnectorError('rate_limited', `web: ${parsed.hostname} answered 429`, { status: 429 });
      if (res.status === 401 || res.status === 402 || res.status === 403) {
        throw new ConnectorError('forbidden', `web: ${parsed.hostname} answered ${res.status}`, { status: res.status });
      }
      if (res.status === 404 || res.status === 410) throw new ConnectorError('not_found', `web: ${parsed.hostname} answered ${res.status}`, { status: res.status });
      if (res.status >= 500) throw new ConnectorError('transient', `web: ${parsed.hostname} answered ${res.status}`, { status: res.status });
      if (res.status >= 400) throw new ConnectorError('bad_request', `web: ${parsed.hostname} answered ${res.status}`, { status: res.status });

      const declared = Number(res.header?.('content-length') ?? '0');
      if (declared > this.maxBodyBytes * 4) throw new ConnectorError('bad_request', `web: response from ${parsed.hostname} is too large`);
      const text = await res.text();
      const truncated = text.length > this.maxBodyBytes;
      return {
        url: parsed.toString(),
        status: res.status,
        contentType: (res.header?.('content-type') ?? '').split(';')[0]!.trim().toLowerCase(),
        body: truncated ? text.slice(0, this.maxBodyBytes) : text,
        truncated,
      };
    }
    throw new ConnectorError('bad_request', 'web: too many redirects');
  }

  private headers(): Record<string, string> {
    return { 'User-Agent': this.userAgent, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.5' };
  }
}

/** Literal private, loopback and link-local hosts. DNS names that resolve to such addresses are not caught here. */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  if (host.includes(':')) {
    return host === '::1' || host === '::' || /^f[cd]/.test(host) || /^fe[89ab]/.test(host) || host.startsWith('::ffff:');
  }
  return false;
}
