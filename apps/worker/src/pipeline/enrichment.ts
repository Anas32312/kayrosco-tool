/**
 * AI enrichment behind a provider interface.
 *
 * - `fake` (default): deterministic rules, runs locally, costs nothing.
 * - `anthropic`: the Claude API (./enrichment-anthropic.ts). Paid, so it is used only
 *   when ENRICHMENT_PROVIDER=anthropic AND PAID_SERVICES_ENABLED=true.
 */
import { CATEGORIES, SUMMARY_LANGUAGES, type Category, type Source, type SpendPolicy } from '@hub/core';
import { detectLanguage, excerpt, fold, tokens } from './text.js';

/** One list for the worker, the API and the panel: the architecture's categories plus "other". */
export { CATEGORIES, type Category };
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
  beach: ['beach', 'plazh', 'plazhi', 'spiaggia', 'strand', 'sea', 'det', 'deti', 'mare', 'meer', 'swim', 'snorkel', 'bay', 'gji', 'riviera', 'island', 'ishull', 'sand', 'coast', 'bregdet', 'plazhe', 'plazhin', 'plazhit', 'bregu', 'bregun', 'bregdeti', 'bregdetit', 'ishulli', 'gjiri'],
  hiking: ['hike', 'hiking', 'trail', 'trek', 'trekking', 'mountain', 'mountains', 'mal', 'mali', 'malet', 'peak', 'pass', 'lake', 'liqen', 'liqeni', 'waterfall', 'ujevara', 'canyon', 'kanion', 'alps', 'alpet', 'forest', 'pyll', 'nature', 'natyra', 'wandern', 'montagna', 'escursione', 'shteg', 'malit', 'maleve', 'liqenit', 'lumi', 'lumit', 'lumin', 'shpella', 'shpelle', 'parku', 'park', 'natyror', 'natyrore', 'kanioni', 'ujevare'],
  food: ['food', 'ushqim', 'restaurant', 'restaurants', 'restorant', 'cuisine', 'kuzhina', 'byrek', 'seafood', 'fish', 'wine', 'vere', 'raki', 'taste', 'eat', 'dinner', 'breakfast', 'cafe', 'kafe', 'cibo', 'essen', 'ristorante'],
  nightlife: ['nightlife', 'club', 'bar', 'party', 'dj', 'cocktail', 'beachclub', 'night', 'nate', 'pub'],
  history: ['castle', 'kala', 'kalaja', 'museum', 'muze', 'muzeu', 'unesco', 'history', 'histori', 'ancient', 'church', 'kisha', 'mosque', 'xhami', 'ruins', 'heritage', 'ottoman', 'archaeological', 'arkeologjik', 'amphitheatre', 'bazaar', 'pazar', 'old town', 'storia', 'geschichte', 'kishe', 'xhamia', 'manastir', 'manastiri', 'kulla', 'kulle', 'keshtjella', 'keshtjelle', 'monument', 'monumente', 'monumentet', 'historik', 'historike', 'arkeologjike', 'trashegimi', 'trashegimise', 'mesjetar', 'mesjetare', 'osman', 'osmane', 'bizantin', 'bizantine'],
  hotel: ['hotel', 'hotels', 'hostel', 'resort', 'apartment', 'apartament', 'villa', 'airbnb', 'guesthouse', 'bujtina', 'camping', 'kamping', 'room', 'dhoma', 'stay', 'albergo'],
  event: ['festival', 'festivali', 'concert', 'koncert', 'event', 'eveniment', 'carnival', 'karnaval', 'fair', 'panair', 'marathon', 'maratona'],
};
const POSITIVE = ['beautiful', 'amazing', 'best', 'stunning', 'love', 'loved', 'great', 'perfect', 'paradise', 'wonderful', 'incredible', 'recommend', 'bukur', 'mrekullueshme', 'fantastik', 'bellissimo', 'bellissima', 'stupendo', 'wunderschon', 'toll', 'gem', 'breathtaking', 'crystal', 'delicious', 'friendly'];
const NEGATIVE = ['dirty', 'crowded', 'expensive', 'bad', 'worst', 'avoid', 'scam', 'terrible', 'disappointing', 'disappointed', 'trash', 'rude', 'overpriced', 'keq', 'pis', 'shtrenjte', 'sporco', 'caro', 'schmutzig', 'teuer', 'dangerous', 'noisy', 'garbage'];
const ALBANIA = ['albania', 'shqiperi', 'shqiperia', 'shqiperise', 'shqiperine', 'shqiptar', 'shqiptaret', 'albanien', 'albanie', 'albanian', 'shqiptare', 'tirana', 'tirane', 'sarande', 'saranda', 'ksamil', 'vlore', 'vlora', 'durres', 'berat', 'gjirokaster', 'gjirokastra', 'shkoder', 'theth', 'himare', 'himara', 'dhermi', 'valbone', 'korce', 'butrint', 'kruje', 'pogradec'];
// Albanian nouns change their ending with case and number ("turizëm", "turizmi", "turizmit"),
// and words are matched whole, so the common forms are listed.
const TRAVEL = ['travel', 'trip', 'visit', 'tourist', 'tourists', 'tourism', 'holiday', 'vacation', 'turizem', 'turizmi', 'turizmit', 'turizmin', 'turist', 'turiste', 'turistet', 'turisteve', 'turistik', 'turistike', 'vizitor', 'vizitore', 'vizitoret', 'vizitoreve', 'destinacion', 'destinacione', 'destinacioni', 'destinacionet', 'destinacioneve', 'pushime', 'pushimet', 'udhetim', 'udhetime', 'viaggio', 'vacanza', 'urlaub', 'reise', 'guide', 'explore', 'destination', 'destinations'];
function albanianSite(url: string): boolean {
  try {
    return new URL(url).hostname.toLowerCase().endsWith('.al');
  } catch {
    return false;
  }
}

/**
 * An organisation's own paperwork, which its news feed carries next to its articles: job
 * vacancies, who was hired, tenders. It names Albania and tourism and is of no use to a visitor.
 */
const NOTICES = ['vend te lire pune', 'njoftim fituesi', 'njoftim per mbyllje procedure', 'procedure prokurimi', 'ftese per oferte', 'job vacancy', 'vacancy announcement', 'call for tenders', 'procurement notice'];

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

    // A page on an Albanian site (.al) describing a beach or a church is about Albania
    // even when it never says the country's name.
    const aboutAlbania = count(ALBANIA) > 0 || Boolean(input.placeName) || (input.source === 'web' && albanianSite(input.url));
    const aboutTravel = top.hits > 0 || count(TRAVEL) > 0;
    const relevant = aboutAlbania && aboutTravel && count(NOTICES) === 0;

    // Useful to a tourist: says something (length), about a known place, on topic.
    const length = Math.min(1, words.length / 60);
    const quality = Math.round(Math.min(1, 0.15 + 0.35 * length + (input.placeName ? 0.2 : 0) + (top.hits > 0 ? 0.15 : 0) + (aboutAlbania ? 0.15 : 0)) * (relevant ? 1 : 0.4) * 100) / 100;

    // The text often starts with the title already (video title + description): say it once.
    const title = input.title?.trim() ?? '';
    // (A web page repeats it twice: the page title, then the article's own heading.)
    let body = input.text.trimStart();
    // Only a title standing on its own line is a repeat. "Berat Castle stands above..."
    // is the article's first sentence: cutting the title off it leaves half a sentence.
    while (title && body.startsWith(title) && /^[ \t]*(\n|$)/.test(body.slice(title.length))) body = body.slice(title.length).trimStart();
    // "Old Church (Laç)" as a title, "Old Church stands..." as the first words.
    const bareTitle = title.replace(/\s*\([^)]*\)\s*$/, '');
    const opensWithTitle = Boolean(bareTitle) && body.startsWith(bareTitle);
    const lead = opensWithTitle ? '' : title && !/[.!?…]$/.test(title) ? `${title}.` : title;
    const summary = excerpt([lead, body].filter(Boolean).join(' ').replace(/#[\p{L}\p{N}_]+/gu, '').replace(/\s+/g, ' '), SUMMARY_MAX_CHARS);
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
