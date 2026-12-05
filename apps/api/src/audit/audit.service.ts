import { auditLog, type Tx } from '@hub/db';
import { Injectable } from '@nestjs/common';
import { and, desc, eq, lt, type SQL } from 'drizzle-orm';

export interface AuditActor {
  tenantId: string;
  /** Null for system actions (scheduler, workers). */
  userId: string | null;
  ip?: string | undefined;
}

export interface AuditEvent {
  /** "<entity>.<verb>", e.g. "user.update". */
  action: string;
  entity: string;
  entityId?: string | undefined;
  before?: unknown;
  after?: unknown;
}

export interface AuditQuery {
  limit: number;
  before?: Date | undefined;
  entity?: string | undefined;
  entityId?: string | undefined;
  userId?: string | undefined;
  action?: string | undefined;
}

@Injectable()
export class AuditService {
  /**
   * Write an audit row inside the caller's transaction, so the change and its record
   * commit or roll back together. Never pass secrets (password hashes, tokens) in
   * before/after: the log cannot be edited afterwards.
   */
  async record(tx: Tx, actor: AuditActor, event: AuditEvent): Promise<void> {
    await tx.insert(auditLog).values({
      tenantId: actor.tenantId,
      userId: actor.userId,
      ip: actor.ip ?? null,
      action: event.action,
      entity: event.entity,
      entityId: event.entityId ?? null,
      before: event.before ?? null,
      after: event.after ?? null,
    });
  }

  list(tx: Tx, query: AuditQuery) {
    const filters: SQL[] = [];
    if (query.before) filters.push(lt(auditLog.at, query.before));
    if (query.entity) filters.push(eq(auditLog.entity, query.entity));
    if (query.entityId) filters.push(eq(auditLog.entityId, query.entityId));
    if (query.userId) filters.push(eq(auditLog.userId, query.userId));
    if (query.action) filters.push(eq(auditLog.action, query.action));
    return tx
      .select()
      .from(auditLog)
      .where(filters.length ? and(...filters) : undefined)
      .orderBy(desc(auditLog.at), desc(auditLog.id))
      .limit(query.limit);
  }
}
