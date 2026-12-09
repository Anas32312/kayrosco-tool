import { TAKEDOWN_SCOPES, TAKEDOWN_STATUSES } from '@hub/core';
import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { ClientIp, CurrentUser, RequirePermission, type AuthUser } from '../auth/decorators.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { TakedownsService } from './takedowns.service.js';

const Id = z.uuid();
const CreateBody = z
  .object({
    requester: z.string().trim().min(1).max(300),
    requesterContact: z.string().trim().max(300).optional(),
    scope: z.enum(TAKEDOWN_SCOPES),
    targetId: Id,
    reason: z.string().trim().max(4000).optional(),
  })
  .strict();
const StatusBody = z.object({ status: z.enum(['in_progress', 'rejected']), note: z.string().trim().max(1000).optional() }).strict();

@Controller('admin/takedowns')
export class TakedownsController {
  constructor(private readonly takedowns: TakedownsService) {}

  @RequirePermission('takedowns:manage')
  @Get()
  async list(@CurrentUser() actor: AuthUser, @Query('status', new ZodPipe(z.enum(TAKEDOWN_STATUSES).optional())) status: (typeof TAKEDOWN_STATUSES)[number] | undefined) {
    return { items: await this.takedowns.list(actor, status) };
  }

  @RequirePermission('takedowns:manage')
  @Get('targets')
  targets(@CurrentUser() actor: AuthUser, @Query('q', new ZodPipe(z.string().trim().min(2).max(100))) q: string) {
    return this.takedowns.findTargets(actor, q);
  }

  @RequirePermission('takedowns:manage')
  @Post()
  async create(@CurrentUser() actor: AuthUser, @Body(new ZodPipe(CreateBody)) body: z.infer<typeof CreateBody>, @ClientIp() ip: string | undefined) {
    return { id: await this.takedowns.create(actor, body, ip) };
  }

  @RequirePermission('takedowns:manage')
  @Post(':id/status')
  @HttpCode(200)
  async status(@CurrentUser() actor: AuthUser, @Param('id', new ZodPipe(Id)) id: string, @Body(new ZodPipe(StatusBody)) body: z.infer<typeof StatusBody>, @ClientIp() ip: string | undefined) {
    await this.takedowns.setStatus(actor, id, body.status, body.note, ip);
    return { ok: true };
  }

  @RequirePermission('takedowns:manage')
  @Post(':id/execute')
  @HttpCode(200)
  execute(@CurrentUser() actor: AuthUser, @Param('id', new ZodPipe(Id)) id: string, @ClientIp() ip: string | undefined) {
    return this.takedowns.execute(actor, id, ip);
  }
}
