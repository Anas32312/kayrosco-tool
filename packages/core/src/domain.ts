/** Shared domain vocabulary. The database enums in @hub/db are built from these lists. */

export const SOURCES = ['youtube', 'google_places', 'tiktok', 'instagram', 'facebook', 'x', 'web', 'open_data'] as const;
export type Source = (typeof SOURCES)[number];

/** Sources where direct (tier 3) scraping is never allowed. */
export const TIER3_FORBIDDEN_SOURCES: readonly Source[] = ['youtube', 'google_places', 'tiktok', 'instagram', 'facebook'];

/** 1 official API, 2 paid provider, 3 direct fetch. */
export const CONNECTOR_TIERS = [1, 2, 3] as const;
export type ConnectorTier = (typeof CONNECTOR_TIERS)[number];

export const WATCH_TARGET_KINDS = ['keyword', 'hashtag', 'account', 'place', 'site'] as const;
export type WatchTargetKind = (typeof WATCH_TARGET_KINDS)[number];

export const CONTENT_TYPES = ['video', 'post', 'article', 'event'] as const;
export type ContentType = (typeof CONTENT_TYPES)[number];

export const CONTENT_STATUSES = ['processing', 'in_review', 'published', 'rejected', 'unpublished', 'taken_down'] as const;
export type ContentStatus = (typeof CONTENT_STATUSES)[number];

export const CIRCUIT_STATES = ['closed', 'open', 'half_open'] as const;
export type CircuitState = (typeof CIRCUIT_STATES)[number];

export const RUN_STATUSES = ['running', 'succeeded', 'failed'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const MODERATION_ACTIONS = ['approve', 'edit', 'reject', 'merge', 'change_place', 'unpublish'] as const;
export type ModerationAction = (typeof MODERATION_ACTIONS)[number];

export const TAKEDOWN_SCOPES = ['author', 'item', 'place'] as const;
export type TakedownScope = (typeof TAKEDOWN_SCOPES)[number];

export const TAKEDOWN_STATUSES = ['received', 'in_progress', 'done', 'rejected'] as const;
export type TakedownStatus = (typeof TAKEDOWN_STATUSES)[number];

/** Takedowns must be completed within this many hours of receipt. */
export const TAKEDOWN_DEADLINE_HOURS = 72;

/** The architecture's seven categories, plus "other" for items that fit none of them. */
export const CATEGORIES = ['beach', 'hiking', 'food', 'nightlife', 'history', 'hotel', 'event', 'other'] as const;
export type Category = (typeof CATEGORIES)[number];

/** Summary languages: Albanian, English, Italian, German. */
export const SUMMARY_LANGUAGES = ['sq', 'en', 'it', 'de'] as const;
export type SummaryLanguage = (typeof SUMMARY_LANGUAGES)[number];

export type LocalisedText = Partial<Record<SummaryLanguage, string>> & { sq: string };
