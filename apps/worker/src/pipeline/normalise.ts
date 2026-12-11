/**
 * Normalise: turn one provider payload into the common content shape. One function per
 * source. Nothing here touches the network or the database.
 *
 * Media is never copied: only links to the platform's own player and thumbnail are kept.
 */
import type { ContentType, Source } from '@hub/core';
import { articleTitle, decodeEntities, detectLanguage, excerpt, fold, hashtagsIn, htmlToText, metaContent, pageLanguage } from './text.js';

export interface NormalisedAuthor {
  handle: string;
  displayName?: string;
  profileUrl?: string;
  followers?: number;
}

export interface Normalised {
  type: ContentType;
  source: Source;
  externalId: string;
  url: string;
  embedUrl?: string;
  title?: string;
  /** What is stored. For websites this is a short excerpt, never the article. */
  text?: string;
  /** What enrichment reads. For websites: the article text, used and then dropped. */
  fullText: string;
  language?: string;
  publishedAt?: Date;
  author?: NormalisedAuthor;
  engagement?: { views?: number; likes?: number; comments?: number; shares?: number };
  hashtags: string[];
  thumbnailUrl?: string;
  metadata: Record<string, unknown>;
}

export type NormaliseResult = { ok: true; item: Normalised } | { ok: false; reason: 'unsupported_source' | 'malformed' | 'not_public' };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/**
 * A link taken from collected data, or undefined. Only absolute http(s) addresses are kept:
 * what we store is shown in the panel and handed to websites through the API, so a
 * "javascript:" or "data:" address must never get in. `base` resolves a relative link.
 */
export function webLink(value: unknown, base?: string): string | undefined {
  const text = str(value);
  if (!text || text.length > 2000) return undefined;
  try {
    const url = new URL(text, base);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}
const num = (v: unknown): number | undefined => {
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
  if (typeof v === 'string' && /^\d+$/.test(v)) return Number(v);
  return undefined;
};
const date = (v: unknown): Date | undefined => {
  const s = str(v);
  if (!s) return undefined;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? undefined : d;
};
const tagList = (values: unknown[]): string[] => [...new Set(values.map((v) => (typeof v === 'string' ? fold(v).replace(/ /g, '') : '')).filter(Boolean))];
const defined = <T extends Record<string, unknown>>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

/** ISO 8601 duration ("PT1M30S") to seconds. */
export function isoDurationSeconds(value: unknown): number | undefined {
  const m = typeof value === 'string' ? /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(value) : null;
  if (!m) return undefined;
  return Number(m[1] ?? 0) * 86_400 + Number(m[2] ?? 0) * 3_600 + Number(m[3] ?? 0) * 60 + Number(m[4] ?? 0);
}

/** A `video` resource from YouTube's videos.list. */
function youtube(payload: unknown): NormaliseResult {
  if (!isRecord(payload)) return { ok: false, reason: 'malformed' };
  const id = str(payload.id);
  const snippet = isRecord(payload.snippet) ? payload.snippet : undefined;
  if (!id || !snippet) return { ok: false, reason: 'malformed' };
  const status = isRecord(payload.status) ? payload.status : {};
  if (status.privacyStatus !== undefined && status.privacyStatus !== 'public') return { ok: false, reason: 'not_public' };

  const title = str(snippet.title);
  const description = str(snippet.description) ?? '';
  const stats = isRecord(payload.statistics) ? payload.statistics : {};
  const thumbs = isRecord(snippet.thumbnails) ? snippet.thumbnails : {};
  const thumb = (['high', 'medium', 'default'] as const).map((k) => (isRecord(thumbs[k]) ? str((thumbs[k] as Record<string, unknown>).url) : undefined)).find(Boolean);
  const channelId = str(snippet.channelId);
  const fullText = [title, description].filter(Boolean).join('\n');
  const language = str(snippet.defaultAudioLanguage)?.slice(0, 2) ?? str(snippet.defaultLanguage)?.slice(0, 2) ?? detectLanguage(fullText);
  const embeddable = status.embeddable !== false;

  return {
    ok: true,
    item: defined({
      type: 'video' as const,
      source: 'youtube' as const,
      externalId: id,
      url: `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`,
      // Embed only when the owner allows it; otherwise the item is link-only.
      embedUrl: embeddable ? `https://www.youtube.com/embed/${encodeURIComponent(id)}` : undefined,
      title,
      text: description || undefined,
      fullText,
      language,
      publishedAt: date(snippet.publishedAt),
      author: channelId ? defined({ handle: channelId, displayName: str(snippet.channelTitle), profileUrl: `https://www.youtube.com/channel/${encodeURIComponent(channelId)}` }) : undefined,
      engagement: defined({ views: num(stats.viewCount), likes: num(stats.likeCount), comments: num(stats.commentCount) }),
      hashtags: [...new Set([...tagList(Array.isArray(snippet.tags) ? snippet.tags : []), ...hashtagsIn(fullText)])],
      thumbnailUrl: thumb,
      metadata: defined({
        durationSeconds: isoDurationSeconds(isRecord(payload.contentDetails) ? payload.contentDetails.duration : undefined),
        embeddable,
        // Tracking must be off when embedding such videos (YouTube policy).
        madeForKids: status.madeForKids === true ? true : undefined,
      }),
    }),
  };
}

/** One dataset row from the Apify TikTok actor. */
function tiktok(payload: unknown): NormaliseResult {
  if (!isRecord(payload)) return { ok: false, reason: 'malformed' };
  const id = str(payload.id);
  const url = webLink(payload.webVideoUrl);
  if (!id || !url) return { ok: false, reason: 'malformed' };
  const author = isRecord(payload.authorMeta) ? payload.authorMeta : {};
  if (author.privateAccount === true) return { ok: false, reason: 'not_public' };
  const text = str(payload.text) ?? '';
  const handle = str(author.name);
  const video = isRecord(payload.videoMeta) ? payload.videoMeta : {};
  const tags = Array.isArray(payload.hashtags) ? payload.hashtags.map((h) => (isRecord(h) ? h.name : h)) : [];

  return {
    ok: true,
    item: defined({
      type: 'video' as const,
      source: 'tiktok' as const,
      externalId: id,
      url,
      // The embed is built at display time from the video URL (TikTok's own player).
      title: text ? excerpt(text, 100) : undefined,
      text: text || undefined,
      fullText: text,
      language: str(payload.textLanguage)?.slice(0, 2) ?? detectLanguage(text),
      publishedAt: date(payload.createTimeISO),
      author: handle ? defined({ handle, displayName: str(author.nickName), profileUrl: webLink(author.profileUrl) ?? `https://www.tiktok.com/@${encodeURIComponent(handle)}`, followers: num(author.fans) }) : undefined,
      engagement: defined({ views: num(payload.playCount), likes: num(payload.diggCount), comments: num(payload.commentCount), shares: num(payload.shareCount) }),
      hashtags: [...new Set([...tagList(tags), ...hashtagsIn(text)])],
      thumbnailUrl: webLink(video.coverUrl),
      metadata: defined({ durationSeconds: num(video.duration), isAd: payload.isAd === true ? true : undefined }),
    }),
  };
}

/** Stored excerpt of a web article: a pointer to the article, not a copy of it. */
export const WEB_EXCERPT_CHARS = 300;

/** A page from the web connectors: `{ url, title, html, ... }`. */
function web(payload: unknown): NormaliseResult {
  if (!isRecord(payload)) return { ok: false, reason: 'malformed' };
  const url = webLink(payload.url);
  const html = typeof payload.html === 'string' ? payload.html : undefined;
  if (!url || html === undefined) return { ok: false, reason: 'malformed' };
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  const htmlTitle = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  const siteName = metaContent(html, 'og:site_name');
  // The feed's title is the article's own; page titles usually carry the site's name too.
  const feedTitle = str(payload.title) ? decodeEntities(str(payload.title)!) : undefined;
  const title = articleTitle(metaContent(html, 'og:title') ?? (htmlTitle ? decodeEntities(htmlTitle) : undefined), siteName, feedTitle);
  const body = htmlToText(html);
  const description = metaContent(html, 'og:description') ?? metaContent(html, 'description');
  const fullText = [title, body].filter(Boolean).join('\n');
  const lang = /<html[^>]*\slang=["']?([a-zA-Z]{2})/i.exec(html)?.[1]?.toLowerCase();

  return {
    ok: true,
    item: defined({
      type: 'article' as const,
      source: 'web' as const,
      externalId: url,
      url,
      title,
      text: excerpt(description ?? body, WEB_EXCERPT_CHARS) || undefined,
      fullText,
      language: pageLanguage(fullText, lang),
      // The page's own word first; many pages that are not blog posts only say it in their structured data.
      publishedAt: date(metaContent(html, 'article:published_time')) ?? date(/"datePublished"\s*:\s*"([^"]+)"/.exec(html)?.[1]),
      author: defined({ handle: host, displayName: siteName, profileUrl: `https://${host}/` }),
      hashtags: hashtagsIn(body).slice(0, 30),
      // A link to the site's own image. Shown from there or not at all.
      thumbnailUrl: webLink(metaContent(html, 'og:image'), url),
      metadata: defined({ site: host, truncated: payload.truncated === true ? true : undefined, fetchedWith: str(payload.fetchedWith), discoveredVia: str(payload.discoveredVia) }),
    }),
  };
}

export function normalise(source: Source, payload: unknown): NormaliseResult {
  if (source === 'youtube') return youtube(payload);
  if (source === 'tiktok') return tiktok(payload);
  if (source === 'web') return web(payload);
  return { ok: false, reason: 'unsupported_source' };
}
