/**
 * AI enrichment behind a provider interface.
 *
 * - `fake` (default): deterministic rules, runs locally, costs nothing.
 * - `anthropic`: the Claude API (./enrichment-anthropic.ts). Paid, so it is used only
 *   when ENRICHMENT_PROVIDER=anthropic AND PAID_SERVICES_ENABLED=true.
 */
import { SUMMARY_LANGUAGES, type Source, type SpendPolicy } from '@hub/core';
import { detectLanguage, excerpt, fold, tokens } from './text.js';

export const CATEGORIES = ['beach', 'nature', 'culture', 'food', 'nightlife', 'accommodation', 'activity', 'event', 'city', 'transport', 'other'] as const;
export type Category = (typeof CATEGORIES)[number];
export type SummaryLanguage = (typeof SUMMARY_LANGUAGES)[number];

export interface EnrichmentInput {
  source: Source;
  url: string;
  title?: string;
  text: string;
  language?: string;
  hashtags: string[];
  /** Name of the linked place, when there is one. */
  placeName?: string;
}

export interface EnrichmentResult {
  category: Category;
  /** -1 (negative) .. 1 (positive). */
  sentiment: number;
  /** One short summary per language. */
  summaries: Record<SummaryLanguage, string>;
  /** 0..1: how useful the item is for a tourist. Orders the review queue. */
  quality: number;
  language: string;
  topics: string[];
  /** Is it about travel in Albania at all. */
  relevant: boolean;
}

export interface EnrichmentProvider {
  readonly id: 'fake' | 'anthropic';
  /** Stored with each enrichment, so results from different models can be told apart. */
  readonly model: string;
  readonly version: string;
  readonly billing: 'free' | 'paid';
  enrich(input: EnrichmentInput, options?: { signal?: AbortSignal }): Promise<EnrichmentResult>;
}

export class EnrichmentError extends Error {
  constructor(
    message: string,
    /** Worth another try later (rate limit, overload) as opposed to a permanent failure. */
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'EnrichmentError';
  }
}

export const SUMMARY_MAX_CHARS = 280;

const KEYWORDS: Record<Exclude<Category, 'other'>, readonly string[]> = {
  beach: ['beach', 'plazh', 'plazhi', 'spiaggia', 'strand', 'sea', 'det', 'deti', 'mare', 'meer', 'swim', 'snorkel', 'bay', 'gji', 'riviera', 'island', 'ishull', 'sand'],
  nature: ['mountain', 'mal', 'mali', 'hike', 'hiking', 'trail', 'lake', 'liqen', 'liqeni', 'river', 'lum', 'waterfall', 'ujevara', 'canyon', 'kanion', 'park', 'alps', 'alpet', 'forest', 'pyll', 'nature', 'natyra', 'wandern', 'montagna'],
  culture: ['castle', 'kala', 'kalaja', 'museum', 'muze', 'muzeu', 'unesco', 'history', 'histori', 'ancient', 'church', 'kisha', 'mosque', 'xhami', 'ruins', 'heritage', 'ottoman', 'archaeological', 'arkeologjik', 'amphitheatre', 'bazaar', 'pazar'],
  food: ['food', 'ushqim', 'restaurant', 'restorant', 'cuisine', 'kuzhina', 'byrek', 'seafood', 'wine', 'vere', 'raki', 'taste', 'eat', 'dinner', 'breakfast', 'cafe', 'kafe', 'cibo', 'essen', 'ristorante'],
  nightlife: ['nightlife', 'club', 'bar', 'party', 'dj', 'cocktail', 'beachclub', 'night', 'nate', 'pub'],
  accommodation: ['hotel', 'hostel', 'resort', 'apartment', 'apartament', 'villa', 'airbnb', 'guesthouse', 'bujtina', 'camping', 'kamping', 'room', 'dhoma', 'stay'],
  activity: ['kayak', 'boat', 'varke', 'tour', 'ture', 'diving', 'rafting', 'paragliding', 'cycling', 'bike', 'excursion', 'ekskursion', 'cruise', 'safari', 'zipline', 'sup'],
  event: ['festival', 'festivali', 'concert', 'koncert', 'event', 'eveniment', 'carnival', 'karnaval', 'fair', 'panair', 'marathon', 'maratona'],
  city: ['city', 'qytet', 'qyteti', 'square', 'sheshi', 'downtown', 'boulevard', 'bulevard', 'promenade', 'shetitore', 'old town', 'neighbourhood', 'lagje', 'stadt', 'citta'],
  transport: ['bus', 'autobus', 'ferry', 'traget', 'airport', 'aeroport', 'taxi', 'road', 'rruga', 'border', 'kufi', 'car rental', 'drive', 'train', 'tren', 'furgon'],
};
const POSITIVE = ['beautiful', 'amazing', 'best', 'stunning', 'love', 'loved', 'great', 'perfect', 'paradise', 'wonderful', 'incredible', 'recommend', 'bukur', 'mrekullueshme', 'fantastik', 'bellissimo', 'bellissima', 'stupendo', 'wunderschon', 'toll', 'gem', 'breathtaking', 'crystal', 'delicious', 'friendly'];
const NEGATIVE = ['dirty', 'crowded', 'expensive', 'bad', 'worst', 'avoid', 'scam', 'terrible', 'disappointing', 'disappointed', 'trash', 'rude', 'overpriced', 'keq', 'pis', 'shtrenjte', 'sporco', 'caro', 'schmutzig', 'teuer', 'dangerous', 'noisy', 'garbage'];
const ALBANIA = ['albania', 'shqiperi', 'shqiperia', 'albanien', 'albanie', 'albanian', 'shqiptare', 'tirana', 'tirane', 'sarande', 'saranda', 'ksamil', 'vlore', 'vlora', 'durres', 'berat', 'gjirokaster', 'gjirokastra', 'shkoder', 'theth', 'himare', 'himara', 'dhermi', 'valbone', 'korce', 'butrint', 'kruje', 'pogradec'];
const TRAVEL = ['travel', 'trip', 'visit', 'tourist', 'tourism', 'holiday', 'vacation', 'turizem', 'pushime', 'udhetim', 'viaggio', 'vacanza', 'urlaub', 'reise', 'guide', 'explore', 'destination'];

/**
 * Deterministic stand-in for the AI step: keyword rules, no model, no network. The
 * same input always gives the same output. It does not translate: every language gets
 * the same extractive summary, in the item's own language. Reviewers see the model
 * name ("fake-deterministic") next to the result.
 */
export class FakeEnrichmentProvider implements EnrichmentProvider {
  readonly id = 'fake' as const;
  readonly model = 'fake-deterministic';
  readonly version = '1';
  readonly billing = 'free' as const;

  async enrich(input: EnrichmentInput): Promise<EnrichmentResult> {
    const all = [input.title, input.text, input.hashtags.join(' '), input.placeName].filter(Boolean).join('\n');
    const folded = ` ${fold(all)} `;
    const words = tokens(all);
    const wordSet = new Set(words);
    const has = (term: string) => (term.includes(' ') ? folded.includes(` ${term} `) : wordSet.has(term));
    const count = (terms: readonly string[]) => terms.reduce((n, t) => n + (has(t) ? 1 : 0), 0);

    const scores = (Object.keys(KEYWORDS) as (keyof typeof KEYWORDS)[]).map((category) => ({ category, hits: count(KEYWORDS[category]) }));
    // Highest count wins; ties go to the category listed first, so the result is stable.
    const top = scores.reduce((best, s) => (s.hits > best.hits ? s : best), { category: 'other' as Category, hits: 0 });
    const topics = scores.filter((s) => s.hits > 0).sort((a, b) => b.hits - a.hits).slice(0, 3).map((s) => s.category);

    const positive = count(POSITIVE);
    const negative = count(NEGATIVE);
    const sentiment = positive + negative === 0 ? 0 : Math.round(((positive - negative) / (positive + negative)) * 100) / 100;

    const aboutAlbania = count(ALBANIA) > 0 || Boolean(input.placeName);
    const aboutTravel = top.hits > 0 || count(TRAVEL) > 0;
    const relevant = aboutAlbania && aboutTravel;

    // Useful to a tourist: says something (length), about a known place, on topic.
    const length = Math.min(1, words.length / 60);
    const quality = Math.round(Math.min(1, 0.15 + 0.35 * length + (input.placeName ? 0.2 : 0) + (top.hits > 0 ? 0.15 : 0) + (aboutAlbania ? 0.15 : 0)) * (relevant ? 1 : 0.4) * 100) / 100;

    const summary = excerpt([input.title, input.text].filter(Boolean).join('. ').replace(/#[\p{L}\p{N}_]+/gu, '').replace(/\s+/g, ' '), SUMMARY_MAX_CHARS);
    const summaries = Object.fromEntries(SUMMARY_LANGUAGES.map((l) => [l, summary])) as Record<SummaryLanguage, string>;

    return { category: top.category, sentiment, summaries, quality, language: input.language ?? detectLanguage(all) ?? 'und', topics, relevant };
  }
}

export interface EnrichmentConfig {
  ENRICHMENT_PROVIDER: 'fake' | 'anthropic';
  ANTHROPIC_API_KEY?: string | undefined;
  ANTHROPIC_MODEL: string;
  ANTHROPIC_EFFORT: 'low' | 'medium' | 'high';
}

/**
 * Picks the provider from one setting, ENRICHMENT_PROVIDER. Asking for the paid one
 * while paid services are off is refused and logged, and the free one is used instead,
 * so the pipeline keeps running and nothing is spent.
 */
export async function createEnrichmentProvider(config: EnrichmentConfig, spend: SpendPolicy): Promise<EnrichmentProvider> {
  if (config.ENRICHMENT_PROVIDER !== 'anthropic') return new FakeEnrichmentProvider();
  if (!spend.paidServicesEnabled) {
    spend.refuse('Claude API enrichment (ENRICHMENT_PROVIDER=anthropic); using the free deterministic provider instead');
    return new FakeEnrichmentProvider();
  }
  if (!config.ANTHROPIC_API_KEY) throw new Error('ENRICHMENT_PROVIDER=anthropic needs ANTHROPIC_API_KEY');
  // Loaded only when used, so the SDK is not needed to run in zero-spend mode.
  const { AnthropicEnrichmentProvider } = await import('./enrichment-anthropic.js');
  return new AnthropicEnrichmentProvider({ apiKey: config.ANTHROPIC_API_KEY, model: config.ANTHROPIC_MODEL, effort: config.ANTHROPIC_EFFORT, spend });
}
