import { ALERT_CHANNEL_KINDS } from '@hub/core';
import { WEBHOOK_EVENTS } from '@hub/db';
import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post } from '@nestjs/common';
import { z } from 'zod';
import { ClientIp, CurrentUser, RequirePermission, type AuthUser } from '../auth/decorators.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { IntegrationsService } from './integrations.service.js';

const Id = z.uuid();
const Name = z.string().trim().min(1).max(120);
const Rate = z.number().int().min(1).max(6000);
const Events = z.array(z.enum(WEBHOOK_EVENTS)).min(1).max(WEBHOOK_EVENTS.length);

const KeyCreate = z.object({ name: Name, rateLimitPerMinute: Rate.default(120) }).strict();
const KeyUpdate = z.object({ active: z.boolean().optional(), rateLimitPerMinute: Rate.optional() }).strict().refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Nothing to change' });
const HookCreate = z.object({ url: z.string().trim().max(2000), events: Events.default([...WEBHOOK_EVENTS]) }).strict();
const HookUpdate = z.object({ url: z.string().trim().max(2000).optional(), events: Events.optional(), active: z.boolean().optional() }).strict().refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Nothing to change' });
const ChannelCreate = z.object({ kind: z.enum(ALERT_CHANNEL_KINDS), name: Name, url: z.string().trim().max(500).optional(), chatId: z.string().trim().max(100).optional(), to: z.string().trim().max(254).optional() }).strict();
const ChannelUpdate = z.object({ enabled: z.boolean() }).strict();

/** API keys, webhooks and alert channels: everything the website and the operator's chat connect through. */
@Controller('admin')
export class IntegrationsController {
  constructor(private readonly integrations: IntegrationsService) {}

  @RequirePermission('integrations:manage')
  @Get('api-keys')
  async keys(@CurrentUser() actor: AuthUser) {
    return { items: await this.integrations.listKeys(actor) };
  }

  @RequirePermission('integrations:manage')
  @Post('api-keys')
  createKey(@CurrentUser() actor: AuthUser, @Body(new ZodPipe(KeyCreate)) body: z.infer<typeof KeyCreate>, @ClientIp() ip: string | undefined) {
    return this.integrations.createKey(actor, body.name, body.rateLimitPerMinute, ip);
  }

  @RequirePermission('integrations:manage')
  @Patch('api-keys/:id')
  updateKey(@CurrentUser() actor: AuthUser, @Param('id', new ZodPipe(Id)) id: string, @Body(new ZodPipe(KeyUpdate)) body: z.infer<typeof KeyUpdate>, @ClientIp() ip: string | undefined) {
    return this.integrations.updateKey(actor, id, body, ip);
  }

  @RequirePermission('integrations:manage')
  @Delete('api-keys/:id')
  @HttpCode(204)
  deleteKey(@CurrentUser() actor: AuthUser, @Param('id', new ZodPipe(Id)) id: string, @ClientIp() ip: string | undefined) {
    return this.integrations.deleteKey(actor, id, ip);
  }

  @RequirePermission('integrations:manage')
  @Get('webhooks')
  async hooks(@CurrentUser() actor: AuthUser) {
    return { items: await this.integrations.listWebhooks(actor), events: WEBHOOK_EVENTS };
  }

  @RequirePermission('integrations:manage')
  @Post('webhooks')
  createHook(@CurrentUser() actor: AuthUser, @Body(new ZodPipe(HookCreate)) body: z.infer<typeof HookCreate>, @ClientIp() ip: string | undefined) {
    return this.integrations.createWebhook(actor, body, ip);
  }

  @RequirePermission('integrations:manage')
  @Patch('webhooks/:id')
  updateHook(@CurrentUser() actor: AuthUser, @Param('id', new ZodPipe(Id)) id: string, @Body(new ZodPipe(HookUpdate)) body: z.infer<typeof HookUpdate>, @ClientIp() ip: string | undefined) {
    return this.integrations.updateWebhook(actor, id, body, ip);
  }

  @RequirePermission('integrations:manage')
  @Delete('webhooks/:id')
  @HttpCode(204)
  deleteHook(@CurrentUser() actor: AuthUser, @Param('id', new ZodPipe(Id)) id: string, @ClientIp() ip: string | undefined) {
    return this.integrations.deleteWebhook(actor, id, ip);
  }

  @RequirePermission('integrations:manage')
  @Post('webhook-deliveries/:id/retry')
  @HttpCode(200)
  async retry(@CurrentUser() actor: AuthUser, @Param('id', new ZodPipe(Id)) id: string, @ClientIp() ip: string | undefined) {
    await this.integrations.retryDelivery(actor, id, ip);
    return { ok: true };
  }

  @RequirePermission('alerts:manage')
  @Get('alert-channels')
  channels(@CurrentUser() actor: AuthUser) {
    return this.integrations.listChannels(actor);
  }

  @RequirePermission('alerts:manage')
  @Post('alert-channels')
  createChannel(@CurrentUser() actor: AuthUser, @Body(new ZodPipe(ChannelCreate)) body: z.infer<typeof ChannelCreate>, @ClientIp() ip: string | undefined) {
    return this.integrations.createChannel(actor, body, ip);
  }

  @RequirePermission('alerts:manage')
  @Patch('alert-channels/:id')
  async updateChannel(@CurrentUser() actor: AuthUser, @Param('id', new ZodPipe(Id)) id: string, @Body(new ZodPipe(ChannelUpdate)) body: z.infer<typeof ChannelUpdate>, @ClientIp() ip: string | undefined) {
    await this.integrations.updateChannel(actor, id, body.enabled, ip);
    return { ok: true };
  }

  @RequirePermission('alerts:manage')
  @Delete('alert-channels/:id')
  @HttpCode(204)
  deleteChannel(@CurrentUser() actor: AuthUser, @Param('id', new ZodPipe(Id)) id: string, @ClientIp() ip: string | undefined) {
    return this.integrations.deleteChannel(actor, id, ip);
  }

  @RequirePermission('alerts:manage')
  @Post('alert-channels/:id/test')
  @HttpCode(200)
  testChannel(@CurrentUser() actor: AuthUser, @Param('id', new ZodPipe(Id)) id: string) {
    return this.integrations.testChannel(actor, id);
  }
}
