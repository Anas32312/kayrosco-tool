import { CATEGORIES, CONTENT_STATUSES, SOURCES } from '@hub/core';
import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { ClientIp, CurrentUser, RequirePermission, type AuthUser } from '../auth/decorators.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { ReviewService } from './review.service.js';

const Id = z.uuid();
const Note = z.string().trim().max(1000).optional();
const NoteBody = z.object({ note: Note }).strict();
const Summary = z.string().max(2000);

const ListQuery = z.object({
  status: z.enum(CONTENT_STATUSES).default('in_review'),
  source: z.enum(SOURCES).optional(),
  placeId: Id.optional(),
  noPlace: z.enum(['true', 'false']).optional(),
  q: z.string().trim().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

const EditBody = z
  .object({
    title: z.string().max(500).nullable().optional(),
    category: z.enum(CATEGORIES).optional(),
    summaries: z.object({ sq: Summary.optional(), en: Summary.optional(), it: Summary.optional(), de: Summary.optional() }).strict().optional(),
    note: Note,
  })
  .strict();

const PlaceBody = z.object({ placeId: Id.nullable(), note: Note }).strict();
const MergeBody = z.object({ intoId: Id, note: Note }).strict();

/** The review queue and the actions a moderator takes on an item. */
@Controller('admin/content')
export class ReviewController {
  constructor(private readonly review: ReviewService) {}

  @RequirePermission('content:read')
  @Get()
  list(@CurrentUser() actor: AuthUser, @Query(new ZodPipe(ListQuery)) query: z.infer<typeof ListQuery>) {
    return this.review.list(actor, {
      status: query.status,
      source: query.source,
      placeId: query.placeId,
      noPlace: query.noPlace === 'true',
      q: query.q || undefined,
      limit: query.limit,
      offset: query.offset,
    });
  }

  @RequirePermission('content:read')
  @Get(':id')
  get(@CurrentUser() actor: AuthUser, @Param('id', new ZodPipe(Id)) id: string) {
    return this.review.get(actor, id);
  }

  @RequirePermission('content:read')
  @Get(':id/similar')
  async similar(@CurrentUser() actor: AuthUser, @Param('id', new ZodPipe(Id)) id: string) {
    return { items: await this.review.similar(actor, id) };
  }

  @RequirePermission('content:moderate')
  @Post(':id/approve')
  @HttpCode(200)
  approve(@CurrentUser() actor: AuthUser, @Param('id', new ZodPipe(Id)) id: string, @Body(new ZodPipe(NoteBody)) body: z.infer<typeof NoteBody>, @ClientIp() ip: string | undefined) {
    return this.review.setStatus(actor, id, 'approve', body.note, ip);
  }

  @RequirePermission('content:moderate')
  @Post(':id/reject')
  @HttpCode(200)
  reject(@CurrentUser() actor: AuthUser, @Param('id', new ZodPipe(Id)) id: string, @Body(new ZodPipe(NoteBody)) body: z.infer<typeof NoteBody>, @ClientIp() ip: string | undefined) {
    return this.review.setStatus(actor, id, 'reject', body.note, ip);
  }

  @RequirePermission('content:moderate')
  @Post(':id/unpublish')
  @HttpCode(200)
  unpublish(@CurrentUser() actor: AuthUser, @Param('id', new ZodPipe(Id)) id: string, @Body(new ZodPipe(NoteBody)) body: z.infer<typeof NoteBody>, @ClientIp() ip: string | undefined) {
    return this.review.setStatus(actor, id, 'unpublish', body.note, ip);
  }

  @RequirePermission('content:moderate')
  @Patch(':id')
  edit(@CurrentUser() actor: AuthUser, @Param('id', new ZodPipe(Id)) id: string, @Body(new ZodPipe(EditBody)) body: z.infer<typeof EditBody>, @ClientIp() ip: string | undefined) {
    return this.review.edit(actor, id, body, ip);
  }

  @RequirePermission('content:moderate')
  @Post(':id/place')
  @HttpCode(200)
  place(@CurrentUser() actor: AuthUser, @Param('id', new ZodPipe(Id)) id: string, @Body(new ZodPipe(PlaceBody)) body: z.infer<typeof PlaceBody>, @ClientIp() ip: string | undefined) {
    return this.review.changePlace(actor, id, body.placeId, body.note, ip);
  }

  @RequirePermission('content:moderate')
  @Post(':id/merge')
  @HttpCode(200)
  merge(@CurrentUser() actor: AuthUser, @Param('id', new ZodPipe(Id)) id: string, @Body(new ZodPipe(MergeBody)) body: z.infer<typeof MergeBody>, @ClientIp() ip: string | undefined) {
    return this.review.merge(actor, id, body.intoId, body.note, ip);
  }
}
