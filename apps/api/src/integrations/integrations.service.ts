import { createHash, randomBytes } from 'node:crypto';
import { checkSlackUrl, checkWebhookUrl, sendToChannel, type AlertChannelKind, type SendMail } from '@hub/core';
import { checkEmailAddress, mailerFromEnv } from '@hub/mail';
import { alertChannels, apiKeys, webhookDeliveries, webhooks, WEBHOOK_EVENTS, desc, eq } from '@hub/db';
import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/decorators.js';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { Database } from '../db/database.js';

export const KEY_PREFIX = 'hub_live_';

/** SHA-256 of a key, hex. The same function the content API uses to look keys up. */
export const hashApiKey = (key: string): string => createHash('sha256').update(key).digest('hex');

/** "https://hooks.slack.com/services/T0/B0/abcdef" -> "https://hooks.slack.com/services/…cdef" */
const maskSecret = (text: string): string => (text.length > 8 ? `${text.slice(0, text.lastIndexOf('/') > 0 ? text.indexOf('/services/') + 10 : 4)}…${text.slice(-4)}` : '…');

/** "operations@example.al" -> "op…@example.al": enough to recognise, not enough to harvest. */
const maskEmail = (text: string): string => text.replace(/^(.{1,2})[^@]*(@.*)$/, '$1…$2');

@Injectable()
export class IntegrationsService {
  /** Sends e-mail; undefined while e-mail is switched off. Replaceable in tests. */
  mail: SendMail | undefined = mailerFromEnv();

  constructor(
    private readonly database: Database,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  // ------------------------------------------------------------------ API keys

  listKeys(actor: AuthUser) {
    return this.database.withTenant(actor.tenantId, (tx) =>
      tx.select({ id: apiKeys.id, name: apiKeys.name, prefix: apiKeys.prefix, active: apiKeys.active, rateLimitPerMinute: apiKeys.rateLimitPerMinute, lastUsedAt: apiKeys.lastUsedAt, createdAt: apiKeys.createdAt }).from(apiKeys).orderBy(desc(apiKeys.createdAt)),
    );
  }

  /** The full key is returned here once and cannot be shown again: only its hash is stored. */
  async createKey(actor: AuthUser, name: string, rateLimitPerMinute: number, ip: string | undefined) {
    const key = `${KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const [row] = await tx
        .insert(apiKeys)
        .values({ tenantId: actor.tenantId, name, prefix: key.slice(0, KEY_PREFIX.length + 4), keyHash: hashApiKey(key), rateLimitPerMinute, createdBy: actor.id })
        .returning({ id: apiKeys.id, prefix: apiKeys.prefix });
      await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'api_key.create', entity: 'api_key', entityId: row!.id, after: { name, prefix: row!.prefix, rateLimitPerMinute } });
      return { id: row!.id, key, prefix: row!.prefix };
    });
  }

  async updateKey(actor: AuthUser, id: string, patch: { active?: boolean | undefined; rateLimitPerMinute?: number | undefined }, ip: string | undefined) {
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const [after] = await tx
        .update(apiKeys)
        .set({ ...(patch.active !== undefined && { active: patch.active }), ...(patch.rateLimitPerMinute !== undefined && { rateLimitPerMinute: patch.rateLimitPerMinute }) })
        .where(eq(apiKeys.id, id))
        .returning({ id: apiKeys.id, name: apiKeys.name, active: apiKeys.active, rateLimitPerMinute: apiKeys.rateLimitPerMinute });
      if (!after) throw new NotFoundException('API key not found');
      await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'api_key.update', entity: 'api_key', entityId: id, after });
      return after;
    });
  }

  async deleteKey(actor: AuthUser, id: string, ip: string | undefined): Promise<void> {
    await this.database.withTenant(actor.tenantId, async (tx) => {
      const [gone] = await tx.delete(apiKeys).where(eq(apiKeys.id, id)).returning({ id: apiKeys.id, name: apiKeys.name, prefix: apiKeys.prefix });
      if (!gone) throw new NotFoundException('API key not found');
      await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'api_key.delete', entity: 'api_key', entityId: id, before: gone });
    });
  }

  // ------------------------------------------------------------------ webhooks

  private checkUrl(url: string) {
    const check = checkWebhookUrl(url, { allowHttp: this.config.allowPrivateWebhooks });
    if (!check.ok) throw new BadRequestException(check.message);
    return check.url!.href;
  }

  async listWebhooks(actor: AuthUser) {
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const hooks = await tx.select({ id: webhooks.id, url: webhooks.url, events: webhooks.events, active: webhooks.active, createdAt: webhooks.createdAt }).from(webhooks).orderBy(desc(webhooks.createdAt));
      const recent = await tx
        .select({ id: webhookDeliveries.id, webhookId: webhookDeliveries.webhookId, event: webhookDeliveries.event, status: webhookDeliveries.status, attempts: webhookDeliveries.attempts, lastStatusCode: webhookDeliveries.lastStatusCode, lastError: webhookDeliveries.lastError, createdAt: webhookDeliveries.createdAt, deliveredAt: webhookDeliveries.deliveredAt })
        .from(webhookDeliveries)
        .orderBy(desc(webhookDeliveries.createdAt))
        .limit(200);
      return hooks.map((h) => ({ ...h, deliveries: recent.filter((d) => d.webhookId === h.id).slice(0, 10) }));
    });
  }

  /** The signing secret is returned here once. */
  async createWebhook(actor: AuthUser, input: { url: string; events: string[] }, ip: string | undefined) {
    const url = this.checkUrl(input.url);
    const secret = `whsec_${randomBytes(24).toString('base64url')}`;
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const [row] = await tx.insert(webhooks).values({ tenantId: actor.tenantId, url, secret, events: input.events }).returning({ id: webhooks.id });
      await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'webhook.create', entity: 'webhook', entityId: row!.id, after: { url, events: input.events } });
      return { id: row!.id, secret };
    });
  }

  async updateWebhook(actor: AuthUser, id: string, patch: { url?: string | undefined; events?: string[] | undefined; active?: boolean | undefined }, ip: string | undefined) {
    const url = patch.url === undefined ? undefined : this.checkUrl(patch.url);
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const [after] = await tx
        .update(webhooks)
        .set({ ...(url !== undefined && { url }), ...(patch.events !== undefined && { events: patch.events }), ...(patch.active !== undefined && { active: patch.active }) })
        .where(eq(webhooks.id, id))
        .returning({ id: webhooks.id, url: webhooks.url, events: webhooks.events, active: webhooks.active });
      if (!after) throw new NotFoundException('Webhook not found');
      await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'webhook.update', entity: 'webhook', entityId: id, after });
      return after;
    });
  }

  async deleteWebhook(actor: AuthUser, id: string, ip: string | undefined): Promise<void> {
    await this.database.withTenant(actor.tenantId, async (tx) => {
      const [gone] = await tx.delete(webhooks).where(eq(webhooks.id, id)).returning({ id: webhooks.id, url: webhooks.url });
      if (!gone) throw new NotFoundException('Webhook not found');
      await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'webhook.delete', entity: 'webhook', entityId: id, before: gone });
    });
  }

  /** Put a failed delivery back in line for the worker. */
  async retryDelivery(actor: AuthUser, id: string, ip: string | undefined): Promise<void> {
    await this.database.withTenant(actor.tenantId, async (tx) => {
      const [row] = await tx
        .update(webhookDeliveries)
        .set({ status: 'pending', attempts: 0, nextAttemptAt: new Date(), lastError: null })
        .where(eq(webhookDeliveries.id, id))
        .returning({ id: webhookDeliveries.id });
      if (!row) throw new NotFoundException('Delivery not found');
      await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'webhook.retry', entity: 'webhook_delivery', entityId: id });
    });
  }

  // ------------------------------------------------------------------ alert channels

  async listChannels(actor: AuthUser) {
    const rows = await this.database.withTenant(actor.tenantId, (tx) => tx.select().from(alertChannels).orderBy(desc(alertChannels.createdAt)));
    return {
      telegramConfigured: Boolean(this.config.telegramConfigured),
      emailConfigured: Boolean(this.mail),
      items: rows.map((r) => ({ id: r.id, kind: r.kind, name: r.name, enabled: r.enabled, target: r.kind === 'slack' ? maskSecret(r.config.url ?? '') : r.kind === 'email' ? maskEmail(r.config.to ?? '') : `chat ${r.config.chatId ?? ''}` })),
    };
  }

  async createChannel(actor: AuthUser, input: { kind: AlertChannelKind; name: string; url?: string | undefined; chatId?: string | undefined; to?: string | undefined }, ip: string | undefined) {
    if (input.kind === 'slack' && !(input.url && checkSlackUrl(input.url))) throw new BadRequestException('A Slack channel needs an incoming-webhook address (https://hooks.slack.com/services/…)');
    if (input.kind === 'telegram' && !input.chatId) throw new BadRequestException('A Telegram channel needs a chat id');
    if (input.kind === 'email' && !(input.to && checkEmailAddress(input.to))) throw new BadRequestException('An e-mail channel needs one e-mail address');
    const config: Record<string, string> = input.kind === 'slack' ? { url: input.url! } : input.kind === 'email' ? { to: input.to! } : { chatId: input.chatId! };
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const [row] = await tx.insert(alertChannels).values({ tenantId: actor.tenantId, kind: input.kind, name: input.name, config }).returning({ id: alertChannels.id });
      await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'alert_channel.create', entity: 'alert_channel', entityId: row!.id, after: { kind: input.kind, name: input.name } });
      return { id: row!.id };
    });
  }

  async updateChannel(actor: AuthUser, id: string, enabled: boolean, ip: string | undefined): Promise<void> {
    await this.database.withTenant(actor.tenantId, async (tx) => {
      const [row] = await tx.update(alertChannels).set({ enabled }).where(eq(alertChannels.id, id)).returning({ id: alertChannels.id });
      if (!row) throw new NotFoundException('Channel not found');
      await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'alert_channel.update', entity: 'alert_channel', entityId: id, after: { enabled } });
    });
  }

  async deleteChannel(actor: AuthUser, id: string, ip: string | undefined): Promise<void> {
    await this.database.withTenant(actor.tenantId, async (tx) => {
      const [gone] = await tx.delete(alertChannels).where(eq(alertChannels.id, id)).returning({ id: alertChannels.id, kind: alertChannels.kind, name: alertChannels.name });
      if (!gone) throw new NotFoundException('Channel not found');
      await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'alert_channel.delete', entity: 'alert_channel', entityId: id, before: gone });
    });
  }

  /** Send a test message so the operator sees that the channel works. */
  async testChannel(actor: AuthUser, id: string) {
    const [row] = await this.database.withTenant(actor.tenantId, (tx) => tx.select().from(alertChannels).where(eq(alertChannels.id, id)));
    if (!row) throw new NotFoundException('Channel not found');
    return sendToChannel(row, row.kind === 'email' ? 'Test message. Alerts will arrive at this address.' : 'Albania Content Hub: test message. Alerts will arrive here.', process.env, this.mail);
  }
}

export { WEBHOOK_EVENTS };
