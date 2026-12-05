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
  sq: ['dhe', 'ne', 'te', 'per', 'nga', 'me', 'nje', 'eshte', 'qe', 'ky', 'kjo', 'por', 'jane', 'shume', 'si', 'ka', 'do', 'nuk', 'edhe', 'mund', 'tek', 'pas'],
  en: ['the', 'and', 'of', 'to', 'in', 'is', 'for', 'with', 'this', 'that', 'on', 'are', 'you', 'it', 'from', 'was', 'at', 'our', 'we', 'best', 'most'],
  it: ['il', 'la', 'di', 'che', 'e', 'un', 'una', 'per', 'con', 'del', 'della', 'sono', 'le', 'gli', 'questo', 'piu', 'nel', 'alla', 'molto', 'anche', 'non'],
  de: ['der', 'die', 'das', 'und', 'ist', 'ein', 'eine', 'mit', 'fur', 'von', 'auf', 'nicht', 'den', 'zu', 'im', 'wir', 'sich', 'auch', 'sehr', 'bei', 'sind'],
};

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

/** Visible text of an HTML page: scripts, styles, navigation and markup removed. */
export function htmlToText(html: string): string {
  const article = /<article[\s>][\s\S]*?<\/article>/i.exec(html)?.[0] ?? /<main[\s>][\s\S]*?<\/main>/i.exec(html)?.[0] ?? html;
  return decodeEntities(
    article
      .replace(/<(script|style|noscript|template|svg|nav|header|footer|aside|form|iframe)[\s>][\s\S]*?<\/\1>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<\/(p|div|h[1-6]|li|br|tr|section|article)>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t\r\f\v]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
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
