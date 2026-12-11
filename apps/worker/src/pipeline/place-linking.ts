/**
 * Place linking: decide which of the tenant's places an item is about, from its
 * hashtags, title and text, with the watch target's place as a prior. Pure.
 */
import { fold } from './text.js';

export interface PlaceRef {
  id: string;
  slug: string;
  names: Record<string, string>;
  aliases?: string[];
  type: string;
  city?: string | null;
}

export interface PlaceLink {
  placeId: string;
  /** 0..1 */
  confidence: number;
  method: 'hashtag' | 'title' | 'text' | 'target';
}

export interface LinkInput {
  title?: string;
  text?: string;
  hashtags: string[];
}

/** Below this an item stays unlinked and a reviewer picks the place. */
export const MIN_LINK_CONFIDENCE = 0.5;
/** Names shorter than this match too many ordinary words. */
const MIN_KEY_LENGTH = 4;
const WEIGHT = { hashtag: 0.85, title: 0.75, text: 0.55, target: 0.5 } as const;
const BROAD_TYPES = new Set(['city', 'region', 'country', 'county']);

/**
 * The forms an Albanian place name takes in a sentence. Albanian marks "the" and "of"
 * on the end of the noun: Tiranë, Tirana (the), Tiranës (of), Tiranën; Berat, Berati,
 * Beratit, Beratin; Shkodër, Shkodra, Shkodrës. Without these a text that says
 * "Liqeni i Shkodrës" (the Lake of Shkodër) never names Shkodër. One-word names only.
 */
export function albanianForms(name: string): string[] {
  const word = name.trim();
  if (!word || /\s/.test(word)) return [];
  const lower = word.toLowerCase();
  if (lower.endsWith('ër')) {
    const stem = word.slice(0, -2);
    return [`${stem}ra`, `${stem}rës`, `${stem}rën`];
  }
  if (lower.endsWith('ë')) {
    const stem = word.slice(0, -1);
    return [`${stem}a`, `${stem}ës`, `${stem}ën`];
  }
  if (/[kgh]$/.test(lower)) return [`${word}u`, `${word}ut`, `${word}un`];
  if (/[bcçdfjlmnpqrstvxz]$/.test(lower)) return [`${word}i`, `${word}it`, `${word}in`];
  return [];
}

/** Every way a place may be written, folded: names in all languages, slug, aliases. */
export function placeKeys(place: PlaceRef): string[] {
  const raw = [...Object.values(place.names), place.slug.replace(/-/g, ' '), ...(place.aliases ?? []), ...(place.names.sq ? albanianForms(place.names.sq) : [])];
  return [...new Set(raw.map(fold).filter((k) => k.replace(/ /g, '').length >= MIN_KEY_LENGTH))];
}

const containsPhrase = (haystack: string, phrase: string) => ` ${haystack} `.includes(` ${phrase} `);

/** Where a text has said what it is about. */
const LEAD_CHARS = 300;

/**
 * A long article names many places in passing ("on the old road from Durrës"). The text
 * counts as evidence for a place when it names it early or more than once.
 */
function aboutInText(text: string, key: string): boolean {
  const padded = ` ${text} `;
  const needle = ` ${key} `;
  const first = padded.indexOf(needle);
  if (first < 0) return false;
  return first < LEAD_CHARS || padded.indexOf(needle, first + needle.length - 1) >= 0;
}

export function linkPlace(input: LinkInput, places: readonly PlaceRef[], targetPlaceId?: string | null): PlaceLink | undefined {
  const title = fold(input.title ?? '');
  const text = fold(input.text ?? '');
  const tags = new Set(input.hashtags.map((t) => fold(t).replace(/ /g, '')));

  const scored: (PlaceLink & { broad: boolean; evidence: number })[] = [];
  for (const place of places) {
    const keys = placeKeys(place);
    const found: (keyof typeof WEIGHT)[] = [];
    if (keys.some((k) => tags.has(k.replace(/ /g, '')))) found.push('hashtag');
    if (title && keys.some((k) => containsPhrase(title, k))) found.push('title');
    if (text && keys.some((k) => aboutInText(text, k))) found.push('text');
    if (place.id === targetPlaceId) found.push('target');
    if (found.length === 0) continue;

    // Independent pieces of evidence combine: 1 - product of (1 - weight).
    const confidence = 1 - found.reduce((miss, m) => miss * (1 - WEIGHT[m]), 1);
    scored.push({ placeId: place.id, confidence: Math.min(0.99, confidence), method: found[0]!, broad: BROAD_TYPES.has(place.type), evidence: found.length });
  }
  if (scored.length === 0) return undefined;

  // A post about a beach usually names its town too: at similar confidence the more
  // specific place wins.
  scored.sort((a, b) => {
    if (Math.abs(a.confidence - b.confidence) <= 0.1 && a.broad !== b.broad) return a.broad ? 1 : -1;
    return b.confidence - a.confidence || b.evidence - a.evidence || a.placeId.localeCompare(b.placeId);
  });
  const best = scored[0]!;
  const rival = scored.find((s) => s !== best && s.broad === best.broad && Math.abs(s.confidence - best.confidence) < 0.05);
  // Two equally likely places of the same kind: say so through a lower confidence.
  const confidence = Math.round((rival ? best.confidence * 0.7 : best.confidence) * 100) / 100;
  if (confidence < MIN_LINK_CONFIDENCE) return undefined;
  return { placeId: best.placeId, confidence, method: best.method };
}
