/**
 * Scheduling rules from the architecture document ("Scheduling"). Pure functions: the
 * worker applies them, the panel will show and edit them.
 */
import type { Source, WatchTargetKind } from './domain.js';

export const DATA_TYPES = ['trending', 'account_posts', 'engagement', 'reviews', 'place_facts', 'site'] as const;
export type DataType = (typeof DATA_TYPES)[number];

export interface ScheduleRule {
  /** Minutes between runs outside high season. */
  normalMinutes: number;
  /** Minutes between runs in high season (June to September). */
  highSeasonMinutes: number;
}

const HOUR = 60;
const DAY = 24 * HOUR;

/** Default frequency per data type. The operator can override each from the panel. */
export const DEFAULT_SCHEDULE: Record<DataType, ScheduleRule> = {
  // Trending hashtags and keywords: every 6 hours, every 3 in high season.
  trending: { normalMinutes: 6 * HOUR, highSeasonMinutes: 3 * HOUR },
  // New posts from watched accounts: daily, every 6 hours in high season.
  account_posts: { normalMinutes: DAY, highSeasonMinutes: 6 * HOUR },
  // Engagement refresh for items under 30 days old: every 3 days, daily in high season.
  engagement: { normalMinutes: 3 * DAY, highSeasonMinutes: DAY },
  // Reviews and ratings: every 3 days, daily in high season.
  reviews: { normalMinutes: 3 * DAY, highSeasonMinutes: DAY },
  // Static place facts: weekly all year.
  place_facts: { normalMinutes: 7 * DAY, highSeasonMinutes: 7 * DAY },
  // Blogs and news sites: daily all year.
  site: { normalMinutes: DAY, highSeasonMinutes: DAY },
};

/** Engagement is refreshed only for items younger than this. */
export const ENGAGEMENT_MAX_AGE_DAYS = 30;
/** Jitter of up to 10% spreads jobs so they do not all hit a source at once. */
export const JITTER_RATIO = 0.1;
/** No target runs more often than this, whatever the weights say. */
export const MIN_INTERVAL_MINUTES = 15;
export const SEASON_TIME_ZONE = 'Europe/Tirane';

export type Season = 'normal' | 'highSeason';

/** High season is June to September, by the calendar in Albania. */
export function seasonAt(at: Date, timeZone: string = SEASON_TIME_ZONE): Season {
  const month = Number(new Intl.DateTimeFormat('en-US', { timeZone, month: 'numeric' }).format(at));
  return month >= 6 && month <= 9 ? 'highSeason' : 'normal';
}

/** Which schedule a watch target follows. */
export function dataTypeFor(kind: WatchTargetKind, source: Source): DataType {
  switch (kind) {
    case 'account':
      return 'account_posts';
    case 'site':
      return 'site';
    case 'place':
      return source === 'google_places' ? 'place_facts' : 'reviews';
    case 'hashtag':
    case 'keyword':
      // On Google Places a keyword finds place IDs, which change slowly.
      return source === 'google_places' ? 'place_facts' : 'trending';
  }
}

/** Per-tenant settings the operator controls. Stored in tenants.settings. */
export interface TenantSettings {
  /** Overrides of the default frequency per data type. */
  intervals?: Partial<Record<DataType, Partial<ScheduleRule>>>;
  /**
   * Priority by city and season. 2 means twice as often, 0.5 half as often.
   * Keys are city names; matching ignores case and accents ("Sarandë" = "sarande").
   */
  cityWeights?: Record<string, Partial<Record<Season, number>>>;
  /** Money caps for the whole tenant, in cents. */
  budget?: { dailyCents?: number; monthlyCents?: number };
  /** Who must use two-factor sign-in. Absent means "none". See roles.ts, twoFactorRequired. */
  requireTwoFactor?: 'none' | 'admins' | 'everyone';
}

export function cityKey(city: string): string {
  return city
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim();
}

/** "30m", "6h", "3d" to minutes; null when the text is not an interval. */
export function parseInterval(text: string | null | undefined): number | null {
  const match = /^\s*(\d+)\s*([mhd])\s*$/i.exec(text ?? '');
  if (!match) return null;
  const n = Number(match[1]);
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  const unit = match[2]!.toLowerCase();
  return n * (unit === 'm' ? 1 : unit === 'h' ? HOUR : DAY);
}

export interface IntervalInput {
  dataType: DataType;
  at: Date;
  settings?: TenantSettings | undefined;
  city?: string | null | undefined;
  /** The target's own schedule ("6h"). When set and valid it wins over everything else. */
  override?: string | null | undefined;
}

const positive = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

/** Minutes until a target's next run, before jitter. */
export function intervalMinutes(input: IntervalInput): number {
  const override = parseInterval(input.override);
  if (override !== null) return Math.max(MIN_INTERVAL_MINUTES, override);

  const season = seasonAt(input.at);
  const key = season === 'highSeason' ? 'highSeasonMinutes' : 'normalMinutes';
  const custom = input.settings?.intervals?.[input.dataType]?.[key];
  const base = positive(custom) ? custom : DEFAULT_SCHEDULE[input.dataType][key];

  let weight = 1;
  if (input.city && input.settings?.cityWeights) {
    const wanted = cityKey(input.city);
    for (const [city, weights] of Object.entries(input.settings.cityWeights)) {
      if (cityKey(city) === wanted && positive(weights[season])) weight = weights[season];
    }
  }
  weight = Math.min(10, Math.max(0.1, weight));
  return Math.max(MIN_INTERVAL_MINUTES, Math.round(base / weight));
}

/** When the target should next run: the interval plus up to 10% jitter. `random` is 0..1. */
export function nextRunAt(from: Date, minutes: number, random: number): Date {
  const jitter = Math.min(1, Math.max(0, random)) * JITTER_RATIO;
  return new Date(from.getTime() + Math.round(minutes * 60_000 * (1 + jitter)));
}
