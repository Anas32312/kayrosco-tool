# web.http and web.playwright

Articles from blogs, news sites and local tourism sites. Tier 3 (we fetch the site
ourselves). Allowed for the open web only: the router's policy refuses tier 3 for
YouTube, Google, Meta and TikTok, and these connectors only serve `source = web`.

| Connector | How | When |
|---|---|---|
| `web.http` | Plain HTTP GET | First choice. Cheapest |
| `web.playwright` | Headless Chromium | Fallback when a site's pages only show their content with JavaScript. Off unless `WEB_BROWSER_ENABLED=true` |

Both need `CRAWLER_USER_AGENT`. Without it neither is registered.

## What a run does

1. The watch target's value is the site's URL, the URL of its feed, or the URL of one of
   its sitemaps (to follow one section, such as its place pages). Find articles from the
   RSS or Atom feed the page advertises with `<link rel="alternate">` or, failing that,
   from the sitemaps named in robots.txt and `/sitemap.xml` (one level of sitemap index
   is followed). Only links on the same site are kept. Feed paths are not guessed. From a
   sitemap, the home page and section index pages (pages with other listed pages beneath
   them) are left out: they are lists of links, not articles.
2. Keep entries dated after the cursor, newest first, up to `maxItems`. Entries with no
   date are taken on the first run only.
3. Fetch each article and yield `{ url, title, html, truncated, discoveredVia, fetchedWith, fetchedAt }`.
   The external id is the article URL.

`web.http` fails the run with `bad_request` when every page it fetched has under 200
characters of visible text, which is what a JavaScript-only site looks like. The router
then falls back to `web.playwright` if it is on.

Each site has its own circuit breaker and rate limit (`scopeKey` is the hostname), so one
broken site does not stop the others.

## Rules, and where each is enforced

All in [polite-fetcher.ts](polite-fetcher.ts); both connectors go through it for every
URL, including feeds, sitemaps and each redirect hop.

| Rule | How |
|---|---|
| Identify the crawler | The `User-Agent` must contain a product name and a contact (URL or email); the fetcher refuses to start otherwise. It is sent on every request, including by the browser |
| Respect robots.txt | Fetched per origin and cached for 1 hour, parsed with `robots-parser`. A disallowed URL is not fetched. 401/403 on robots.txt means everything is disallowed; 404 means everything is allowed; a 5xx or network error means **unknown, so nothing is fetched**, and it is checked again after 5 minutes (RFC 9309) |
| Per-domain rate limit | At most 6 requests a minute per host; a `Crawl-delay` lowers it further. Halved on 429 or 403, recovering 5% per success |
| No login, paywall or block evasion | 401, 402, 403 and 429 are final. No cookies, no credentials, no retry with another identity, no CAPTCHA solving. A site that says no yields nothing and is not handed to the other connector as a way round |
| No private addresses | `localhost`, private and link-local IP ranges are refused, on every redirect hop too. Host names are not resolved first, so a public name that points at a private address is not caught here; run the worker without access to internal networks |
| Size cap | Bodies are cut at 1 MB and marked `truncated` |
| XML safety | Feeds and sitemaps are parsed with entity expansion off |

In the browser, images, media and fonts are blocked and requests to private hosts are
aborted. Robots.txt is checked for the page itself, not for each script or stylesheet the
page loads, which is how an ordinary browser visit behaves.

## What is kept

The retention rule is `summary_and_link`: our own summary and the link, not a full copy.
The connector does yield the page HTML, because the pipeline needs it to write the
summary. The pipeline deletes the fetched page once the summary is written, and at once
when the page becomes no item of its own (a copy, a page fetched again), and publishes
only the summary, title and link.

## Checked against a live site

`web.http` was run against a real site on 2026-12-11 (feed, sitemap, incremental run);
what that showed and changed is in `docs/adr/0014-first-real-data.md`. The contract tests
still use made-up sites served by a fake HTTP client.

`web.playwright` is tested with a fake renderer; the real Chromium renderer in
`apps/worker/src/browser.ts` has not been run, because the browser binaries are not
installed (`npx playwright install chromium`).
