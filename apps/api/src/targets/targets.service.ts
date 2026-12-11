import { isLocalHostname, isPrivateAddress, MIN_INTERVAL_MINUTES, SOURCES, WATCH_TARGET_KINDS, connectorInfo, CONNECTOR_CATALOGUE, parseInterval, targetCollects, type Source, type WatchTargetKind } from '@hub/core';
import { collectionRuns, places, watchTargets, type Tx } from '@hub/db';
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, desc, eq, ilike, inArray, type SQL } from '@hub/db';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/decorators.js';
import { parseCsv } from '../common/csv.js';
import { isUniqueViolation } from '../common/db-errors.js';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { Database } from '../db/database.js';
import { proposeFromTarget } from '../places/proposals.js';
import { RunQueue } from '../queue/run-queue.js';

export interface TargetInput {
  kind: WatchTargetKind;
  source: Source;
  value?: string | undefined;
  placeId?: string | null | undefined;
  city?: string | null | undefined;
  schedule?: string | null | undefined;
  active?: boolean | undefined;
  placesType?: string | null | undefined;
}

export interface TargetPatch {
  placeId?: string | null | undefined;
  city?: string | null | undefined;
  schedule?: string | null | undefined;
  active?: boolean | undefined;
  placesType?: string | null | undefined;
}

export interface TargetFilter {
  source?: Source | undefined;
  kind?: WatchTargetKind | undefined;
  active?: boolean | undefined;
  q?: string | undefined;
}

export const IMPORT_MAX_ROWS = 1000;
export const IMPORT_COLUMNS = ['kind', 'source', 'value', 'city', 'place', 'schedule'] as const;

/**
 * The rules a target must meet, shared by the form and the CSV import. Returns the
 * cleaned target, or the reason it is refused.
 */
export function cleanTarget(input: TargetInput): { ok: true; target: Required<Pick<TargetInput, 'kind' | 'source'>> & { value: string; city: string | null; schedule: string | null } } | { ok: false; message: string } {
  const { kind, source } = input;
  let value = (input.value ?? '').trim();
  if (kind === 'site' && source !== 'web') return { ok: false, message: 'A site target must use the source "web"' };
  if (source === 'web' && kind !== 'site') return { ok: false, message: 'The source "web" only takes site targets' };
  if (source === 'open_data') return { ok: false, message: 'No connector collects from "open_data" yet' };
  if (kind === 'place') {
    if (!input.placeId) return { ok: false, message: 'A place target needs a place' };
    value = '';
  } else if (!value) return { ok: false, message: 'A value is required' };
  if (value.length > 300) return { ok: false, message: 'The value is too long (300 characters at most)' };

  if (kind === 'hashtag') {
    value = value.replace(/^#+/, '').toLowerCase();
    if (!/^[\p{L}\p{N}_]+$/u.test(value)) return { ok: false, message: 'A hashtag is one word: letters, digits and "_" only' };
  }
  if (kind === 'account') value = value.replace(/^@+/, '');
  if (kind === 'site') {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return { ok: false, message: 'A site target needs a full URL, such as https://example.al/blog' };
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false, message: 'A site URL must start with http:// or https://' };
    // The crawler refuses these as well (and checks what the name resolves to); saying so here is kinder.
    if (url.username || url.password) return { ok: false, message: 'A site URL cannot contain a user name or password' };
    if (isLocalHostname(url.hostname) || isPrivateAddress(url.hostname)) return { ok: false, message: 'A site URL must be a public web address' };
    value = url.href;
  }

  const schedule = input.schedule?.trim() || null;
  if (schedule !== null) {
    const minutes = parseInterval(schedule);
    if (minutes === null) return { ok: false, message: 'A schedule looks like 30m, 6h or 3d' };
    if (minutes < MIN_INTERVAL_MINUTES) return { ok: false, message: `The shortest schedule is ${MIN_INTERVAL_MINUTES}m` };
  }
  return { ok: true, target: { kind, source, value, city: input.city?.trim() || null, schedule } };
}

export interface ImportResult {
  rows: number;
  created: number;
  /** Rows that already existed as targets (or were repeated in the file). */
  duplicates: number;
  errors: { line: number; message: string }[];
}

const PLACES_TYPE_ONLY_SITES = 'Only a site target can be marked as a section of place pages';

const columns = {
  id: watchTargets.id,
  kind: watchTargets.kind,
  source: watchTargets.source,
  value: watchTargets.value,
  placeId: watchTargets.placeId,
  city: watchTargets.city,
  schedule: watchTargets.schedule,
  placesType: watchTargets.placesType,
  active: watchTargets.active,
  lastRunAt: watchTargets.lastRunAt,
  nextRunAt: watchTargets.nextRunAt,
  createdAt: watchTargets.createdAt,
};

@Injectable()
export class TargetsService {
  constructor(
    private readonly database: Database,
    private readonly audit: AuditService,
    private readonly runQueue: RunQueue,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Why a target cannot collect right now, if we can tell from here. Shown in the panel. */
  private note(kind: WatchTargetKind, source: Source): string | null {
    if (!targetCollects(kind, source)) return 'Not collected: Google place facts and reviews are fetched live for display';
    const known = CONNECTOR_CATALOGUE.filter((c) => c.source === source);
    if (known.length === 0) return 'No connector exists for this source yet';
    if (!this.config.paidServicesEnabled && known.every((c) => c.billing === 'paid')) return 'Paid source: off while PAID_SERVICES_ENABLED is false';
    return null;
  }

  async list(actor: AuthUser, filter: TargetFilter) {
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const where: SQL[] = [];
      if (filter.source) where.push(eq(watchTargets.source, filter.source));
      if (filter.kind) where.push(eq(watchTargets.kind, filter.kind));
      if (filter.active !== undefined) where.push(eq(watchTargets.active, filter.active));
      if (filter.q) where.push(ilike(watchTargets.value, `%${filter.q.replace(/[%_\\]/g, '\\$&')}%`));
      const rows = await tx
        .select({ ...columns, placeSlug: places.slug, placeNames: places.names })
        .from(watchTargets)
        .leftJoin(places, eq(places.id, watchTargets.placeId))
        .where(where.length ? and(...where) : undefined)
        .orderBy(asc(watchTargets.source), asc(watchTargets.kind), asc(watchTargets.value))
        .limit(2000);

      // The most recent run of each listed target.
      const ids = rows.map((r) => r.id);
      const lastRuns = ids.length
        ? await tx
            .selectDistinctOn([collectionRuns.targetId], { targetId: collectionRuns.targetId, status: collectionRuns.status, startedAt: collectionRuns.startedAt, itemsFound: collectionRuns.itemsFound, error: collectionRuns.error })
            .from(collectionRuns)
            .where(inArray(collectionRuns.targetId, ids))
            .orderBy(collectionRuns.targetId, desc(collectionRuns.startedAt))
        : [];
      const byTarget = new Map(lastRuns.map((r) => [r.targetId, r]));

      return rows.map(({ placeSlug, placeNames, ...row }) => {
        const run = byTarget.get(row.id);
        return {
          ...row,
          place: row.placeId ? { id: row.placeId, slug: placeSlug, name: placeNames?.en ?? placeNames?.sq ?? placeSlug } : null,
          lastRun: run ? { status: run.status, startedAt: run.startedAt, itemsFound: run.itemsFound, error: run.error } : null,
          note: this.note(row.kind, row.source),
        };
      });
    });
  }

  async create(actor: AuthUser, input: TargetInput, ip: string | undefined) {
    const cleaned = cleanTarget(input);
    if (!cleaned.ok) throw new BadRequestException(cleaned.message);
    const placesType = input.placesType?.trim() || null;
    if (placesType && input.kind !== 'site') throw new BadRequestException(PLACES_TYPE_ONLY_SITES);
    try {
      return await this.database.withTenant(actor.tenantId, async (tx) => {
        if (input.placeId) await this.requirePlace(tx, input.placeId);
        const [created] = await tx
          .insert(watchTargets)
          .values({ tenantId: actor.tenantId, ...cleaned.target, placeId: input.placeId ?? null, active: input.active ?? true, placesType })
          .returning(columns);
        if (!created) throw new Error('target insert returned no row');
        await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'target.create', entity: 'watch_target', entityId: created.id, after: created });
        return { ...created, note: this.note(created.kind, created.source) };
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw new ConflictException('This target already exists');
      throw err;
    }
  }

  async update(actor: AuthUser, id: string, patch: TargetPatch, ip: string | undefined) {
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const before = await this.find(tx, id, true);
      if (patch.schedule !== undefined || patch.placeId !== undefined) {
        const cleaned = cleanTarget({ kind: before.kind, source: before.source, value: before.value, placeId: patch.placeId === undefined ? before.placeId : patch.placeId, schedule: patch.schedule === undefined ? before.schedule : patch.schedule });
        if (!cleaned.ok) throw new BadRequestException(cleaned.message);
      }
      if (patch.placeId) await this.requirePlace(tx, patch.placeId);
      const placesType = patch.placesType === undefined ? undefined : patch.placesType?.trim() || null;
      if (placesType && before.kind !== 'site') throw new BadRequestException(PLACES_TYPE_ONLY_SITES);
      const scheduleChanged = patch.schedule !== undefined && (patch.schedule?.trim() || null) !== before.schedule;
      let after;
      try {
        [after] = await tx
          .update(watchTargets)
          .set({
            ...(patch.placeId !== undefined && { placeId: patch.placeId }),
            ...(patch.city !== undefined && { city: patch.city?.trim() || null }),
            ...(patch.schedule !== undefined && { schedule: patch.schedule?.trim() || null }),
            ...(patch.active !== undefined && { active: patch.active }),
            ...(placesType !== undefined && { placesType }),
            // A new schedule or a resumed target is due at the next scheduler tick.
            ...((scheduleChanged || (patch.active === true && !before.active)) && { nextRunAt: null }),
          })
          .where(eq(watchTargets.id, id))
          .returning(columns);
      } catch (err) {
        if (isUniqueViolation(err)) throw new ConflictException('Another target with the same source, kind, value and place exists');
        throw err;
      }
      if (!after) throw new NotFoundException('Target not found');
      // Just marked as a section of place pages: propose the places of what it already brought in.
      const proposed = placesType && placesType !== before.placesType ? await proposeFromTarget(tx, actor.tenantId, id, placesType) : 0;
      await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'target.update', entity: 'watch_target', entityId: id, before, after });
      return { ...after, note: this.note(after.kind, after.source), proposed };
    });
  }

  async remove(actor: AuthUser, id: string, ip: string | undefined): Promise<void> {
    await this.database.withTenant(actor.tenantId, async (tx) => {
      const before = await this.find(tx, id, true);
      // Runs and cursors of the target go with it; collected content stays.
      await tx.delete(watchTargets).where(eq(watchTargets.id, id));
      await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'target.delete', entity: 'watch_target', entityId: id, before });
    });
  }

  /**
   * CSV with a header row. Columns: kind, source, value, city, place (a place slug),
   * schedule. Only kind and source are always required. Good rows are imported even
   * when others are refused; every refused row is reported with its line number.
   */
  async importCsv(actor: AuthUser, csv: string, ip: string | undefined): Promise<ImportResult> {
    const table = parseCsv(csv);
    if (table.length === 0) throw new BadRequestException('The file is empty');
    const header = table[0]!.map((h) => h.toLowerCase());
    for (const required of ['kind', 'source'] as const) {
      if (!header.includes(required)) throw new BadRequestException(`The first row must name the columns; "${required}" is missing. Columns: ${IMPORT_COLUMNS.join(', ')}`);
    }
    const unknown = header.filter((h) => !(IMPORT_COLUMNS as readonly string[]).includes(h));
    if (unknown.length) throw new BadRequestException(`Unknown column: ${unknown.join(', ')}. Columns: ${IMPORT_COLUMNS.join(', ')}`);
    const body = table.slice(1);
    if (body.length > IMPORT_MAX_ROWS) throw new BadRequestException(`Too many rows: ${body.length}. Import at most ${IMPORT_MAX_ROWS} at a time`);
    const cell = (row: string[], name: (typeof IMPORT_COLUMNS)[number]) => {
      const index = header.indexOf(name);
      return index === -1 ? '' : (row[index] ?? '');
    };

    return this.database.withTenant(actor.tenantId, async (tx) => {
      const placeRows = await tx.select({ id: places.id, slug: places.slug }).from(places);
      const placeBySlug = new Map(placeRows.map((p) => [p.slug, p.id]));
      const result: ImportResult = { rows: body.length, created: 0, duplicates: 0, errors: [] };

      for (const [index, row] of body.entries()) {
        const line = index + 2;
        const kind = cell(row, 'kind').toLowerCase();
        const source = cell(row, 'source').toLowerCase();
        if (!(WATCH_TARGET_KINDS as readonly string[]).includes(kind)) {
          result.errors.push({ line, message: `Unknown kind "${kind}". Use one of: ${WATCH_TARGET_KINDS.join(', ')}` });
          continue;
        }
        if (!(SOURCES as readonly string[]).includes(source)) {
          result.errors.push({ line, message: `Unknown source "${source}". Use one of: ${SOURCES.join(', ')}` });
          continue;
        }
        const placeSlug = cell(row, 'place').toLowerCase();
        const placeId = placeSlug ? placeBySlug.get(placeSlug) : undefined;
        if (placeSlug && !placeId) {
          result.errors.push({ line, message: `Unknown place "${placeSlug}". Use the place's slug, such as "ksamil"` });
          continue;
        }
        const cleaned = cleanTarget({ kind: kind as WatchTargetKind, source: source as Source, value: cell(row, 'value'), placeId: placeId ?? null, city: cell(row, 'city'), schedule: cell(row, 'schedule') });
        if (!cleaned.ok) {
          result.errors.push({ line, message: cleaned.message });
          continue;
        }
        const inserted = await tx
          .insert(watchTargets)
          .values({ tenantId: actor.tenantId, ...cleaned.target, placeId: placeId ?? null })
          .onConflictDoNothing()
          .returning({ id: watchTargets.id });
        if (inserted.length) result.created++;
        else result.duplicates++;
      }

      await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'target.import', entity: 'watch_target', after: { rows: result.rows, created: result.created, duplicates: result.duplicates, errors: result.errors.length } });
      return result;
    });
  }

  /** Queue the target's collection job ahead of the scheduled ones. */
  async runNow(actor: AuthUser, id: string, ip: string | undefined): Promise<{ queued: boolean; note: string | null }> {
    const target = await this.database.withTenant(actor.tenantId, (tx) => this.find(tx, id, false));
    if (!targetCollects(target.kind, target.source)) throw new BadRequestException('This target has nothing to collect: Google place facts and reviews are fetched live for display');
    const queued = await this.runQueue.runNow(actor.tenantId, id);
    await this.database.withTenant(actor.tenantId, (tx) => this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'target.run_now', entity: 'watch_target', entityId: id, after: { queued } }));
    return { queued, note: this.note(target.kind, target.source) };
  }

  /** Queue every active target of one connector's source. */
  async runSource(actor: AuthUser, connectorKey: string, ip: string | undefined): Promise<{ queued: number; targets: number }> {
    const info = connectorInfo(connectorKey);
    if (!info) throw new NotFoundException('Unknown connector');
    if (info.billing === 'paid' && !this.config.paidServicesEnabled) {
      throw new ConflictException(`PAID_SERVICES_ENABLED is false: refused to run the paid connector ${info.id}. Nothing was queued and nothing was spent.`);
    }
    const targets = await this.database.withTenant(actor.tenantId, (tx) => tx.select({ id: watchTargets.id, kind: watchTargets.kind, source: watchTargets.source }).from(watchTargets).where(and(eq(watchTargets.source, info.source), eq(watchTargets.active, true))).limit(500));
    const runnable = targets.filter((t) => targetCollects(t.kind, t.source));
    let queued = 0;
    for (const target of runnable) if (await this.runQueue.runNow(actor.tenantId, target.id)) queued++;
    await this.database.withTenant(actor.tenantId, (tx) => this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'source.run_now', entity: 'connector', entityId: info.id, after: { targets: runnable.length, queued } }));
    return { queued, targets: runnable.length };
  }

  /** Row-level security scopes this to the actor's tenant: another tenant's target is a 404. */
  private async find(tx: Tx, id: string, lock: boolean) {
    const query = tx.select(columns).from(watchTargets).where(eq(watchTargets.id, id));
    const [row] = lock ? await query.for('update') : await query;
    if (!row) throw new NotFoundException('Target not found');
    return row;
  }

  private async requirePlace(tx: Tx, placeId: string): Promise<void> {
    const [place] = await tx.select({ id: places.id }).from(places).where(eq(places.id, placeId));
    if (!place) throw new BadRequestException('Unknown place');
  }
}
