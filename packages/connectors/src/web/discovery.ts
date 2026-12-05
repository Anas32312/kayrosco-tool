/** Find a site's recent articles from its RSS/Atom feed, or failing that its sitemap. */
import { XMLParser } from 'fast-xml-parser';
import { ConnectorError } from '../errors.js';
import { asString, isRecord } from '../http.js';
import type { PoliteFetcher } from './polite-fetcher.js';

export interface ArticleRef {
  url: string;
  /** ISO 8601, when the feed or sitemap gives a date. */
  publishedAt?: string;
  title?: string;
  via: 'feed' | 'sitemap';
}

// External entities are never resolved; entity expansion is off.
const xml = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', processEntities: false, parseTagValue: false });

const list = (v: unknown): unknown[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
/** Element text, whether the parser gave a string or an object with attributes. */
const textOf = (v: unknown): string | undefined => (typeof v === 'string' ? v.trim() : isRecord(v) ? asString(v['#text'])?.trim() : undefined);

function isoDate(v: unknown): string | undefined {
  const text = textOf(v);
  if (!text) return undefined;
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

/** Entries of an RSS 2.0 or Atom document; undefined when the text is neither. */
export function parseFeed(body: string, baseUrl: string): ArticleRef[] | undefined {
  let doc: unknown;
  try {
    doc = xml.parse(body);
  } catch {
    return undefined;
  }
  if (!isRecord(doc)) return undefined;
  const out: ArticleRef[] = [];
  const add = (href: string | undefined, date: string | undefined, title: string | undefined) => {
    if (!href) return;
    try {
      const ref: ArticleRef = { url: new URL(href, baseUrl).toString(), via: 'feed' };
      if (date) ref.publishedAt = date;
      if (title) ref.title = title;
      out.push(ref);
    } catch {
      // Not a URL: skip the entry.
    }
  };

  if (isRecord(doc.rss) && isRecord(doc.rss.channel)) {
    for (const item of list(doc.rss.channel.item)) {
      if (isRecord(item)) add(textOf(item.link) ?? textOf(item.guid), isoDate(item.pubDate), textOf(item.title));
    }
    return out;
  }
  if (isRecord(doc.feed)) {
    for (const entry of list(doc.feed.entry)) {
      if (!isRecord(entry)) continue;
      const links = list(entry.link).filter(isRecord);
      const link = links.find((l) => l['@_rel'] === undefined || l['@_rel'] === 'alternate') ?? links[0];
      add(asString(link?.['@_href']), isoDate(entry.published) ?? isoDate(entry.updated), textOf(entry.title));
    }
    return out;
  }
  return undefined;
}

export interface SitemapDoc {
  pages: ArticleRef[];
  /** Child sitemaps, newest first when dates are given. */
  children: string[];
}

export function parseSitemap(body: string): SitemapDoc | undefined {
  let doc: unknown;
  try {
    doc = xml.parse(body);
  } catch {
    return undefined;
  }
  if (!isRecord(doc)) return undefined;
  if (isRecord(doc.urlset)) {
    const pages: ArticleRef[] = [];
    for (const u of list(doc.urlset.url)) {
      const loc = isRecord(u) ? textOf(u.loc) : undefined;
      if (!loc) continue;
      const ref: ArticleRef = { url: loc, via: 'sitemap' };
      const date = isRecord(u) ? isoDate(u.lastmod) : undefined;
      if (date) ref.publishedAt = date;
      pages.push(ref);
    }
    return { pages, children: [] };
  }
  if (isRecord(doc.sitemapindex)) {
    const children = list(doc.sitemapindex.sitemap)
      .filter(isRecord)
      .map((s) => ({ loc: textOf(s.loc), date: isoDate(s.lastmod) ?? '' }))
      .filter((s): s is { loc: string; date: string } => Boolean(s.loc))
      .sort((a, b) => b.date.localeCompare(a.date))
      .map((s) => s.loc);
    return { pages: [], children };
  }
  return undefined;
}

/** Feed URLs a page advertises with <link rel="alternate" type="application/rss+xml|atom+xml">. */
export function feedLinks(html: string, baseUrl: string): string[] {
  const out: string[] = [];
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    const attr = (name: string) => new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag)?.slice(1).find((v) => v !== undefined);
    if (!/alternate/i.test(attr('rel') ?? '') || !/application\/(rss|atom)\+xml/i.test(attr('type') ?? '')) continue;
    const href = attr('href');
    if (!href) continue;
    try {
      out.push(new URL(href.replace(/&amp;/g, '&'), baseUrl).toString());
    } catch {
      // Skip a malformed href.
    }
  }
  return out;
}

/** Hosts count as the same site with or without "www.". */
const siteOf = (hostname: string) => hostname.toLowerCase().replace(/^www\./, '');

const MAX_CHILD_SITEMAPS = 3;

/**
 * Articles of one site: its feed if it has one, else its sitemap. Only links on the
 * site itself are returned. Throws `forbidden` when robots.txt closes the site to us.
 */
export async function discoverArticles(fetcher: PoliteFetcher, siteUrl: string, signal?: AbortSignal): Promise<ArticleRef[]> {
  const site = new URL(siteUrl);
  const sameSite = (refs: ArticleRef[]) =>
    refs.filter((r) => {
      try {
        return siteOf(new URL(r.url).hostname) === siteOf(site.hostname);
      } catch {
        return false;
      }
    });

  const start = await fetcher.get(siteUrl, signal);
  // The target may itself be a feed.
  const direct = parseFeed(start.body, start.url);
  if (direct) return sameSite(direct);

  for (const feedUrl of feedLinks(start.body, start.url).slice(0, 2)) {
    try {
      const feed = parseFeed((await fetcher.get(feedUrl, signal)).body, feedUrl);
      if (feed?.length) return sameSite(feed);
    } catch (err) {
      if (err instanceof ConnectorError && err.kind === 'aborted') throw err;
      // An unusable feed is not fatal: try the next source.
    }
  }

  const candidates = [...(await fetcher.sitemaps(site.origin, signal)), `${site.origin}/sitemap.xml`];
  for (const sitemapUrl of [...new Set(candidates)].slice(0, 3)) {
    try {
      const doc = parseSitemap((await fetcher.get(sitemapUrl, signal)).body);
      if (!doc) continue;
      const pages = [...doc.pages];
      for (const child of doc.children.slice(0, MAX_CHILD_SITEMAPS)) {
        const childDoc = parseSitemap((await fetcher.get(child, signal)).body);
        if (childDoc) pages.push(...childDoc.pages);
      }
      if (pages.length) return sameSite(pages);
    } catch (err) {
      if (err instanceof ConnectorError && err.kind === 'aborted') throw err;
    }
  }
  return [];
}

/** Visible text length of an HTML page, without scripts, styles and tags. */
export function visibleTextLength(html: string): number {
  return html
    .replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim().length;
}
