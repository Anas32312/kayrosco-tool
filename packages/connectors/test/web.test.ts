import { describe, expect, it } from 'vitest';
import {
  ConnectorError,
  PoliteFetcher,
  RateLimiters,
  SmartRouter,
  WebHttpConnector,
  WebPlaywrightConnector,
  feedLinks,
  isPrivateHost,
  parseFeed,
  parseSitemap,
  visibleTextLength,
  withoutListings,
  type CollectionJob,
  type Cursor,
  type PageRenderer,
  type RawItem,
  type WebPagePayload,
} from '../src/index.js';
import { fakeClock, fakeHttp, type FakeRoute } from '../src/testing/index.js';

const UA = 'AlbaniaContentHubBot/0.1 (+https://hub.example/bot; bot@hub.example)';
const SITE = 'https://blog.example.al';
const job: CollectionJob = { tenantId: 't', source: 'web', capability: 'site_articles', query: `${SITE}/`, maxItems: 10 };

const article = (title: string) =>
  `<html><head><title>${title}</title></head><body><article><h1>${title}</h1><p>${'Ksamil has clear water and small islands you can swim to. '.repeat(8)}</p></article></body></html>`;
const jsShell = '<html><head><script>window.__APP__={}</script></head><body><div id="root"></div><script src="/app.js"></script></body></html>';

const RSS = `<?xml version="1.0"?><rss version="2.0"><channel><title>Blog</title>
<item><title>Ksamil in June</title><link>${SITE}/ksamil-in-june</link><pubDate>Wed, 03 Jun 2026 08:00:00 GMT</pubDate></item>
<item><title>Theth hike</title><link>${SITE}/theth-hike</link><pubDate>Mon, 01 Jun 2026 08:00:00 GMT</pubDate></item>
<item><title>Elsewhere</title><link>https://other-site.example/post</link><pubDate>Tue, 02 Jun 2026 08:00:00 GMT</pubDate></item>
</channel></rss>`;

const html = (body: string, status = 200) => ({ status, body, headers: { 'content-type': 'text/html; charset=utf-8' } });
const xmlRes = (body: string) => ({ body, headers: { 'content-type': 'application/xml' } });

/** A blog with robots.txt, a feed advertised on the home page, and two articles. */
function blog(overrides: Record<string, ReturnType<FakeRoute>> = {}): FakeRoute[] {
  const pages: Record<string, ReturnType<FakeRoute>> = {
    '/robots.txt': { body: 'User-agent: *\nDisallow: /private/\n' },
    '/': html(`<html><head><link rel="alternate" type="application/rss+xml" href="/feed.xml"></head><body>${'Welcome. '.repeat(40)}</body></html>`),
    '/feed.xml': xmlRes(RSS),
    '/ksamil-in-june': html(article('Ksamil in June')),
    '/theth-hike': html(article('Theth hike')),
    ...overrides,
  };
  return [(req) => (req.url.origin === SITE ? (pages[req.url.pathname] ?? { status: 404, body: 'not found' }) : undefined)];
}

function setup(routes: FakeRoute[]) {
  const clock = fakeClock();
  const { http, requests } = fakeHttp(routes);
  const limiters = new RateLimiters({ maxPerMinute: 6, minPerMinute: 0.5, recoveryFactor: 1.05 }, clock.now, clock.sleep);
  const fetcher = new PoliteFetcher({ userAgent: UA, http, limiters, now: clock.now });
  return { fetcher, requests, clock, limiters };
}

async function collect(connector: { fetch: WebHttpConnector['fetch'] }, j: CollectionJob = job, cursor?: Cursor) {
  const items: RawItem[] = [];
  for await (const item of connector.fetch(j, cursor)) items.push(item);
  return items;
}
const paths = (requests: { url: URL }[]) => requests.map((r) => r.url.pathname);

describe('PoliteFetcher', () => {
  it('requires a User-Agent that says who we are and how to reach us', () => {
    expect(() => new PoliteFetcher({ userAgent: 'Mozilla/5.0' })).toThrow(/userAgent/);
    expect(() => new PoliteFetcher({ userAgent: 'curl/8' })).toThrow();
    expect(new PoliteFetcher({ userAgent: UA }).botName).toBe('AlbaniaContentHubBot');
  });

  it('sends that User-Agent on every request, robots.txt included', async () => {
    const { fetcher, requests } = setup(blog());
    await fetcher.get(`${SITE}/ksamil-in-june`);
    expect(paths(requests)).toEqual(['/robots.txt', '/ksamil-in-june']);
    expect(requests.every((r) => r.headers['User-Agent'] === UA)).toBe(true);
  });

  it('obeys robots.txt: a disallowed path is never requested', async () => {
    const { fetcher, requests } = setup(blog());
    await expect(fetcher.get(`${SITE}/private/report`)).rejects.toMatchObject({ kind: 'forbidden' });
    expect(paths(requests)).toEqual(['/robots.txt']);
  });

  it('honours rules addressed to our bot by name', async () => {
    const { fetcher } = setup(blog({ '/robots.txt': { body: 'User-agent: AlbaniaContentHubBot\nDisallow: /\n\nUser-agent: *\nAllow: /\n' } }));
    expect(await fetcher.isAllowed(`${SITE}/ksamil-in-june`)).toBe(false);
  });

  it('no robots.txt means allowed; a refused one means closed; an erroring one means unreachable, and nothing is fetched', async () => {
    expect(await setup(blog({ '/robots.txt': { status: 404, body: '' } })).fetcher.isAllowed(`${SITE}/x`)).toBe(true);
    expect(await setup(blog({ '/robots.txt': { status: 403, body: '' } })).fetcher.isAllowed(`${SITE}/x`)).toBe(false);
    const down = setup(blog({ '/robots.txt': { status: 503, body: '' } }));
    await expect(down.fetcher.get(`${SITE}/ksamil-in-june`)).rejects.toMatchObject({ kind: 'transient' });
    expect(paths(down.requests)).toEqual(['/robots.txt']);
  });

  it('fetches robots.txt once per hour per site', async () => {
    const { fetcher, requests, clock } = setup(blog());
    await fetcher.get(`${SITE}/ksamil-in-june`);
    await fetcher.get(`${SITE}/theth-hike`);
    expect(paths(requests).filter((p) => p === '/robots.txt')).toHaveLength(1);
    clock.advance(61 * 60_000);
    await fetcher.get(`${SITE}/theth-hike`);
    expect(paths(requests).filter((p) => p === '/robots.txt')).toHaveLength(2);
  });

  it('limits the rate per domain: 6 a minute by default, slower when robots.txt asks', async () => {
    const a = setup(blog());
    await a.fetcher.get(`${SITE}/ksamil-in-june`);
    await a.fetcher.get(`${SITE}/theth-hike`);
    expect(a.clock.sleeps.at(-1)).toBe(10_000);

    const b = setup(blog({ '/robots.txt': { body: 'User-agent: *\nCrawl-delay: 30\n' } }));
    await b.fetcher.get(`${SITE}/ksamil-in-june`);
    await b.fetcher.get(`${SITE}/theth-hike`);
    expect(b.clock.sleeps.at(-1)).toBe(30_000);
  });

  it('halves the domain rate on 429 and on 403, and does not retry', async () => {
    for (const status of [429, 403]) {
      const { fetcher, requests, limiters } = setup(blog({ '/ksamil-in-june': html('blocked', status) }));
      await expect(fetcher.get(`${SITE}/ksamil-in-june`)).rejects.toBeInstanceOf(ConnectorError);
      expect(limiters.for('blog.example.al').perMinute).toBe(3);
      expect(paths(requests).filter((p) => p === '/ksamil-in-june')).toHaveLength(1);
    }
  });

  it('treats a login wall or paywall as final', async () => {
    for (const status of [401, 402]) {
      const { fetcher } = setup(blog({ '/ksamil-in-june': html('pay', status) }));
      await expect(fetcher.get(`${SITE}/ksamil-in-june`)).rejects.toMatchObject({ kind: 'forbidden', status });
    }
  });

  it('follows redirects by hand and checks robots.txt at every hop', async () => {
    const ok = setup(blog({ '/old': { status: 301, body: '', headers: { location: '/ksamil-in-june' } } }));
    const page = await ok.fetcher.get(`${SITE}/old`);
    expect(page.url).toBe(`${SITE}/ksamil-in-june`);
    expect(ok.requests.every((r) => r.redirect === 'manual' || r.url.pathname === '/robots.txt')).toBe(true);

    const blocked = setup(blog({ '/old': { status: 302, body: '', headers: { location: '/private/x' } } }));
    await expect(blocked.fetcher.get(`${SITE}/old`)).rejects.toMatchObject({ kind: 'forbidden' });
    expect(paths(blocked.requests)).not.toContain('/private/x');
  });

  it('refuses a redirect to a private address', async () => {
    const { fetcher, requests } = setup(blog({ '/old': { status: 302, body: '', headers: { location: 'http://169.254.169.254/latest/meta-data' } } }));
    await expect(fetcher.get(`${SITE}/old`)).rejects.toMatchObject({ kind: 'bad_request' });
    expect(requests.some((r) => r.url.hostname === '169.254.169.254')).toBe(false);
  });

  it('refuses local, private and non-http addresses, and URLs with credentials', () => {
    for (const bad of ['http://localhost/x', 'http://127.0.0.1/', 'http://10.0.0.5/', 'http://192.168.1.1/', 'http://172.20.0.1/', 'http://[::1]/', 'http://db.internal/', 'file:///etc/passwd', 'ftp://example.com/', 'https://user:pass@example.com/', 'not a url']) {
      expect(() => PoliteFetcher.publicUrl(bad), bad).toThrow(ConnectorError);
    }
    expect(PoliteFetcher.publicUrl('https://example.al/x').hostname).toBe('example.al');
    expect(isPrivateHost('172.32.0.1')).toBe(false);
  });

  it('cuts oversized bodies', async () => {
    const { http } = fakeHttp(blog({ '/big': html('x'.repeat(5_000)) }));
    const fetcher = new PoliteFetcher({ userAgent: UA, http, maxBodyBytes: 1_000, limiters: new RateLimiters(undefined, () => 0, async () => {}) });
    const page = await fetcher.get(`${SITE}/big`);
    expect(page.truncated).toBe(true);
    expect(page.body).toHaveLength(1_000);
  });
});

describe('discovery parsing', () => {
  it('reads RSS and Atom, resolving relative links', () => {
    expect(parseFeed(RSS, SITE)!.map((r) => [r.url, r.publishedAt, r.title])).toEqual([
      [`${SITE}/ksamil-in-june`, '2026-06-03T08:00:00.000Z', 'Ksamil in June'],
      [`${SITE}/theth-hike`, '2026-06-01T08:00:00.000Z', 'Theth hike'],
      ['https://other-site.example/post', '2026-06-02T08:00:00.000Z', 'Elsewhere'],
    ]);
    const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title type="html">Berat</title><link rel="alternate" href="/berat"/><link rel="edit" href="/edit/1"/><updated>2026-05-01T00:00:00Z</updated></entry></feed>`;
    expect(parseFeed(atom, SITE)).toEqual([{ url: `${SITE}/berat`, publishedAt: '2026-05-01T00:00:00.000Z', title: 'Berat', via: 'feed' }]);
    expect(parseFeed('<html><body>hi</body></html>', SITE)).toBeUndefined();
  });

  it('reads sitemaps and sitemap indexes (newest child first)', () => {
    const urlset = `<urlset><url><loc>${SITE}/a</loc><lastmod>2026-06-01</lastmod></url><url><loc>${SITE}/b</loc></url></urlset>`;
    expect(parseSitemap(urlset)).toEqual({ pages: [{ url: `${SITE}/a`, publishedAt: '2026-06-01T00:00:00.000Z', via: 'sitemap' }, { url: `${SITE}/b`, via: 'sitemap' }], children: [] });
    const index = `<sitemapindex><sitemap><loc>${SITE}/s-old.xml</loc><lastmod>2025-01-01</lastmod></sitemap><sitemap><loc>${SITE}/s-new.xml</loc><lastmod>2026-06-01</lastmod></sitemap></sitemapindex>`;
    expect(parseSitemap(index)!.children).toEqual([`${SITE}/s-new.xml`, `${SITE}/s-old.xml`]);
  });

  it('does not expand XML entities', () => {
    const bomb = `<?xml version="1.0"?><!DOCTYPE r [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;">]><rss><channel><item><title>&b;</title><link>${SITE}/x</link></item></channel></rss>`;
    const refs = parseFeed(bomb, SITE);
    expect(JSON.stringify(refs ?? [])).not.toContain('aaaaaaaaaaaaaaaaaaaa');
  });

  it('finds feed links in HTML whatever the attribute order or quoting', () => {
    const page = `<link href='/a.xml' type='application/atom+xml' rel='alternate'><link rel=alternate type=application/rss+xml href=/b.xml><link rel="stylesheet" href="/s.css">`;
    expect(feedLinks(page, SITE)).toEqual([`${SITE}/a.xml`, `${SITE}/b.xml`]);
  });

  it('leaves a section\'s index page and the home page out of a sitemap\'s pages', () => {
    const ref = (path: string) => ({ url: `${SITE}${path}`, via: 'sitemap' as const });
    const kept = withoutListings([ref('/'), ref('/places/'), ref('/places/berat/'), ref('/places/berat/castle'), ref('/places/theth'), ref('/about')]);
    expect(kept.map((r) => new URL(r.url).pathname)).toEqual(['/places/berat/castle', '/places/theth', '/about']);
  });

  it('measures visible text, ignoring scripts and markup', () => {
    expect(visibleTextLength(jsShell)).toBe(0);
    expect(visibleTextLength(article('T'))).toBeGreaterThan(200);
  });
});

describe('web.http', () => {
  it('is tier 3, for the open web only, and keeps summary and link', () => {
    const c = new WebHttpConnector(setup(blog()).fetcher);
    expect(c).toMatchObject({ id: 'web.http', source: 'web', tier: 3 });
    expect(c.retention.store).toBe('summary_and_link');
    expect(c.estimateCost()).toEqual({ cents: 0, quota: [] });
    expect(c.scopeKey(job)).toBe('web.http:blog.example.al');
  });

  it('finds the feed from the home page and fetches each article on the same site, newest first', async () => {
    const { fetcher, requests, clock } = setup(blog());
    const items = await collect(new WebHttpConnector(fetcher, clock.now));
    expect(paths(requests)).toEqual(['/robots.txt', '/', '/feed.xml', '/ksamil-in-june', '/theth-hike']);
    expect(items.map((i) => [i.externalId, i.publishedAt])).toEqual([
      [`${SITE}/ksamil-in-june`, '2026-06-03T08:00:00.000Z'],
      [`${SITE}/theth-hike`, '2026-06-01T08:00:00.000Z'],
    ]);
    expect(items[0]!.payload).toMatchObject({ url: `${SITE}/ksamil-in-june`, title: 'Ksamil in June', discoveredVia: 'feed', fetchedWith: 'http', truncated: false });
    expect((items[0]!.payload as WebPagePayload).html).toContain('<h1>Ksamil in June</h1>');
  });

  it('incremental: fetches only articles newer than the cursor', async () => {
    const { fetcher, requests } = setup(blog());
    const items = await collect(new WebHttpConnector(fetcher), job, { lastSeenAt: '2026-06-01T08:00:00.000Z' });
    expect(items.map((i) => i.externalId)).toEqual([`${SITE}/ksamil-in-june`]);
    expect(paths(requests)).not.toContain('/theth-hike');
  });

  it('stops at maxItems', async () => {
    const { fetcher } = setup(blog());
    expect(await collect(new WebHttpConnector(fetcher), { ...job, maxItems: 1 })).toHaveLength(1);
  });

  it('falls back to the sitemap named in robots.txt when there is no feed', async () => {
    const sitemap = `<urlset><url><loc>${SITE}/ksamil-in-june</loc><lastmod>2026-06-03</lastmod></url><url><loc>${SITE}/theth-hike</loc><lastmod>2026-06-01</lastmod></url></urlset>`;
    const { fetcher, requests } = setup(
      blog({ '/': html(`<html><body>${'No feed here. '.repeat(30)}</body></html>`), '/robots.txt': { body: `User-agent: *\nAllow: /\nSitemap: ${SITE}/news-sitemap.xml\n` }, '/news-sitemap.xml': xmlRes(sitemap) }),
    );
    const items = await collect(new WebHttpConnector(fetcher));
    expect(paths(requests)).toContain('/news-sitemap.xml');
    expect(items.map((i) => i.externalId)).toEqual([`${SITE}/ksamil-in-june`, `${SITE}/theth-hike`]);
    expect((items[0]!.payload as WebPagePayload).discoveredVia).toBe('sitemap');
  });

  it('a watch target can be one sitemap of a site: only that section is read, the feed is not', async () => {
    const places = `<?xml version="1.0" encoding="UTF-8"?><urlset><url><loc>${SITE}/theth-hike</loc><lastmod>2026-06-01</lastmod></url><url><loc>https://elsewhere.example.com/x</loc></url></urlset>`;
    const { fetcher, requests } = setup(blog({ '/places-sitemap.xml': xmlRes(places) }));
    const items = await collect(new WebHttpConnector(fetcher), { ...job, query: `${SITE}/places-sitemap.xml` });
    expect(paths(requests)).toEqual(['/robots.txt', '/places-sitemap.xml', '/theth-hike']);
    expect(items.map((i) => i.externalId)).toEqual([`${SITE}/theth-hike`]);
    expect((items[0]!.payload as WebPagePayload).discoveredVia).toBe('sitemap');
  });

  it('a site that robots.txt closes to us yields nothing, with no error and no page requests', async () => {
    const { fetcher, requests } = setup(blog({ '/robots.txt': { body: 'User-agent: *\nDisallow: /\n' } }));
    expect(await collect(new WebHttpConnector(fetcher))).toEqual([]);
    expect(paths(requests)).toEqual(['/robots.txt']);
  });

  it('skips single articles that are disallowed, gone or behind a paywall, and keeps the rest', async () => {
    const feed = RSS.replace('/theth-hike', '/private/theth-hike');
    const a = setup(blog({ '/feed.xml': xmlRes(feed) }));
    expect((await collect(new WebHttpConnector(a.fetcher))).map((i) => i.externalId)).toEqual([`${SITE}/ksamil-in-june`]);
    expect(paths(a.requests)).not.toContain('/private/theth-hike');

    const b = setup(blog({ '/ksamil-in-june': html('subscribe', 402), '/theth-hike': { status: 404, body: '' } }));
    expect(await collect(new WebHttpConnector(b.fetcher))).toEqual([]);
  });

  it('a site that is down is a transient error', async () => {
    const { fetcher } = setup(blog({ '/': html('oops', 503) }));
    await expect(collect(new WebHttpConnector(fetcher))).rejects.toMatchObject({ kind: 'transient' });
  });

  it('refuses a private address before any request', async () => {
    const { fetcher, requests } = setup(blog());
    await expect(collect(new WebHttpConnector(fetcher), { ...job, query: 'http://192.168.0.10/' })).rejects.toMatchObject({ kind: 'bad_request' });
    expect(requests).toHaveLength(0);
  });

  it('fails, yielding nothing, when every page is an empty JavaScript shell', async () => {
    const { fetcher } = setup(blog({ '/ksamil-in-june': html(jsShell), '/theth-hike': html(jsShell) }));
    await expect(collect(new WebHttpConnector(fetcher))).rejects.toMatchObject({ kind: 'bad_request' });
  });
});

describe('web.playwright', () => {
  const renderer = (pages: Record<string, { status?: number; html: string; finalUrl?: string }>) => {
    const rendered: { url: string; userAgent: string }[] = [];
    const impl: PageRenderer = {
      async render(url, options) {
        rendered.push({ url, userAgent: options.userAgent });
        const page = pages[new URL(url).pathname];
        if (!page) return { status: 404, html: '', finalUrl: url };
        return { status: page.status ?? 200, html: page.html, finalUrl: page.finalUrl ?? url };
      },
    };
    return { impl, rendered };
  };

  it('renders pages in the browser with our User-Agent, after the same robots.txt and rate checks', async () => {
    const { fetcher, clock } = setup(blog());
    const { impl, rendered } = renderer({ '/ksamil-in-june': { html: article('Ksamil in June') }, '/theth-hike': { html: article('Theth hike') } });
    const items = await collect(new WebPlaywrightConnector({ fetcher, renderer: impl, now: clock.now }));
    expect(rendered).toEqual([
      { url: `${SITE}/ksamil-in-june`, userAgent: UA },
      { url: `${SITE}/theth-hike`, userAgent: UA },
    ]);
    expect(items[0]!.payload).toMatchObject({ fetchedWith: 'browser', discoveredVia: 'feed' });
    expect(clock.sleeps.filter((ms) => ms === 10_000).length).toBeGreaterThan(0);
  });

  it('never renders a page robots.txt disallows, and drops a page that redirects to one', async () => {
    const feed = RSS.replace('/theth-hike', '/private/theth-hike');
    const { fetcher } = setup(blog({ '/feed.xml': xmlRes(feed) }));
    const { impl, rendered } = renderer({ '/ksamil-in-june': { html: article('x'), finalUrl: `${SITE}/private/moved` }, '/private/theth-hike': { html: article('y') } });
    expect(await collect(new WebPlaywrightConnector({ fetcher, renderer: impl }))).toEqual([]);
    expect(rendered.map((r) => new URL(r.url).pathname)).toEqual(['/ksamil-in-june']);
  });

  it('a block (403) or a CAPTCHA wall is final: the page is skipped and the domain slows down', async () => {
    const { fetcher, limiters } = setup(blog());
    const { impl } = renderer({ '/ksamil-in-june': { status: 403, html: 'verify you are human' }, '/theth-hike': { html: article('Theth hike') } });
    const items = await collect(new WebPlaywrightConnector({ fetcher, renderer: impl }));
    expect(items.map((i) => i.externalId)).toEqual([`${SITE}/theth-hike`]);
    expect(limiters.for('blog.example.al').perMinute).toBeLessThan(6);
  });
});

describe('web connectors through the router', () => {
  it('uses plain HTTP first and falls back to the browser when pages need JavaScript', async () => {
    const { fetcher, clock } = setup(blog({ '/ksamil-in-june': html(jsShell), '/theth-hike': html(jsShell) }));
    const browser: PageRenderer = { render: async (url) => ({ status: 200, html: article('rendered'), finalUrl: url }) };
    const router = new SmartRouter({
      connectors: [new WebPlaywrightConnector({ fetcher, renderer: browser, now: clock.now }), new WebHttpConnector(fetcher, clock.now)],
      now: clock.now,
      sleep: clock.sleep,
    });
    const got: string[] = [];
    const result = await router.run(job, { onItem: (item, c) => void got.push(`${c.id}:${new URL(item.externalId).pathname}`) });
    expect(result.attempts.map((a) => `${a.connectorId}:${a.ok}`)).toEqual(['web.http:false', 'web.playwright:true']);
    expect(got).toEqual(['web.playwright:/ksamil-in-june', 'web.playwright:/theth-hike']);
  });

  it('one dead site opens the circuit for that site only', async () => {
    const dead: FakeRoute = (req) => (req.url.hostname === 'dead.example.al' ? { status: 503, body: '' } : undefined);
    const { fetcher, clock } = setup([dead, ...blog()]);
    const router = new SmartRouter({ connectors: [new WebHttpConnector(fetcher, clock.now)], now: clock.now, sleep: clock.sleep, retry: { maxAttempts: 1 } });
    const deadJob = { ...job, query: 'https://dead.example.al/' };
    for (let i = 0; i < 5; i++) await router.run(deadJob, { onItem: () => {} });
    expect((await router.plan(deadJob)).excluded).toEqual([{ connectorId: 'web.http', reason: 'circuit_open' }]);
    expect((await router.run(job, { onItem: () => {} })).ok).toBe(true);
  });
});
