import { DATA_TYPES } from '@hub/core';
import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { ClientIp, CurrentUser, RequirePermission, type AuthUser } from '../auth/decorators.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { TargetsService } from '../targets/targets.service.js';
import { SourcesService } from './sources.service.js';

const Key = z.string().regex(/^[a-z_]+\.[a-z_]+$/).max(60);
/** Cents; null removes the cap. 10,000,000 cents is 100,000 in the account currency. */
const Cents = z.number().int().min(0).max(10_000_000).nullable();

const UpdateBody = z
  .object({ enabled: z.boolean().optional(), dailyBudgetCents: Cents.optional(), monthlyBudgetCents: Cents.optional(), rateLimitPerMinute: z.number().int().min(1).max(6000).nullable().optional() })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Nothing to change' });

/** Minutes, up to 90 days; null puts the default back. */
const Minutes = z.number().int().min(1).max(129_600).nullable().optional();
const SettingsBody = z
  .object({
    intervals: z.partialRecord(z.enum(DATA_TYPES), z.object({ normalMinutes: Minutes, highSeasonMinutes: Minutes }).strict()).optional(),
    budget: z.object({ dailyCents: Cents.optional(), monthlyCents: Cents.optional() }).strict().optional(),
  })
  .strict()
  .refine((v) => v.intervals !== undefined || v.budget !== undefined, { message: 'Nothing to change' });

@Controller('admin/sources')
export class SourcesController {
  constructor(
    private readonly sources: SourcesService,
    private readonly targets: TargetsService,
  ) {}

  @RequirePermission('sources:read')
  @Get()
  list(@CurrentUser() actor: AuthUser) {
    return this.sources.list(actor);
  }

  @RequirePermission('sources:manage')
  @Patch('settings')
  settings(@CurrentUser() actor: AuthUser, @Body(new ZodPipe(SettingsBody)) body: z.infer<typeof SettingsBody>, @ClientIp() ip: string | undefined) {
    return this.sources.updateSettings(actor, body, ip);
  }

  @RequirePermission('sources:read')
  @Get(':key/runs')
  async runs(@CurrentUser() actor: AuthUser, @Param('key', new ZodPipe(Key)) key: string, @Query('limit', new ZodPipe(z.coerce.number().int().min(1).max(200).default(50))) limit: number) {
    return { items: await this.sources.runs(actor, key, limit) };
  }

  @RequirePermission('sources:manage')
  @Patch(':key')
  update(@CurrentUser() actor: AuthUser, @Param('key', new ZodPipe(Key)) key: string, @Body(new ZodPipe(UpdateBody)) body: z.infer<typeof UpdateBody>, @ClientIp() ip: string | undefined) {
    return this.sources.update(actor, key, body, ip);
  }

  @RequirePermission('sources:manage')
  @Post(':key/run')
  @HttpCode(202)
  run(@CurrentUser() actor: AuthUser, @Param('key', new ZodPipe(Key)) key: string, @ClientIp() ip: string | undefined) {
    return this.targets.runSource(actor, key, ip);
  }
}
