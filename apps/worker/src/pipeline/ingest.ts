/**
 * Ingest job, the first half of the pipeline, for one collected item:
 *
 *   read raw -> normalise -> dedupe -> place linking -> store -> queue enrichment
 *
 * Every step is idempotent: running the same job twice changes nothing the second time.
 */
import { and, desc, eq, gte, isNull, sql, authors, contentItems, contentSources, engagementSnapshots, placeProposals, places, watchTargets, withTenant, type Db } from '@hub/db';
import type { IngestPayload, JobQueue } from '../queue.js';
import { normalise } from './normalise.js';
import { linkPlace, localityOf, placeNamed, type PlaceRef } from './place-linking.js';
import type { RawStore } from './raw-store.js';
import { hamming, simhash } from './text.js';

export interface IngestDeps {
  db: Db;
  raw: RawStore;
  queue: JobQueue;
  now: () => number;
}

export type IngestOutcome =
  | { status: 'created'; contentItemId: string; placeId?: string }
  /** Seen before under the same source and id: counts were refreshed, nothing new. */
  | { status: 'duplicate'; contentItemId: string }
  /** Same content already stored from another post or platform: attached to it. */
  | { status: 'near_duplicate'; contentItemId: string }
  | { status: 'skipped'; reason: 'raw_missing' | 'malformed' | 'not_public' | 'unsupported_source' | 'author_blocked' | 'taken_down' | 'id_only' };

/**
 * Two texts whose 64-bit simhashes differ in at most this many bits are the same content.
 * Measured on sample captions: one changed word moves 0 to 8 bits (rarely more), while
 * different texts about the same place differ in 18 or more.
 */
export const NEAR_DUPLICATE_BITS = 8;
/** Near-duplicates are looked for among items stored in this window. */
const NEAR_DUPLICATE_WINDOW_DAYS = 30;
const NEAR_DUPLICATE_CANDIDATES = 2_000;

export async function processIngestJob(deps: IngestDeps, job: IngestPayload): Promise<IngestOutcome> {
  if (job.retention === 'id_only') return { status: 'skipped', reason: 'id_only' };

  const payload = await deps.raw.get(job.rawKey);
  if (payload === undefined) return { status: 'skipped', reason: 'raw_missing' };

  const normalised = normalise(job.source, payload);
  if (!normalised.ok) {
    if (job.retention === 'summary_and_link') await deps.raw.delete(job.rawKey);
    return { status: 'skipped', reason: normalised.reason };
  }
  const item = normalised.item;
  const now = new Date(deps.now());
  const hash = simhash(item.fullText);

  const outcome = await withTenant(deps.db, job.tenantId, async (tx): Promise<IngestOutcome> => {
    // ---- Dedupe 1: the same post, seen before (by source and external id).
    const [known] = await tx
      .select({ id: contentItems.id, status: contentItems.status })
      .from(contentSources)
      .innerJoin(contentItems, eq(contentItems.id, contentSources.contentItemId))
      .where(and(eq(contentSources.source, item.source), eq(contentSources.externalId, item.externalId)));
    if (known) {
      // A takedown is final: the item is not revived by collecting it again.
      if (known.status === 'taken_down') return { status: 'skipped', reason: 'taken_down' };
      return { status: 'duplicate', contentItemId: known.id };
    }

    // ---- Author. A blocked author (takedown) is never stored again.
    let authorId: string | undefined;
    if (item.author) {
      const [author] = await tx
        .insert(authors)
        .values({ tenantId: job.tenantId, source: item.source, handle: item.author.handle, displayName: item.author.displayName ?? null, profileUrl: item.author.profileUrl ?? null, followers: item.author.followers ?? null })
        .onConflictDoUpdate({
          target: [authors.tenantId, authors.source, authors.handle],
          // Keep what we know when the new payload has less.
          set: { displayName: sql`coalesce(excluded.display_name, ${authors.displayName})`, profileUrl: sql`coalesce(excluded.profile_url, ${authors.profileUrl})`, followers: sql`coalesce(excluded.followers, ${authors.followers})` },
        })
        .returning({ id: authors.id, blocked: authors.blocked });
      if (author?.blocked) return { status: 'skipped', reason: 'author_blocked' };
      authorId = author?.id;
    }

    // ---- Dedupe 2: the same content under another id or on another platform.
    if (hash) {
      const since = new Date(now.getTime() - NEAR_DUPLICATE_WINDOW_DAYS * 24 * 60 * 60_000);
      const candidates = await tx
        .select({ id: contentItems.id, simhash: contentItems.simhash, status: contentItems.status })
        .from(contentItems)
        .where(and(sql`${contentItems.simhash} is not null`, gte(contentItems.createdAt, since)))
        .orderBy(desc(contentItems.createdAt))
        .limit(NEAR_DUPLICATE_CANDIDATES);
      const twin = candidates.find((c) => c.simhash && hamming(c.simhash, hash) <= NEAR_DUPLICATE_BITS);
      if (twin) {
        if (twin.status === 'taken_down') return { status: 'skipped', reason: 'taken_down' };
        await tx.insert(contentSources).values({ tenantId: job.tenantId, contentItemId: twin.id, source: item.source, externalId: item.externalId, url: item.url }).onConflictDoNothing();
        return { status: 'near_duplicate', contentItemId: twin.id };
      }
    }

    // ---- Place linking: the item's own words, with the watch target's place as a prior.
    const placeRows = await tx
      .select({ id: places.id, slug: places.slug, names: places.names, aliases: places.aliases, type: places.type, city: places.city })
      .from(places)
      .where(eq(places.active, true));
    const [target] = await tx.select({ placeId: watchTargets.placeId, placesType: watchTargets.placesType }).from(watchTargets).where(eq(watchTargets.id, job.targetId));
    const link = linkPlace({ ...(item.title && { title: item.title }), text: item.fullText, hashtags: item.hashtags }, placeRows as PlaceRef[], target?.placeId);

    // ---- Store. The unique index on (tenant, source, external id) settles any race.
    const [created] = await tx
      .insert(contentItems)
      .values({
        tenantId: job.tenantId,
        type: item.type,
        source: item.source,
        externalId: item.externalId,
        url: item.url,
        embedUrl: item.embedUrl ?? null,
        title: item.title ?? null,
        text: item.text ?? null,
        language: item.language ?? null,
        // A feed dates each entry by when it was published. A sitemap's date is when the
        // page last changed, which is not the same thing, so it is not used.
        publishedAt: item.publishedAt ?? (job.publishedAt && item.metadata?.discoveredVia === 'feed' ? new Date(job.publishedAt) : null),
        authorId: authorId ?? null,
        targetId: target ? job.targetId : null,
        placeId: link?.placeId ?? null,
        placeConfidence: link?.confidence ?? null,
        placeMethod: link?.method ?? null,
        hashtags: item.hashtags,
        thumbnailUrl: item.thumbnailUrl ?? null,
        metadata: { ...item.metadata, retention: job.retention, connector: job.connectorId },
        simhash: hash ?? null,
        status: 'processing',
        rawKey: job.rawKey,
        refreshedAt: now,
      })
      .onConflictDoNothing({ target: [contentItems.tenantId, contentItems.source, contentItems.externalId] })
      .returning({ id: contentItems.id });
    if (!created) {
      const [existing] = await tx.select({ id: contentItems.id }).from(contentItems).where(and(eq(contentItems.source, item.source), eq(contentItems.externalId, item.externalId)));
      return { status: 'duplicate', contentItemId: existing!.id };
    }

    await tx.insert(contentSources).values({ tenantId: job.tenantId, contentItemId: created.id, source: item.source, externalId: item.externalId, url: item.url }).onConflictDoNothing();
    if (item.engagement && Object.keys(item.engagement).length > 0) {
      await tx.insert(engagementSnapshots).values({ tenantId: job.tenantId, contentItemId: created.id, at: now, views: item.engagement.views ?? null, likes: item.engagement.likes ?? null, comments: item.engagement.comments ?? null, shares: item.engagement.shares ?? null });
      await tx.update(contentItems).set({ engagementRefreshedAt: now }).where(eq(contentItems.id, created.id));
    }
    // ---- A page from a section that describes places: propose the place it describes,
    // unless the catalogue already has one by that name. A person decides.
    if (target?.placesType && item.title && !placeNamed(item.title, placeRows as PlaceRef[])) {
      const near = link ? placeRows.find((p) => p.id === link.placeId) : undefined;
      await tx
        .insert(placeProposals)
        .values({ tenantId: job.tenantId, name: item.title.slice(0, 200), type: target.placesType, city: localityOf(near), sourceUrl: item.url })
        .onConflictDoNothing();
    }
    return { status: 'created', contentItemId: created.id, ...(link && { placeId: link.placeId }) };
  });

  if (outcome.status === 'created') await deps.queue.enqueueEnrich({ tenantId: job.tenantId, contentItemId: outcome.contentItemId });
  else if (job.retention === 'summary_and_link') {
    // "Summary and link, not a full copy": a fetched page that became no item of its own
    // is not kept. The one exception is a page fetched again while its item still waits
    // for its summary: both share one stored copy, which enrichment deletes when done.
    let stillNeeded = false;
    if (outcome.status === 'duplicate') {
      const [existing] = await withTenant(deps.db, job.tenantId, (tx) => tx.select({ rawKey: contentItems.rawKey }).from(contentItems).where(eq(contentItems.id, outcome.contentItemId)));
      stillNeeded = existing?.rawKey === job.rawKey;
    }
    if (!stillNeeded) await deps.raw.delete(job.rawKey);
  }
  return outcome;
}

/** Items stored but never enriched (the enrich job was lost): queue them again. */
export async function requeueUnenriched(deps: Pick<IngestDeps, 'db' | 'queue'>, tenantId: string, limit = 500): Promise<number> {
  const rows = await withTenant(deps.db, tenantId, (tx) => tx.select({ id: contentItems.id }).from(contentItems).where(and(eq(contentItems.status, 'processing'), isNull(contentItems.quality))).limit(limit));
  for (const row of rows) await deps.queue.enqueueEnrich({ tenantId, contentItemId: row.id });
  return rows.length;
}
