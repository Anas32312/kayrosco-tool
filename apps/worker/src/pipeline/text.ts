/** Pure text helpers shared by the pipeline steps. No I/O. */
import { createHash } from 'node:crypto';

/** Lower case, accents removed ("Sarandë" -> "sarande"), punctuation to spaces. */
export function fold(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function tokens(text: string): string[] {
  const folded = fold(text);
  return folded ? folded.split(' ') : [];
}

/** Hashtags in a text, without "#", folded. */
export function hashtagsIn(text: string): string[] {
  const out = new Set<string>();
  for (const match of text.matchAll(/#([\p{L}\p{N}_]+)/gu)) {
    const tag = fold(match[1]!).replace(/ /g, '');
    if (tag) out.add(tag);
  }
  return [...out];
}

const hash64 = (value: string): bigint => createHash('sha1').update(value).digest().readBigUInt64BE(0);

/**
 * 64-bit SimHash over words and word pairs, as 16 hex characters. Texts that differ in a few
 * words get hashes that differ in a few bits. Hashtags, mentions and links are left out
 * first: reposts of the same text usually differ only in those. Returns undefined for
 * texts too short to compare meaningfully.
 */
export function simhash(text: string, minTokens = 12): string | undefined {
  const words = tokens(text.replace(/https?:\/\/\S+/g, ' ').replace(/[#@][\p{L}\p{N}_.]+/gu, ' '));
  if (words.length < minTokens) return undefined;
  const weights = new Array<number>(64).fill(0);
  // Words and word pairs: one changed word touches three of roughly 2n features.
  const features = [...words, ...words.slice(1).map((w, i) => `${words[i]} ${w}`)];
  for (const feature of features) {
    const h = hash64(feature);
    for (let bit = 0; bit < 64; bit++) weights[bit]! += (h >> BigInt(bit)) & 1n ? 1 : -1;
  }
  let out = 0n;
  for (let bit = 0; bit < 64; bit++) if (weights[bit]! > 0) out |= 1n << BigInt(bit);
  return out.toString(16).padStart(16, '0');
}

/** Number of differing bits between two simhashes. */
export function hamming(a: string, b: string): number {
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let count = 0;
  while (x) {
    count += Number(x & 1n);
    x >>= 1n;
  }
  return count;
}

const STOPWORDS: Record<string, readonly string[]> = {
  sq: ['dhe', 'ne', 'te', 'per', 'nga', 'me', 'nje', 'eshte', 'qe', 'ky', 'kjo', 'por', 'jane', 'shume', 'si', 'ka', 'do', 'nuk', 'edhe', 'mund', 'tek', 'pas', 'e', 'i', 'se', 'u', 'po', 'duke', 'ose', 'mes', 'tyre', 'saj', 'kete', 'gjate', 'sipas', 'ku'],
  en: ['the', 'and', 'of', 'to', 'in', 'is', 'for', 'with', 'this', 'that', 'on', 'are', 'you', 'it', 'from', 'was', 'at', 'our', 'we', 'best', 'most'],
  it: ['il', 'la', 'di', 'che', 'e', 'un', 'una', 'per', 'con', 'del', 'della', 'sono', 'le', 'gli', 'questo', 'piu', 'nel', 'alla', 'molto', 'anche', 'non'],
  de: ['der', 'die', 'das', 'und', 'ist', 'ein', 'eine', 'mit', 'fur', 'von', 'auf', 'nicht', 'den', 'zu', 'im', 'wir', 'sich', 'auch', 'sehr', 'bei', 'sind'],
};

/**
 * The language of a page: what its words say when they say it clearly, otherwise what
 * the page declares (`<html lang>`), otherwise the rough guess. Real sites often declare
 * the wrong language (an Albanian site left on its theme's "en-US"), so a clear reading
 * of the text wins over the declaration.
 */
export function pageLanguage(text: string, declared: string | undefined): string | undefined {
  const words = tokens(text);
  const guess = detectLanguage(text);
  if (guess && words.length >= 40) {
    // Only words that belong to one language's list count here: "e" and "per" are
    // everyday words in both Albanian and Italian and say nothing about which it is.
    const own = (language: string) => {
      const set = new Set(STOPWORDS[language]!.filter((w) => !Object.entries(STOPWORDS).some(([other, stop]) => other !== language && stop.includes(w))));
      return words.reduce((n, w) => n + (set.has(w) ? 1 : 0), 0);
    };
    const hits = own(guess);
    const others = Object.keys(STOPWORDS).filter((language) => language !== guess).map(own);
    // Clear: one word in eight is a common word of this language, and no other comes close.
    if (hits / words.length >= 0.12 && hits >= 2 * Math.max(...others)) return guess;
  }
  return declared ?? guess;
}

/** A rough guess among sq, en, it, de from common words. Undefined when unclear. */
export function detectLanguage(text: string): string | undefined {
  const words = tokens(text);
  if (words.length < 4) return undefined;
  let best: string | undefined;
  let bestScore = 0;
  let second = 0;
  for (const [language, stop] of Object.entries(STOPWORDS)) {
    const set = new Set(stop);
    const score = words.reduce((n, w) => n + (set.has(w) ? 1 : 0), 0);
    if (score > bestScore) {
      second = bestScore;
      bestScore = score;
      best = language;
    } else if (score > second) second = score;
  }
  return bestScore >= 2 && bestScore > second ? best : undefined;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (whole, name: string) => {
    const lower = name.toLowerCase();
    if (lower.startsWith('#x')) return String.fromCodePoint(parseInt(lower.slice(2), 16) || 32);
    if (lower.startsWith('#') && !ENTITIES[lower]) return String.fromCodePoint(Number(lower.slice(1)) || 32);
    return ENTITIES[lower] ?? whole;
  });
}

/** Markup to plain text: tags out, block ends to line breaks, entities decoded. */
function plain(markup: string): string {
  return decodeEntities(
    markup
      .replace(/<\/(p|div|h[1-6]|li|br|tr|section|article)>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t\r\f\v\u00a0]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

/** The element whose opening tag starts at `start`, through its matching closing tag. */
function elementAt(html: string, start: number): string | undefined {
  const name = /^<([a-z][a-z0-9]*)/i.exec(html.slice(start, start + 40))?.[1];
  if (!name) return undefined;
  const tag = new RegExp(`<(/?)${name}(?=[\\s>/])[^>]*>`, 'gi');
  tag.lastIndex = start;
  let depth = 0;
  for (let m = tag.exec(html); m; m = tag.exec(html)) {
    if (m[1]) {
      if (--depth === 0) return html.slice(start, tag.lastIndex);
    } else if (!m[0].endsWith('/>')) depth++;
  }
  return undefined;
}

/**
 * Where sites put the article itself, most precise first. Class names are those of the
 * common publishing systems (WordPress themes, Elementor, Blogger, Ghost, Drupal).
 */
const CONTENT_MARKERS: readonly RegExp[] = [
  /<[a-z][a-z0-9]*\b[^>]*\bitemprop=["']articleBody["'][^>]*>/gi,
  /<[a-z][a-z0-9]*\b[^>]*\bclass=["'][^"']*\b(?:entry-content|post-content|article-content|article-body|article__body|post-body|theme-post-content|td-post-content|field--name-body)\b[^"']*["'][^>]*>/gi,
  /<article(?=[\s>])[^>]*>/gi,
  /<main(?=[\s>])[^>]*>/gi,
  /<[a-z][a-z0-9]*\b[^>]*\brole=["']main["'][^>]*>/gi,
];

/** Below this a marked element is a teaser or an empty shell, not the article. */
const MIN_ARTICLE_CHARS = 200;
/** Lines of running text, as opposed to menu entries and link lists. */
const MIN_PARAGRAPH_CHARS = 60;

/**
 * Visible text of an HTML page's article: scripts, styles, navigation and markup removed.
 *
 * A page is mostly not article: menus, share buttons, "related posts". Text taken from
 * the whole page makes two different articles of one site look alike, so the article is
 * looked for in this order: an element marked as the article body; failing that, the
 * page's paragraphs of running text; failing that, everything visible.
 */
export function htmlToText(html: string): string {
  const clean = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg|nav|header|footer|aside|form|iframe|button|select)[\s>][\s\S]*?<\/\1>/gi, ' ');

  let longest = '';
  for (const marker of CONTENT_MARKERS) {
    for (const match of clean.matchAll(marker)) {
      const element = elementAt(clean, match.index);
      const text = element ? plain(element) : '';
      if (text.length >= MIN_ARTICLE_CHARS) return text;
      if (text.length > longest.length) longest = text;
    }
  }
  if (longest) return longest;

  const paragraphs = [...clean.matchAll(/<p(?=[\s>])[^>]*>([\s\S]*?)<\/p>/gi)].map((m) => plain(m[1]!)).filter((p) => p.length >= MIN_PARAGRAPH_CHARS);
  const running = paragraphs.join('\n');
  return running.length >= MIN_ARTICLE_CHARS ? running : plain(clean);
}

/**
 * A page title without the site's name after it ("Article - Site name"). `feedTitle` is
 * the article's title as the site's own feed gives it, when there is one.
 */
export function articleTitle(title: string | undefined, siteName: string | undefined, feedTitle: string | undefined): string | undefined {
  const text = title?.replace(/\s+/g, ' ').trim();
  if (!text) return feedTitle?.replace(/\s+/g, ' ').trim() || undefined;
  const separator = /^\s*[-–—|·»:]\s+/;
  const feed = feedTitle?.replace(/\s+/g, ' ').trim();
  if (feed && text.startsWith(feed) && separator.test(text.slice(feed.length))) return feed;
  if (siteName && text.length > siteName.length && text.endsWith(siteName)) {
    const head = text.slice(0, -siteName.length);
    const cut = /\s+[-–—|·»:]\s*$/.exec(head);
    if (cut) return head.slice(0, cut.index).trim() || text;
  }
  return text;
}

/** `<meta property|name="key" content="...">`, either attribute order. */
export function metaContent(html: string, key: string): string | undefined {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const a = new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]*content=["']([^"']*)["']`, 'i').exec(html);
  const b = a ?? new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${escaped}["']`, 'i').exec(html);
  const value = b?.[1] ? decodeEntities(b[1]).trim() : undefined;
  return value || undefined;
}

/** The first sentences of a text, up to `maxChars`, cut at a word. */
export function excerpt(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  const cut = clean.slice(0, maxChars);
  const sentenceEnd = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  if (sentenceEnd > maxChars * 0.5) return cut.slice(0, sentenceEnd + 1);
  const space = cut.lastIndexOf(' ');
  return `${cut.slice(0, space > 0 ? space : maxChars).trimEnd()}…`;
}
