/**
 * Data model from the architecture document. Every table except `tenants` itself carries
 * tenant_id; row-level security is added in migrations/0001_rls_and_roles.sql and a test
 * (test/rls.test.ts) fails if a tenant table is ever left without it.
 */
import {
  CIRCUIT_STATES,
  CONTENT_STATUSES,
  CONTENT_TYPES,
  MODERATION_ACTIONS,
  ROLES,
  RUN_STATUSES,
  SOURCES,
  TAKEDOWN_SCOPES,
  TAKEDOWN_STATUSES,
  WATCH_TARGET_KINDS,
} from '@hub/core';
import type { TenantSettings } from '@hub/core';
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  geometry,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  real,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  vector,
} from 'drizzle-orm/pg-core';

/** Embedding width. Decided for real in M4 (docs/adr/0005); the column is empty until then. */
export const EMBEDDING_DIMENSIONS = 1024;

export const userRole = pgEnum('user_role', ROLES);
export const sourceEnum = pgEnum('source', SOURCES);
export const watchTargetKind = pgEnum('watch_target_kind', WATCH_TARGET_KINDS);
export const contentType = pgEnum('content_type', CONTENT_TYPES);
export const contentStatus = pgEnum('content_status', CONTENT_STATUSES);
export const circuitState = pgEnum('circuit_state', CIRCUIT_STATES);
export const runStatus = pgEnum('run_status', RUN_STATUSES);
export const moderationAction = pgEnum('moderation_action', MODERATION_ACTIONS);
export const takedownScope = pgEnum('takedown_scope', TAKEDOWN_SCOPES);
export const takedownStatus = pgEnum('takedown_status', TAKEDOWN_STATUSES);

const id = () => uuid('id').primaryKey().defaultRandom();
const ts = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = () => ts('created_at').notNull().defaultNow();
const tenantId = () =>
  uuid('tenant_id')
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' });

// ---------------------------------------------------------------- tenants, users

export const tenants = pgTable('tenants', {
  id: id(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  /** Operator settings: schedule overrides, city weights, tenant budget. */
  settings: jsonb('settings').$type<TenantSettings>().notNull().default({}),
  createdAt: createdAt(),
});

export const users = pgTable(
  'users',
  {
    id: id(),
    tenantId: tenantId(),
    email: text('email').notNull(),
    displayName: text('display_name').notNull(),
    passwordHash: text('password_hash').notNull(),
    role: userRole('role').notNull().default('viewer'),
    active: boolean('active').notNull().default(true),
    /** Two-factor sign-in (TOTP): the shared secret, encrypted by the API. Set at setup, in force once totpEnabledAt is set. */
    totpSecret: text('totp_secret'),
    totpEnabledAt: ts('totp_enabled_at'),
    /** The last 30-second step a code was accepted for: a code cannot be used twice. */
    totpLastStep: bigint('totp_last_step', { mode: 'number' }),
    /** SHA-256 of each unused recovery code. */
    totpRecoveryHashes: jsonb('totp_recovery_hashes').$type<string[]>().notNull().default([]),
    /** Sign-ins made before this moment are no longer accepted (set when the password changes or two-factor is reset). */
    sessionsValidFrom: ts('sessions_valid_from'),
    lastLoginAt: ts('last_login_at'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('users_email_unique').on(sql`lower(${t.email})`), index('users_tenant_idx').on(t.tenantId)],
);

// ---------------------------------------------------------------- places

export const places = pgTable(
  'places',
  {
    id: id(),
    tenantId: tenantId(),
    slug: text('slug').notNull(),
    /** Name per language: { sq, en, it, de, ... }. */
    names: jsonb('names').$type<Record<string, string>>().notNull(),
    /** city, village, beach, attraction, hotel, restaurant ... free text in v1. */
    type: text('type').notNull(),
    city: text('city'),
    region: text('region'),
    geom: geometry('geom', { type: 'point', mode: 'xy', srid: 4326 }),
    /** Other spellings and hashtags people use for the place ("ksamili", "ksamilbeach"). Used for place linking. */
    aliases: jsonb('aliases').$type<string[]>().notNull().default([]),
    googlePlaceId: text('google_place_id'),
    /** When the Google place ID was entered or last confirmed. Google asks for a refresh after 12 months. */
    googlePlaceIdCheckedAt: ts('google_place_id_checked_at'),
    osmId: text('osm_id'),
    active: boolean('active').notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('places_tenant_slug_unique').on(t.tenantId, t.slug),
    index('places_geom_idx').using('gist', t.geom),
    index('places_google_place_idx').on(t.tenantId, t.googlePlaceId),
  ],
);

/**
 * A place the catalogue might gain, found in collected content: a page from a site
 * section marked as describing places. Nothing here is used for linking or shown to
 * websites until a person accepts it (it becomes a place) or merges it into one.
 */
export const placeProposals = pgTable(
  'place_proposals',
  {
    id: id(),
    tenantId: tenantId(),
    /** As the source wrote it, e.g. "Xhamia e Plumbit". */
    name: text('name').notNull(),
    type: text('type').notNull(),
    /** The city the page was linked to when collected, if any. */
    city: text('city'),
    /** The page that describes the place. One proposal per page, ever: a rejected one is not proposed again. */
    sourceUrl: text('source_url').notNull(),
    /** proposed, accepted, merged, rejected */
    status: text('status').notNull().default('proposed'),
    /** The place it became or was merged into. */
    placeId: uuid('place_id').references(() => places.id, { onDelete: 'set null' }),
    decidedBy: uuid('decided_by').references(() => users.id, { onDelete: 'set null' }),
    decidedAt: ts('decided_at'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('place_proposals_source_unique').on(t.tenantId, t.sourceUrl), index('place_proposals_status_idx').on(t.tenantId, t.status)],
);

// ---------------------------------------------------------------- collection

export const watchTargets = pgTable(
  'watch_targets',
  {
    id: id(),
    tenantId: tenantId(),
    kind: watchTargetKind('kind').notNull(),
    source: sourceEnum('source').notNull(),
    /** The keyword, hashtag (without #), account handle, or site URL. Empty for kind = place. */
    value: text('value').notNull().default(''),
    placeId: uuid('place_id').references(() => places.id, { onDelete: 'cascade' }),
    city: text('city'),
    /**
     * Set on a site target whose pages each describe one place (a site's "attractions" or
     * "cities" section): the type those places have. Each collected page is then proposed
     * as a place for a person to accept. Null: the pages are ordinary articles.
     */
    placesType: text('places_type'),
    /** Own interval such as "30m", "6h" or "3d"; null means the default for the data type. */
    schedule: text('schedule'),
    active: boolean('active').notNull().default(true),
    lastRunAt: ts('last_run_at'),
    /** Null means due now. Set by the scheduler after each enqueue. */
    nextRunAt: ts('next_run_at'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('watch_targets_unique').on(
      t.tenantId,
      t.source,
      t.kind,
      t.value,
      sql`coalesce(${t.placeId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
    ),
    index('watch_targets_active_idx').on(t.tenantId, t.active),
    index('watch_targets_due_idx').on(t.active, t.nextRunAt),
  ],
);

export const connectors = pgTable(
  'connectors',
  {
    id: id(),
    tenantId: tenantId(),
    /** Connector id from the code registry, e.g. "youtube.api", "tiktok.apify". */
    key: text('key').notNull(),
    source: sourceEnum('source').notNull(),
    tier: smallint('tier').notNull(),
    enabled: boolean('enabled').notNull().default(false),
    dailyBudgetCents: integer('daily_budget_cents'),
    monthlyBudgetCents: integer('monthly_budget_cents'),
    rateLimitPerMinute: integer('rate_limit_per_minute'),
    circuitState: circuitState('circuit_state').notNull().default('closed'),
    circuitOpenedAt: ts('circuit_opened_at'),
    /** Router score from the last 30 days of runs. */
    score: real('score'),
    /** Person who rechecks the platform terms each quarter. */
    ownerUserId: uuid('owner_user_id').references(() => users.id, { onDelete: 'set null' }),
    termsCheckedAt: ts('terms_checked_at'),
    config: jsonb('config').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('connectors_tenant_key_unique').on(t.tenantId, t.key),
    check('connectors_tier_check', sql`${t.tier} in (1, 2, 3)`),
  ],
);

export const collectionRuns = pgTable(
  'collection_runs',
  {
    id: id(),
    tenantId: tenantId(),
    targetId: uuid('target_id')
      .notNull()
      .references(() => watchTargets.id, { onDelete: 'cascade' }),
    connectorId: uuid('connector_id')
      .notNull()
      .references(() => connectors.id, { onDelete: 'cascade' }),
    status: runStatus('status').notNull().default('running'),
    startedAt: ts('started_at').notNull().defaultNow(),
    finishedAt: ts('finished_at'),
    itemsFound: integer('items_found').notNull().default(0),
    itemsNew: integer('items_new').notNull().default(0),
    /** Money cost in cents; fractional because provider prices are per 1,000 results. */
    costCents: numeric('cost_cents', { precision: 12, scale: 4 }).notNull().default('0'),
    quotaUnits: integer('quota_units').notNull().default(0),
    error: text('error'),
  },
  (t) => [
    index('collection_runs_connector_idx').on(t.connectorId, t.startedAt),
    index('collection_runs_target_idx').on(t.targetId, t.startedAt),
  ],
);

export const cursors = pgTable(
  'cursors',
  {
    id: id(),
    tenantId: tenantId(),
    targetId: uuid('target_id')
      .notNull()
      .references(() => watchTargets.id, { onDelete: 'cascade' }),
    connectorId: uuid('connector_id')
      .notNull()
      .references(() => connectors.id, { onDelete: 'cascade' }),
    lastSeenId: text('last_seen_id'),
    lastSeenAt: ts('last_seen_at'),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('cursors_target_connector_unique').on(t.targetId, t.connectorId)],
);

// ---------------------------------------------------------------- content

export const authors = pgTable(
  'authors',
  {
    id: id(),
    tenantId: tenantId(),
    source: sourceEnum('source').notNull(),
    handle: text('handle').notNull(),
    displayName: text('display_name'),
    profileUrl: text('profile_url'),
    followers: bigint('followers', { mode: 'number' }),
    /** 0..1, earned through approved content; feeds auto-publish rules. */
    trust: real('trust').notNull().default(0),
    /** Set by a takedown: the author is never collected again. */
    blocked: boolean('blocked').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('authors_unique').on(t.tenantId, t.source, t.handle)],
);

export const contentItems = pgTable(
  'content_items',
  {
    id: id(),
    tenantId: tenantId(),
    type: contentType('type').notNull(),
    source: sourceEnum('source').notNull(),
    externalId: text('external_id').notNull(),
    url: text('url').notNull(),
    embedUrl: text('embed_url'),
    title: text('title'),
    text: text('text'),
    language: text('language'),
    publishedAt: ts('published_at'),
    authorId: uuid('author_id').references(() => authors.id, { onDelete: 'set null' }),
    /** The watch target whose run first brought the item in. */
    targetId: uuid('target_id').references(() => watchTargets.id, { onDelete: 'set null' }),
    placeId: uuid('place_id').references(() => places.id, { onDelete: 'set null' }),
    /** 0..1, how sure place linking is; null when no place was found. */
    placeConfidence: real('place_confidence'),
    /** How the place was found: hashtag, title, text, target. */
    placeMethod: text('place_method'),
    hashtags: jsonb('hashtags').$type<string[]>().notNull().default([]),
    /** Link to the platform's own thumbnail. Never a copy of ours. */
    thumbnailUrl: text('thumbnail_url'),
    /** Source-specific facts needed for display rules (duration, embeddable, madeForKids ...). */
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    /** 64-bit similarity hash of the text (hex), for near-duplicate detection. */
    simhash: text('simhash'),
    quality: real('quality'),
    status: contentStatus('status').notNull().default('processing'),
    /** Object-storage key of the raw payload: the replay point. */
    rawKey: text('raw_key'),
    /** Retention timer (YouTube 30-day refresh, others 24 months). */
    refreshedAt: ts('refreshed_at').notNull().defaultNow(),
    /** Last engagement snapshot taken; null means never. */
    engagementRefreshedAt: ts('engagement_refreshed_at'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('content_items_source_external_unique').on(t.tenantId, t.source, t.externalId),
    index('content_items_status_idx').on(t.tenantId, t.status),
    index('content_items_place_idx').on(t.placeId, t.status, t.publishedAt),
    index('content_items_author_idx').on(t.authorId),
  ],
);

/** One item seen on several platforms after near-duplicate merging. */
export const contentSources = pgTable(
  'content_sources',
  {
    id: id(),
    tenantId: tenantId(),
    contentItemId: uuid('content_item_id')
      .notNull()
      .references(() => contentItems.id, { onDelete: 'cascade' }),
    source: sourceEnum('source').notNull(),
    externalId: text('external_id').notNull(),
    url: text('url').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('content_sources_unique').on(t.tenantId, t.source, t.externalId),
    index('content_sources_item_idx').on(t.contentItemId),
  ],
);

export const engagementSnapshots = pgTable(
  'engagement_snapshots',
  {
    id: id(),
    tenantId: tenantId(),
    contentItemId: uuid('content_item_id')
      .notNull()
      .references(() => contentItems.id, { onDelete: 'cascade' }),
    at: ts('at').notNull().defaultNow(),
    views: bigint('views', { mode: 'number' }),
    likes: bigint('likes', { mode: 'number' }),
    comments: bigint('comments', { mode: 'number' }),
    shares: bigint('shares', { mode: 'number' }),
  },
  (t) => [index('engagement_snapshots_item_at_idx').on(t.contentItemId, t.at)],
);

export const enrichments = pgTable(
  'enrichments',
  {
    id: id(),
    tenantId: tenantId(),
    contentItemId: uuid('content_item_id')
      .notNull()
      .references(() => contentItems.id, { onDelete: 'cascade' }),
    model: text('model').notNull(),
    version: text('version').notNull(),
    category: text('category'),
    sentiment: real('sentiment'),
    /** { sq, en, it, de } summaries. */
    summaries: jsonb('summaries').$type<Record<string, string>>(),
    quality: real('quality'),
    language: text('language'),
    topics: jsonb('topics').$type<string[]>(),
    /** Which model produced the embedding; vectors from different models are not comparable. */
    embeddingModel: text('embedding_model'),
    embedding: vector('embedding', { dimensions: EMBEDDING_DIMENSIONS }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('enrichments_item_model_version_unique').on(t.contentItemId, t.model, t.version)],
);

/** Reviews, only from sources whose terms allow storage (not Google Places). */
export const reviews = pgTable(
  'reviews',
  {
    id: id(),
    tenantId: tenantId(),
    placeId: uuid('place_id')
      .notNull()
      .references(() => places.id, { onDelete: 'cascade' }),
    source: sourceEnum('source').notNull(),
    externalId: text('external_id').notNull(),
    rating: numeric('rating', { precision: 2, scale: 1 }),
    text: text('text'),
    authorId: uuid('author_id').references(() => authors.id, { onDelete: 'set null' }),
    url: text('url'),
    publishedAt: ts('published_at'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('reviews_source_external_unique').on(t.tenantId, t.source, t.externalId),
    index('reviews_place_idx').on(t.placeId, t.publishedAt),
  ],
);

// ---------------------------------------------------------------- moderation, audit, GDPR

/** Review-queue history. Append-only for the app role. */
export const moderationActions = pgTable(
  'moderation_actions',
  {
    id: id(),
    tenantId: tenantId(),
    contentItemId: uuid('content_item_id')
      .notNull()
      .references(() => contentItems.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    action: moderationAction('action').notNull(),
    note: text('note'),
    at: ts('at').notNull().defaultNow(),
  },
  (t) => [index('moderation_actions_item_idx').on(t.contentItemId, t.at)],
);

/** Every change made in the panel. Append-only for the app role. */
export const auditLog = pgTable(
  'audit_log',
  {
    id: id(),
    tenantId: tenantId(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    action: text('action').notNull(),
    entity: text('entity').notNull(),
    entityId: text('entity_id'),
    before: jsonb('before'),
    after: jsonb('after'),
    ip: text('ip'),
    at: ts('at').notNull().defaultNow(),
  },
  (t) => [index('audit_log_tenant_at_idx').on(t.tenantId, t.at), index('audit_log_entity_idx').on(t.tenantId, t.entity, t.entityId)],
);

export const takedownRequests = pgTable(
  'takedown_requests',
  {
    id: id(),
    tenantId: tenantId(),
    requester: text('requester').notNull(),
    requesterContact: text('requester_contact'),
    scope: takedownScope('scope').notNull(),
    authorId: uuid('author_id').references(() => authors.id, { onDelete: 'set null' }),
    contentItemId: uuid('content_item_id').references(() => contentItems.id, { onDelete: 'set null' }),
    placeId: uuid('place_id').references(() => places.id, { onDelete: 'set null' }),
    reason: text('reason'),
    status: takedownStatus('status').notNull().default('received'),
    receivedAt: ts('received_at').notNull().defaultNow(),
    /** received_at + 72 hours. */
    dueAt: ts('due_at').notNull(),
    doneAt: ts('done_at'),
    handledBy: uuid('handled_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [index('takedown_requests_status_idx').on(t.tenantId, t.status, t.dueAt)],
);

// ---------------------------------------------------------------- integrations (M6)

/** Keys the website uses to read the content API. Only a hash is stored; the key is shown once. */
export const apiKeys = pgTable(
  'api_keys',
  {
    id: id(),
    tenantId: tenantId(),
    name: text('name').notNull(),
    /** First characters of the key, so people can tell keys apart. Not secret. */
    prefix: text('prefix').notNull(),
    /** SHA-256 of the whole key, hex. */
    keyHash: text('key_hash').notNull(),
    active: boolean('active').notNull().default(true),
    rateLimitPerMinute: integer('rate_limit_per_minute').notNull().default(120),
    lastUsedAt: ts('last_used_at'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('api_keys_hash_unique').on(t.keyHash), index('api_keys_tenant_idx').on(t.tenantId)],
);

/** Where to tell the website about changes (content.published, content.unpublished). */
export const webhooks = pgTable(
  'webhooks',
  {
    id: id(),
    tenantId: tenantId(),
    url: text('url').notNull(),
    /** Signs each delivery (HMAC-SHA256). Shown once when the webhook is created. */
    secret: text('secret').notNull(),
    events: jsonb('events').$type<string[]>().notNull(),
    active: boolean('active').notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [index('webhooks_tenant_idx').on(t.tenantId)],
);

/** Outbox: written in the same transaction as the change it reports, sent by the worker. */
export const webhookDeliveries = pgTable(
  'webhook_deliveries',
  {
    id: id(),
    tenantId: tenantId(),
    webhookId: uuid('webhook_id')
      .notNull()
      .references(() => webhooks.id, { onDelete: 'cascade' }),
    event: text('event').notNull(),
    contentItemId: uuid('content_item_id').references(() => contentItems.id, { onDelete: 'set null' }),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    status: text('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: ts('next_attempt_at').notNull().defaultNow(),
    lastStatusCode: integer('last_status_code'),
    lastError: text('last_error'),
    deliveredAt: ts('delivered_at'),
    createdAt: createdAt(),
  },
  (t) => [index('webhook_deliveries_due_idx').on(t.status, t.nextAttemptAt), index('webhook_deliveries_webhook_idx').on(t.webhookId, t.createdAt)],
);

/** Where alerts go: a Slack incoming webhook or a Telegram chat. */
export const alertChannels = pgTable(
  'alert_channels',
  {
    id: id(),
    tenantId: tenantId(),
    kind: text('kind').notNull(),
    name: text('name').notNull(),
    /** slack: { url }. telegram: { chatId }. email: { to }. */
    config: jsonb('config').$type<Record<string, string>>().notNull(),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [index('alert_channels_tenant_idx').on(t.tenantId)],
);

/** When each alert was last sent, so a problem that lasts is reported once, not every few minutes. */
export const alertState = pgTable(
  'alert_state',
  {
    id: id(),
    tenantId: tenantId(),
    key: text('key').notNull(),
    lastSentAt: ts('last_sent_at').notNull(),
    lastMessage: text('last_message'),
  },
  (t) => [uniqueIndex('alert_state_key_unique').on(t.tenantId, t.key)],
);
