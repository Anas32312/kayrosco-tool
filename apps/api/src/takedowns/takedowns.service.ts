import { TAKEDOWN_DEADLINE_HOURS, type TakedownScope, type TakedownStatus } from '@hub/core';
import { authors, contentItems, engagementSnapshots, enrichments, places, queueContentEvent, takedownRequests, users, and, desc, eq, inArray, ne, sql, type Tx } from '@hub/db';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/decorators.js';
import { Database } from '../db/database.js';

export interface TakedownInput {
  requester: string;
  requesterContact?: string | undefined;
  scope: TakedownScope;
  /** The author, content item or place the request is about, by scope. */
  targetId: string;
  reason?: string | undefined;
}

export interface TakedownResult {
  /** Items removed from the site and wiped. */
  itemsTakenDown: number;
  /** Of those, items that were live on the website. */
  wereLive: number;
  authorBlocked: boolean;
  placeDeactivated: boolean;
}

const HOUR = 3_600_000;

@Injectable()
export class TakedownsService {
  constructor(
    private readonly database: Database,
    private readonly audit: AuditService,
  ) {}

  private columns() {
    return {
      id: takedownRequests.id,
      requester: takedownRequests.requester,
      requesterContact: takedownRequests.requesterContact,
      scope: takedownRequests.scope,
      authorId: takedownRequests.authorId,
      contentItemId: takedownRequests.contentItemId,
      placeId: takedownRequests.placeId,
      reason: takedownRequests.reason,
      status: takedownRequests.status,
      receivedAt: takedownRequests.receivedAt,
      dueAt: takedownRequests.dueAt,
      doneAt: takedownRequests.doneAt,
      handledBy: users.displayName,
    };
  }

  /** What the panel needs: the request, who handles it, and how long is left of the 72 hours. */
  async list(actor: AuthUser, status?: TakedownStatus) {
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const rows = await tx
        .select({ ...this.columns(), authorHandle: authors.handle, itemTitle: contentItems.title, itemUrl: contentItems.url, placeSlug: places.slug })
        .from(takedownRequests)
        .leftJoin(users, eq(users.id, takedownRequests.handledBy))
        .leftJoin(authors, eq(authors.id, takedownRequests.authorId))
        .leftJoin(contentItems, eq(contentItems.id, takedownRequests.contentItemId))
        .leftJoin(places, eq(places.id, takedownRequests.placeId))
        .where(status ? eq(takedownRequests.status, status) : undefined)
        .orderBy(sql`(${takedownRequests.status} in ('done','rejected'))`, takedownRequests.dueAt)
        .limit(500);
      const now = Date.now();
      return rows.map((r) => ({
        ...r,
        open: r.status === 'received' || r.status === 'in_progress',
        hoursLeft: r.status === 'received' || r.status === 'in_progress' ? Math.round(((r.dueAt.getTime() - now) / HOUR) * 10) / 10 : null,
        overdue: (r.status === 'received' || r.status === 'in_progress') && r.dueAt.getTime() < now,
      }));
    });
  }

  async create(actor: AuthUser, input: TakedownInput, ip: string | undefined) {
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const target = await this.resolveTarget(tx, input.scope, input.targetId);
      const receivedAt = new Date();
      const [created] = await tx
        .insert(takedownRequests)
        .values({
          tenantId: actor.tenantId,
          requester: input.requester,
          requesterContact: input.requesterContact ?? null,
          scope: input.scope,
          ...target,
          reason: input.reason ?? null,
          receivedAt,
          dueAt: new Date(receivedAt.getTime() + TAKEDOWN_DEADLINE_HOURS * HOUR),
          handledBy: actor.id,
        })
        .returning({ id: takedownRequests.id });
      await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'takedown.create', entity: 'takedown_request', entityId: created!.id, after: { scope: input.scope, targetId: input.targetId, requester: input.requester } });
      return created!.id;
    });
  }

  private async resolveTarget(tx: Tx, scope: TakedownScope, targetId: string): Promise<{ authorId?: string; contentItemId?: string; placeId?: string }> {
    if (scope === 'author') {
      const [row] = await tx.select({ id: authors.id }).from(authors).where(eq(authors.id, targetId));
      if (!row) throw new BadRequestException('Unknown author');
      return { authorId: row.id };
    }
    if (scope === 'item') {
      const [row] = await tx.select({ id: contentItems.id }).from(contentItems).where(eq(contentItems.id, targetId));
      if (!row) throw new BadRequestException('Unknown content item');
      return { contentItemId: row.id };
    }
    const [row] = await tx.select({ id: places.id }).from(places).where(eq(places.id, targetId));
    if (!row) throw new BadRequestException('Unknown place');
    return { placeId: row.id };
  }

  /** Move a request along without removing anything: received -> in_progress, or refuse it. */
  async setStatus(actor: AuthUser, id: string, status: 'in_progress' | 'rejected', note: string | undefined, ip: string | undefined) {
    await this.database.withTenant(actor.tenantId, async (tx) => {
      const before = await this.lock(tx, id);
      if (before.status === 'done' || before.status === 'rejected') throw new ConflictException(`This request is already ${before.status}`);
      await tx
        .update(takedownRequests)
        .set({ status, handledBy: actor.id, ...(status === 'rejected' && { doneAt: new Date() }) })
        .where(eq(takedownRequests.id, id));
      await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: `takedown.${status}`, entity: 'takedown_request', entityId: id, before: { status: before.status }, after: { status, note: note ?? null } });
    });
  }

  /**
   * Carry the request out. In one transaction: the items go to "taken_down" and are wiped
   * (text, title, links to media, engagement and AI output), the author is blocked or the
   * place switched off, the website is told, and the request is closed. The platform id
   * and link of each item stay, so collecting the same post again is recognised and refused.
   */
  async execute(actor: AuthUser, id: string, ip: string | undefined): Promise<TakedownResult> {
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const request = await this.lock(tx, id);
      if (request.status === 'done' || request.status === 'rejected') throw new ConflictException(`This request is already ${request.status}`);

      let authorBlocked = false;
      let placeDeactivated = false;
      let targets: { id: string; status: string; placeId: string | null }[];
      const notDown = ne(contentItems.status, 'taken_down');

      if (request.scope === 'author' && request.authorId) {
        await tx.update(authors).set({ blocked: true }).where(eq(authors.id, request.authorId));
        authorBlocked = true;
        targets = await tx.select({ id: contentItems.id, status: contentItems.status, placeId: contentItems.placeId }).from(contentItems).where(and(eq(contentItems.authorId, request.authorId), notDown)).for('update');
      } else if (request.scope === 'item' && request.contentItemId) {
        targets = await tx.select({ id: contentItems.id, status: contentItems.status, placeId: contentItems.placeId }).from(contentItems).where(and(eq(contentItems.id, request.contentItemId), notDown)).for('update');
      } else if (request.scope === 'place' && request.placeId) {
        // The place stops being linked to new content as well.
        await tx.update(places).set({ active: false }).where(eq(places.id, request.placeId));
        placeDeactivated = true;
        targets = await tx.select({ id: contentItems.id, status: contentItems.status, placeId: contentItems.placeId }).from(contentItems).where(and(eq(contentItems.placeId, request.placeId), notDown)).for('update');
      } else {
        throw new BadRequestException('The request points at nothing that still exists');
      }

      const ids = targets.map((t) => t.id);
      if (ids.length > 0) {
        await tx
          .update(contentItems)
          .set({ status: 'taken_down', title: null, text: null, thumbnailUrl: null, embedUrl: null, hashtags: [], metadata: {}, placeId: null, placeConfidence: null, placeMethod: null, updatedAt: new Date() })
          .where(inArray(contentItems.id, ids));
        await tx.delete(enrichments).where(inArray(enrichments.contentItemId, ids));
        await tx.delete(engagementSnapshots).where(inArray(engagementSnapshots.contentItemId, ids));
      }
      const live = targets.filter((t) => t.status === 'published');
      for (const item of live) await queueContentEvent(tx, actor.tenantId, 'content.unpublished', { contentItemId: item.id, placeId: item.placeId, reason: 'taken_down' });

      await tx.update(takedownRequests).set({ status: 'done', doneAt: new Date(), handledBy: actor.id }).where(eq(takedownRequests.id, id));
      const result: TakedownResult = { itemsTakenDown: ids.length, wereLive: live.length, authorBlocked, placeDeactivated };
      await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'takedown.execute', entity: 'takedown_request', entityId: id, before: { status: request.status }, after: { status: 'done', ...result, itemIds: ids } });
      return result;
    });
  }

  private async lock(tx: Tx, id: string) {
    const [row] = await tx.select().from(takedownRequests).where(eq(takedownRequests.id, id)).for('update');
    if (!row) throw new NotFoundException('Takedown request not found');
    return row;
  }

  /** Authors and items to pick from when filing a request. */
  async findTargets(actor: AuthUser, q: string) {
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const like = `%${q.replace(/[%_\\]/g, '\\$&')}%`;
      const found = await tx
        .select({ id: authors.id, source: authors.source, handle: authors.handle, displayName: authors.displayName, blocked: authors.blocked })
        .from(authors)
        .where(sql`${authors.handle} ilike ${like} or ${authors.displayName} ilike ${like}`)
        .orderBy(desc(authors.followers))
        .limit(20);
      return { authors: found };
    });
  }
}
