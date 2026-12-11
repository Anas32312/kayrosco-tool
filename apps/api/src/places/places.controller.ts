import { fold, placeKeys, slugFor } from '@hub/core';
import { and, asc, eq, placeProposals, places, sql } from '@hub/db';
import { Body, ConflictException, Controller, Get, HttpCode, NotFoundException, Param, Patch, Post } from '@nestjs/common';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { ClientIp, CurrentUser, RequirePermission, type AuthUser } from '../auth/decorators.js';
import { isUniqueViolation } from '../common/db-errors.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { Database } from '../db/database.js';
import { linkSourcePage, relink } from './proposals.js';

const Name = z.string().trim().min(1).max(200);
const Names = z.object({ sq: Name, en: Name.optional(), it: Name.optional(), de: Name.optional() }).strict();
const Slug = z
  .string()
  .trim()
  .min(2)
  .max(80)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'Use lower-case letters, digits and hyphens, e.g. "blue-eye"');
const Aliases = z.array(z.string().trim().min(2).max(80)).max(30);
const Optional = z.string().trim().max(120).nullable();
/** Google's identifier for the place, e.g. ChIJ05IRjKHxEQ0RJLV_5NLdK2w. The only thing Google lets us store. */
const GooglePlaceId = z.string().trim().regex(/^[A-Za-z0-9_-]{10,300}$/, 'A Google place ID is letters, digits, "-" and "_" only').nullable();
const Fields = {
  names: Names,
  type: z.string().trim().min(2).max(40),
  city: Optional,
  region: Optional,
  /** WGS84. Both or neither. */
  lat: z.number().min(-90).max(90).nullable(),
  lon: z.number().min(-180).max(180).nullable(),
  aliases: Aliases,
};
/** Latitude and longitude come as a pair: both given, or both left out (or both cleared). */
const both = (v: { lat?: number | null | undefined; lon?: number | null | undefined }) => (v.lat === undefined) === (v.lon === undefined) && (v.lat == null) === (v.lon == null);
const CreateBody = z
  .object({ slug: Slug, ...Fields, city: Optional.optional(), region: Optional.optional(), lat: Fields.lat.optional(), lon: Fields.lon.optional(), aliases: Aliases.default([]), googlePlaceId: GooglePlaceId.optional() })
  .strict()
  .refine(both, { message: 'Give both latitude and longitude, or neither' });
const UpdateBody = z
  .object({ names: Names, type: Fields.type, city: Optional, region: Optional, lat: Fields.lat, lon: Fields.lon, aliases: Aliases, active: z.boolean(), googlePlaceId: GooglePlaceId })
  .partial()
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Nothing to change' })
  .refine(both, { message: 'Give both latitude and longitude, or neither' });

const AcceptBody = z.object({ slug: Slug, names: Names, type: Fields.type, city: Optional.optional(), region: Optional.optional() }).strict();
const MergeBody = z.object({ placeId: z.uuid() }).strict();
const Id = z.uuid();

/** Spellings are compared folded, so store them tidy: lower case, no "#", no doubles. */
const tidyAliases = (list: string[]) => [...new Set(list.map((a) => a.replace(/^#/, '').toLowerCase().trim()).filter(Boolean))];

/** The place catalogue: a picker list for every role, and editing for those who manage places. */
@Controller('admin/places')
export class PlacesController {
  constructor(
    private readonly database: Database,
    private readonly audit: AuditService,
  ) {}

  @RequirePermission('content:read')
  @Get()
  async list(@CurrentUser() actor: AuthUser) {
    const rows = await this.database.withTenant(actor.tenantId, (tx) =>
      tx
        .select({ id: places.id, slug: places.slug, names: places.names, type: places.type, city: places.city, region: places.region })
        .from(places)
        .where(eq(places.active, true))
        .orderBy(asc(places.slug)),
    );
    return { items: rows.map((p) => ({ ...p, name: p.names.en ?? p.names.sq ?? p.slug })) };
  }

  /** Every place, hidden ones included, with what the editing screen shows. */
  @RequirePermission('places:manage')
  @Get('manage')
  async manage(@CurrentUser() actor: AuthUser) {
    const rows = await this.database.withTenant(actor.tenantId, (tx) =>
      tx
        .select({
          id: places.id,
          slug: places.slug,
          names: places.names,
          type: places.type,
          city: places.city,
          region: places.region,
          aliases: places.aliases,
          googlePlaceId: places.googlePlaceId,
          googlePlaceIdCheckedAt: places.googlePlaceIdCheckedAt,
          active: places.active,
          lat: sql<number | null>`ST_Y(${places.geom})`,
          lon: sql<number | null>`ST_X(${places.geom})`,
          published: sql<number>`(select count(*)::int from content_items c where c.place_id = ${places.id} and c.status = 'published')`,
          inReview: sql<number>`(select count(*)::int from content_items c where c.place_id = ${places.id} and c.status = 'in_review')`,
        })
        .from(places)
        .orderBy(asc(places.slug)),
    );
    return { items: rows };
  }

  @RequirePermission('places:manage')
  @Post()
  async create(@CurrentUser() actor: AuthUser, @Body(new ZodPipe(CreateBody)) body: z.infer<typeof CreateBody>, @ClientIp() ip: string | undefined) {
    try {
      return await this.database.withTenant(actor.tenantId, async (tx) => {
        const values = {
          tenantId: actor.tenantId,
          slug: body.slug,
          names: body.names as Record<string, string>,
          type: body.type,
          city: body.city ?? null,
          region: body.region ?? null,
          aliases: tidyAliases(body.aliases),
          googlePlaceId: body.googlePlaceId ?? null,
          googlePlaceIdCheckedAt: body.googlePlaceId ? new Date() : null,
          geom: body.lat != null && body.lon != null ? { x: body.lon, y: body.lat } : null,
        };
        const [row] = await tx.insert(places).values(values).returning({ id: places.id });
        await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'place.create', entity: 'place', entityId: row!.id, after: { slug: body.slug, names: body.names, type: body.type } });
        return { id: row!.id };
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw new ConflictException(`A place with the short name "${body.slug}" already exists`);
      throw err;
    }
  }

  /**
   * The short name (slug) cannot change: websites address the place by it.
   * Hiding a place (active: false) removes it from pickers, from place linking and from the
   * content API's place list and place pages. Its items are not touched: they stay in the
   * feed and in search until someone unpublishes them (a takedown does that in one step).
   */
  @RequirePermission('places:manage')
  @Patch(':id')
  async update(@CurrentUser() actor: AuthUser, @Param('id', new ZodPipe(z.uuid())) id: string, @Body(new ZodPipe(UpdateBody)) body: z.infer<typeof UpdateBody>, @ClientIp() ip: string | undefined) {
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const [before] = await tx.select().from(places).where(eq(places.id, id)).for('update');
      if (!before) throw new NotFoundException('Place not found');
      const set: Partial<typeof places.$inferInsert> = {};
      if (body.names !== undefined) set.names = body.names as Record<string, string>;
      if (body.type !== undefined) set.type = body.type;
      if (body.city !== undefined) set.city = body.city;
      if (body.region !== undefined) set.region = body.region;
      if (body.aliases !== undefined) set.aliases = tidyAliases(body.aliases);
      if (body.active !== undefined) set.active = body.active;
      if (body.googlePlaceId !== undefined && body.googlePlaceId !== before.googlePlaceId) {
        set.googlePlaceId = body.googlePlaceId;
        // Just entered by a person: counts as checked now.
        set.googlePlaceIdCheckedAt = body.googlePlaceId ? new Date() : null;
      }
      if (body.lat !== undefined && body.lon !== undefined) set.geom = body.lat === null || body.lon === null ? null : { x: body.lon, y: body.lat };
      await tx.update(places).set(set).where(eq(places.id, id));
      const changed = Object.keys(body).filter((k) => body[k as keyof typeof body] !== undefined);
      await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'place.update', entity: 'place', entityId: id, before: { names: before.names, type: before.type, city: before.city, region: before.region, aliases: before.aliases, active: before.active }, after: { ...body, changed } });
      return { id };
    });
  }

  // ---------------------------------------------------------------- proposed places

  /**
   * Places found in collected content and waiting for a decision: pages from a site
   * section marked as describing places. `suggestedSlug` is free at the time of asking.
   */
  @RequirePermission('places:manage')
  @Get('proposals')
  async proposals(@CurrentUser() actor: AuthUser) {
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const rows = await tx
        .select({ id: placeProposals.id, name: placeProposals.name, type: placeProposals.type, city: placeProposals.city, sourceUrl: placeProposals.sourceUrl, createdAt: placeProposals.createdAt })
        .from(placeProposals)
        .where(eq(placeProposals.status, 'proposed'))
        .orderBy(asc(placeProposals.name))
        .limit(500);
      const taken = new Set((await tx.select({ slug: places.slug }).from(places)).map((p) => p.slug));
      return {
        items: rows.map((row) => {
          const base = slugFor(row.name) || 'place';
          let slug = base;
          for (let n = 2; taken.has(slug); n++) slug = `${base.slice(0, 76)}-${n}`;
          return { ...row, suggestedSlug: slug };
        }),
      };
    });
  }

  /** The proposal becomes a place, the page it came from is linked to it, and items still waiting for review are linked again. */
  @RequirePermission('places:manage')
  @Post('proposals/:id/accept')
  async accept(@CurrentUser() actor: AuthUser, @Param('id', new ZodPipe(Id)) id: string, @Body(new ZodPipe(AcceptBody)) body: z.infer<typeof AcceptBody>, @ClientIp() ip: string | undefined) {
    try {
      return await this.database.withTenant(actor.tenantId, async (tx) => {
        const proposal = await this.openProposal(tx, id);
        const [place] = await tx
          .insert(places)
          .values({ tenantId: actor.tenantId, slug: body.slug, names: body.names as Record<string, string>, type: body.type, city: body.city ?? null, region: body.region ?? null })
          .returning({ id: places.id });
        await tx.update(placeProposals).set({ status: 'accepted', placeId: place!.id, decidedBy: actor.id, decidedAt: new Date() }).where(eq(placeProposals.id, id));
        await linkSourcePage(tx, proposal.sourceUrl, place!.id);
        const relinked = await relink(tx);
        await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'place.proposal_accept', entity: 'place', entityId: place!.id, after: { slug: body.slug, names: body.names, type: body.type, from: proposal.sourceUrl } });
        return { id: place!.id, relinked };
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw new ConflictException(`A place with the short name "${body.slug}" already exists`);
      throw err;
    }
  }

  /** The proposal is another name for a place the catalogue has: its name is kept as a spelling of that place. */
  @RequirePermission('places:manage')
  @Post('proposals/:id/merge')
  async merge(@CurrentUser() actor: AuthUser, @Param('id', new ZodPipe(Id)) id: string, @Body(new ZodPipe(MergeBody)) body: z.infer<typeof MergeBody>, @ClientIp() ip: string | undefined) {
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const proposal = await this.openProposal(tx, id);
      const [place] = await tx.select().from(places).where(eq(places.id, body.placeId)).for('update');
      if (!place) throw new NotFoundException('Place not found');
      const spelling = proposal.name.toLowerCase().trim().slice(0, 80);
      const known = placeKeys({ id: place.id, slug: place.slug, names: place.names, aliases: place.aliases, type: place.type });
      if (!known.includes(fold(proposal.name)) && place.aliases.length < 30) {
        await tx.update(places).set({ aliases: [...place.aliases, spelling] }).where(eq(places.id, place.id));
      }
      await tx.update(placeProposals).set({ status: 'merged', placeId: place.id, decidedBy: actor.id, decidedAt: new Date() }).where(eq(placeProposals.id, id));
      await linkSourcePage(tx, proposal.sourceUrl, place.id);
      const relinked = await relink(tx);
      await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'place.proposal_merge', entity: 'place', entityId: place.id, after: { name: proposal.name, from: proposal.sourceUrl } });
      return { id: place.id, relinked };
    });
  }

  /** Not a place we want. The page is never proposed again. */
  @RequirePermission('places:manage')
  @Post('proposals/:id/reject')
  @HttpCode(204)
  async reject(@CurrentUser() actor: AuthUser, @Param('id', new ZodPipe(Id)) id: string, @ClientIp() ip: string | undefined): Promise<void> {
    await this.database.withTenant(actor.tenantId, async (tx) => {
      const proposal = await this.openProposal(tx, id);
      await tx.update(placeProposals).set({ status: 'rejected', decidedBy: actor.id, decidedAt: new Date() }).where(eq(placeProposals.id, id));
      await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'place.proposal_reject', entity: 'place_proposal', entityId: id, after: { name: proposal.name, from: proposal.sourceUrl } });
    });
  }

  /** Link again the items still waiting for review, after places or spellings were edited by hand. */
  @RequirePermission('places:manage')
  @Post('relink')
  @HttpCode(200)
  async relinkWaiting(@CurrentUser() actor: AuthUser, @ClientIp() ip: string | undefined) {
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const result = await relink(tx);
      await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'place.relink', entity: 'place', after: { ...result } });
      return result;
    });
  }

  private async openProposal(tx: Parameters<Parameters<Database['withTenant']>[1]>[0], id: string) {
    const [proposal] = await tx.select().from(placeProposals).where(and(eq(placeProposals.id, id), eq(placeProposals.status, 'proposed'))).for('update');
    if (!proposal) throw new NotFoundException('Proposal not found, or already decided');
    return proposal;
  }
}
