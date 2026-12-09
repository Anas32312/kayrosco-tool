import { SUMMARY_LANGUAGES, type Category, type ContentStatus, type ModerationAction, type Source, type SummaryLanguage } from '@hub/core';
import { authors, contentItems, queueContentEvent, contentSources, engagementSnapshots, enrichments, moderationActions, places, users, type Tx } from '@hub/db';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, desc, eq, ilike, inArray, isNull, or, sql, type SQL } from '@hub/db';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/decorators.js';
import { Database } from '../db/database.js';

/** Edits a moderator makes to the AI output are stored as their own enrichment row and win over the machine's. */
export const MODERATOR_MODEL = 'moderator';
const MODERATOR_VERSION = '1';

export interface ReviewFilter {
  status: ContentStatus;
  source?: Source | undefined;
  placeId?: string | undefined;
  /** Only items no place was found for. */
  noPlace?: boolean | undefined;
  q?: string | undefined;
  limit: number;
  offset: number;
}

export interface EditInput {
  title?: string | null | undefined;
  category?: Category | undefined;
  summaries?: Partial<Record<SummaryLanguage, string | undefined>> | undefined;
  note?: string | undefined;
}

type ItemRow = typeof contentItems.$inferSelect;
export interface EnrichmentView {
  contentItemId: string;
  model: string;
  category: string | null;
  sentiment: number | null;
  summaries: Record<string, string> | null;
  language: string | null;
  topics: string[] | null;
  createdAt: Date;
}

type Action = 'approve' | 'reject' | 'unpublish' | 'edit' | 'change_place' | 'merge';

/** From which statuses each action may be taken. A taken-down item accepts none. */
const ALLOWED: Record<Action, readonly ContentStatus[]> = {
  approve: ['in_review', 'rejected', 'unpublished'],
  reject: ['in_review', 'unpublished'],
  unpublish: ['published'],
  edit: ['in_review', 'published', 'unpublished', 'rejected'],
  change_place: ['in_review', 'published', 'unpublished', 'rejected'],
  merge: ['in_review', 'rejected', 'unpublished'],
};
const PAST: Record<Action, string> = { approve: 'approved', reject: 'rejected', unpublish: 'unpublished', edit: 'edited', change_place: 'given another place', merge: 'merged' };

/** The machine's newest enrichment with the moderator's edits laid over it. */
export function effectiveEnrichment(rows: EnrichmentView[]) {
  const human = rows.find((r) => r.model === MODERATOR_MODEL);
  const machine = rows.filter((r) => r.model !== MODERATOR_MODEL).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
  if (!human && !machine) return null;
  return {
    category: human?.category ?? machine?.category ?? null,
    sentiment: machine?.sentiment ?? null,
    summaries: { ...machine?.summaries, ...human?.summaries },
    topics: machine?.topics ?? [],
    language: machine?.language ?? null,
    model: machine?.model ?? null,
    edited: Boolean(human),
  };
}

@Injectable()
export class ReviewService {
  constructor(
    private readonly database: Database,
    private readonly audit: AuditService,
  ) {}

  async list(actor: AuthUser, filter: ReviewFilter) {
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const where: SQL[] = [eq(contentItems.status, filter.status)];
      if (filter.source) where.push(eq(contentItems.source, filter.source));
      if (filter.placeId) where.push(eq(contentItems.placeId, filter.placeId));
      if (filter.noPlace) where.push(isNull(contentItems.placeId));
      if (filter.q) {
        const like = `%${filter.q.replace(/[%_\\]/g, '\\$&')}%`;
        where.push(or(ilike(contentItems.title, like), ilike(contentItems.text, like))!);
      }
      const rows = await tx
        .select()
        .from(contentItems)
        .where(and(...where))
        // Best first, so the reviewer's time goes to the items most likely to be published.
        .orderBy(sql`${contentItems.quality} desc nulls last`, desc(contentItems.createdAt), asc(contentItems.id))
        .limit(filter.limit)
        .offset(filter.offset);
      const [count] = await tx
        .select({ total: sql<number>`count(*)::int` })
        .from(contentItems)
        .where(and(...where));
      const counts = await tx
        .select({ status: contentItems.status, n: sql<number>`count(*)::int` })
        .from(contentItems)
        .groupBy(contentItems.status);
      return { items: await this.hydrate(tx, rows), total: count?.total ?? 0, counts: Object.fromEntries(counts.map((c) => [c.status, c.n])) };
    });
  }

  async get(actor: AuthUser, id: string) {
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const [row] = await tx.select().from(contentItems).where(eq(contentItems.id, id));
      if (!row) throw new NotFoundException('Item not found');
      const [item] = await this.hydrate(tx, [row]);
      const history = await tx
        .select({ id: moderationActions.id, action: moderationActions.action, note: moderationActions.note, at: moderationActions.at, user: users.displayName })
        .from(moderationActions)
        .leftJoin(users, eq(users.id, moderationActions.userId))
        .where(eq(moderationActions.contentItemId, id))
        .orderBy(desc(moderationActions.at));
      return { ...item!, history };
    });
  }

  /** Everything a review card shows, in five queries however many items there are. */
  private async hydrate(tx: Tx, rows: ItemRow[]) {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const placeIds = [...new Set(rows.map((r) => r.placeId).filter((v): v is string => v !== null))];
    const authorIds = [...new Set(rows.map((r) => r.authorId).filter((v): v is string => v !== null))];

    const placeRows = placeIds.length ? await tx.select({ id: places.id, slug: places.slug, names: places.names, type: places.type }).from(places).where(inArray(places.id, placeIds)) : [];
    const authorRows = authorIds.length
      ? await tx
          .select({ id: authors.id, handle: authors.handle, displayName: authors.displayName, profileUrl: authors.profileUrl, followers: authors.followers, trust: authors.trust })
          .from(authors)
          .where(inArray(authors.id, authorIds))
      : [];
    // The embedding is large and the panel has no use for it: it is not selected.
    const enrichmentRows: EnrichmentView[] = await tx
      .select({
        contentItemId: enrichments.contentItemId,
        model: enrichments.model,
        category: enrichments.category,
        sentiment: enrichments.sentiment,
        summaries: enrichments.summaries,
        language: enrichments.language,
        topics: enrichments.topics,
        createdAt: enrichments.createdAt,
      })
      .from(enrichments)
      .where(inArray(enrichments.contentItemId, ids));
    const sourceRows = await tx
      .select({ contentItemId: contentSources.contentItemId, source: contentSources.source, url: contentSources.url })
      .from(contentSources)
      .where(inArray(contentSources.contentItemId, ids))
      .orderBy(asc(contentSources.createdAt));
    const engagementRows = await tx
      .selectDistinctOn([engagementSnapshots.contentItemId], {
        contentItemId: engagementSnapshots.contentItemId,
        at: engagementSnapshots.at,
        views: engagementSnapshots.views,
        likes: engagementSnapshots.likes,
        comments: engagementSnapshots.comments,
        shares: engagementSnapshots.shares,
      })
      .from(engagementSnapshots)
      .where(inArray(engagementSnapshots.contentItemId, ids))
      .orderBy(engagementSnapshots.contentItemId, desc(engagementSnapshots.at));

    const placeBy = new Map(placeRows.map((p) => [p.id, p]));
    const authorBy = new Map(authorRows.map((a) => [a.id, a]));
    const engagementBy = new Map(engagementRows.map((e) => [e.contentItemId, e]));

    return rows.map((r) => {
      const place = r.placeId ? placeBy.get(r.placeId) : undefined;
      const engagement = engagementBy.get(r.id);
      return {
        id: r.id,
        status: r.status,
        type: r.type,
        source: r.source,
        externalId: r.externalId,
        url: r.url,
        embedUrl: r.embedUrl,
        thumbnailUrl: r.thumbnailUrl,
        title: r.title,
        text: r.text,
        language: r.language,
        hashtags: r.hashtags,
        publishedAt: r.publishedAt,
        createdAt: r.createdAt,
        quality: r.quality,
        mergedInto: typeof r.metadata.mergedInto === 'string' ? r.metadata.mergedInto : null,
        place: place ? { id: place.id, slug: place.slug, name: place.names.en ?? place.names.sq ?? place.slug, type: place.type, confidence: r.placeConfidence, method: r.placeMethod } : null,
        author: r.authorId ? (authorBy.get(r.authorId) ?? null) : null,
        enrichment: effectiveEnrichment(enrichmentRows.filter((e) => e.contentItemId === r.id)),
        sources: sourceRows.filter((s) => s.contentItemId === r.id).map((s) => ({ source: s.source, url: s.url })),
        engagement: engagement ? { at: engagement.at, views: engagement.views, likes: engagement.likes, comments: engagement.comments, shares: engagement.shares } : null,
      };
    });
  }

  private async lock(tx: Tx, id: string, action: Action): Promise<ItemRow> {
    const [row] = await tx.select().from(contentItems).where(eq(contentItems.id, id)).for('update');
    if (!row) throw new NotFoundException('Item not found');
    if (row.status === 'taken_down') throw new ConflictException('This item was taken down and cannot be changed');
    if (!ALLOWED[action].includes(row.status)) throw new ConflictException(`An item that is "${row.status}" cannot be ${PAST[action]}`);
    return row;
  }

  private async log(tx: Tx, actor: AuthUser, ip: string | undefined, itemId: string, action: ModerationAction, note: string | undefined, before: unknown, after: unknown): Promise<void> {
    await tx.insert(moderationActions).values({ tenantId: actor.tenantId, contentItemId: itemId, userId: actor.id, action, note: note?.trim() || null });
    await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: `content.${action}`, entity: 'content_item', entityId: itemId, before, after });
  }

  /** Approve, reject or unpublish: a status change with a history entry. */
  async setStatus(actor: AuthUser, id: string, action: 'approve' | 'reject' | 'unpublish', note: string | undefined, ip: string | undefined) {
    const status: ContentStatus = action === 'approve' ? 'published' : action === 'reject' ? 'rejected' : 'unpublished';
    await this.database.withTenant(actor.tenantId, async (tx) => {
      const before = await this.lock(tx, id, action);
      await tx.update(contentItems).set({ status, updatedAt: new Date() }).where(eq(contentItems.id, id));
      // Tell the website, in the same transaction: either both happen or neither.
      if (action === 'approve') await queueContentEvent(tx, actor.tenantId, 'content.published', { contentItemId: id, placeId: before.placeId });
      if (action === 'unpublish') await queueContentEvent(tx, actor.tenantId, 'content.unpublished', { contentItemId: id, placeId: before.placeId, reason: 'unpublished' });
      await this.log(tx, actor, ip, id, action, note, { status: before.status }, { status });
    });
    return this.get(actor, id);
  }

  async edit(actor: AuthUser, id: string, input: EditInput, ip: string | undefined) {
    await this.database.withTenant(actor.tenantId, async (tx) => {
      const before = await this.lock(tx, id, 'edit');
      const changes: Record<string, unknown> = {};
      if (input.title !== undefined) {
        const title = input.title?.trim() || null;
        await tx.update(contentItems).set({ title, updatedAt: new Date() }).where(eq(contentItems.id, id));
        changes.title = title;
      }
      if (input.category !== undefined || input.summaries !== undefined) {
        const [existing] = await tx
          .select({ category: enrichments.category, summaries: enrichments.summaries })
          .from(enrichments)
          .where(and(eq(enrichments.contentItemId, id), eq(enrichments.model, MODERATOR_MODEL), eq(enrichments.version, MODERATOR_VERSION)));
        const summaries: Record<string, string> = { ...existing?.summaries };
        for (const language of SUMMARY_LANGUAGES) {
          const value = input.summaries?.[language];
          if (value === undefined) continue;
          // An emptied field goes back to the machine's summary.
          if (value.trim()) summaries[language] = value.trim();
          else delete summaries[language];
        }
        const category = input.category ?? existing?.category ?? null;
        await tx
          .insert(enrichments)
          .values({ tenantId: actor.tenantId, contentItemId: id, model: MODERATOR_MODEL, version: MODERATOR_VERSION, category, summaries })
          .onConflictDoUpdate({ target: [enrichments.contentItemId, enrichments.model, enrichments.version], set: { category, summaries } });
        if (input.category !== undefined) changes.category = category;
        if (input.summaries !== undefined) changes.summaries = summaries;
      }
      if (Object.keys(changes).length === 0) throw new BadRequestException('Nothing to change');
      if (before.status === 'published') await queueContentEvent(tx, actor.tenantId, 'content.published', { contentItemId: id, placeId: before.placeId, reason: 'updated' });
      await this.log(tx, actor, ip, id, 'edit', input.note, { title: before.title }, changes);
    });
    return this.get(actor, id);
  }

  async changePlace(actor: AuthUser, id: string, placeId: string | null, note: string | undefined, ip: string | undefined) {
    await this.database.withTenant(actor.tenantId, async (tx) => {
      const before = await this.lock(tx, id, 'change_place');
      if (placeId) {
        const [place] = await tx.select({ id: places.id }).from(places).where(eq(places.id, placeId));
        if (!place) throw new BadRequestException('Unknown place');
      }
      // A person chose it: full confidence, and the method says so.
      await tx
        .update(contentItems)
        .set({ placeId, placeConfidence: placeId ? 1 : null, placeMethod: placeId ? 'moderator' : null, updatedAt: new Date() })
        .where(eq(contentItems.id, id));
      // A published item moved to another place: the website must refresh both.
      if (before.status === 'published') await queueContentEvent(tx, actor.tenantId, 'content.published', { contentItemId: id, placeId, reason: 'updated' });
      await this.log(tx, actor, ip, id, 'change_place', note, { placeId: before.placeId, method: before.placeMethod }, { placeId });
    });
    return this.get(actor, id);
  }

  /**
   * Merge a duplicate into the item it repeats. The duplicate's links move to the kept
   * item (so the same post is recognised when collected again) and the duplicate is
   * rejected with a pointer to the kept item.
   */
  async merge(actor: AuthUser, id: string, intoId: string, note: string | undefined, ip: string | undefined) {
    if (id === intoId) throw new BadRequestException('An item cannot be merged into itself');
    await this.database.withTenant(actor.tenantId, async (tx) => {
      // Lock both in id order so two opposite merges cannot deadlock.
      await tx
        .select({ id: contentItems.id })
        .from(contentItems)
        .where(inArray(contentItems.id, [id, intoId]))
        .orderBy(asc(contentItems.id))
        .for('update');
      const duplicate = await this.lock(tx, id, 'merge');
      const [kept] = await tx.select().from(contentItems).where(eq(contentItems.id, intoId));
      if (!kept) throw new BadRequestException('The item to merge into was not found');
      if (kept.status === 'taken_down' || kept.status === 'processing') throw new ConflictException(`Cannot merge into an item that is "${kept.status}"`);
      if (typeof kept.metadata.mergedInto === 'string') throw new ConflictException('The item to merge into was itself merged into another item');

      const moved = await tx.update(contentSources).set({ contentItemId: intoId }).where(eq(contentSources.contentItemId, id)).returning({ id: contentSources.id });
      await tx
        .update(contentItems)
        .set({ status: 'rejected', metadata: { ...duplicate.metadata, mergedInto: intoId }, updatedAt: new Date() })
        .where(eq(contentItems.id, id));
      await this.log(tx, actor, ip, id, 'merge', note ?? `Merged into ${intoId}`, { status: duplicate.status }, { status: 'rejected', mergedInto: intoId, sourcesMoved: moved.length });
    });
    return this.get(actor, intoId);
  }

  /** Other items that may be the same content: a close similarity hash. Offered as merge candidates. */
  async similar(actor: AuthUser, id: string) {
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const [row] = await tx.select().from(contentItems).where(eq(contentItems.id, id));
      if (!row) throw new NotFoundException('Item not found');
      if (!row.simhash) return [];
      // Number of differing bits between two 64-bit hashes stored as hex.
      const distance = sql<number>`bit_count(('x' || ${contentItems.simhash})::bit(64) # ('x' || ${row.simhash})::bit(64))::int`;
      return tx
        .select({ id: contentItems.id, title: contentItems.title, source: contentItems.source, url: contentItems.url, status: contentItems.status, thumbnailUrl: contentItems.thumbnailUrl, distance })
        .from(contentItems)
        .where(and(sql`${contentItems.id} <> ${id}`, sql`${contentItems.simhash} is not null`, inArray(contentItems.status, ['in_review', 'published', 'unpublished']), sql`${distance} <= 16`))
        .orderBy(distance)
        .limit(5);
    });
  }
}
