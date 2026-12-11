import { SOURCES, WATCH_TARGET_KINDS } from '@hub/core';
import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { ClientIp, CurrentUser, RequirePermission, type AuthUser } from '../auth/decorators.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { TargetsService } from './targets.service.js';

const Id = z.uuid();
const Text = (max: number) => z.string().trim().max(max);

/** For a site target whose pages each describe one place: the type of those places ("attraction", "city"). */
const PlacesType = z.string().trim().min(2).max(40).nullish();

const CreateBody = z
  .object({
    kind: z.enum(WATCH_TARGET_KINDS),
    source: z.enum(SOURCES),
    value: Text(300).optional(),
    placeId: Id.nullish(),
    city: Text(120).nullish(),
    schedule: Text(10).nullish(),
    active: z.boolean().optional(),
    placesType: PlacesType,
  })
  .strict();

const UpdateBody = z
  .object({ placeId: Id.nullish(), city: Text(120).nullish(), schedule: Text(10).nullish(), active: z.boolean().optional(), placesType: PlacesType })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Nothing to change' });

const ListQuery = z.object({
  source: z.enum(SOURCES).optional(),
  kind: z.enum(WATCH_TARGET_KINDS).optional(),
  active: z.enum(['true', 'false']).optional(),
  q: Text(100).optional(),
});

/** About 1,000 rows of targets fit well inside this. */
const ImportBody = z.object({ csv: z.string().min(1).max(400_000) }).strict();

@Controller('admin/targets')
export class TargetsController {
  constructor(private readonly targets: TargetsService) {}

  @RequirePermission('targets:read')
  @Get()
  async list(@CurrentUser() actor: AuthUser, @Query(new ZodPipe(ListQuery)) query: z.infer<typeof ListQuery>) {
    return { items: await this.targets.list(actor, { source: query.source, kind: query.kind, q: query.q || undefined, active: query.active === undefined ? undefined : query.active === 'true' }) };
  }

  @RequirePermission('targets:manage')
  @Post()
  create(@CurrentUser() actor: AuthUser, @Body(new ZodPipe(CreateBody)) body: z.infer<typeof CreateBody>, @ClientIp() ip: string | undefined) {
    return this.targets.create(actor, body, ip);
  }

  @RequirePermission('targets:manage')
  @Post('import')
  @HttpCode(200)
  import(@CurrentUser() actor: AuthUser, @Body(new ZodPipe(ImportBody)) body: z.infer<typeof ImportBody>, @ClientIp() ip: string | undefined) {
    return this.targets.importCsv(actor, body.csv, ip);
  }

  @RequirePermission('targets:manage')
  @Patch(':id')
  update(@CurrentUser() actor: AuthUser, @Param('id', new ZodPipe(Id)) id: string, @Body(new ZodPipe(UpdateBody)) body: z.infer<typeof UpdateBody>, @ClientIp() ip: string | undefined) {
    return this.targets.update(actor, id, body, ip);
  }

  @RequirePermission('targets:manage')
  @Delete(':id')
  @HttpCode(204)
  remove(@CurrentUser() actor: AuthUser, @Param('id', new ZodPipe(Id)) id: string, @ClientIp() ip: string | undefined) {
    return this.targets.remove(actor, id, ip);
  }

  @RequirePermission('targets:manage')
  @Post(':id/run')
  @HttpCode(202)
  run(@CurrentUser() actor: AuthUser, @Param('id', new ZodPipe(Id)) id: string, @ClientIp() ip: string | undefined) {
    return this.targets.runNow(actor, id, ip);
  }
}
