/**
 * Webhook outbox. Called inside the transaction that changes content, so the change and
 * its notification commit or roll back together. The worker sends the rows later.
 */
import { and, eq } from 'drizzle-orm';
import { webhookDeliveries, webhooks } from './schema.js';
import type { Tx } from './client.js';

export const WEBHOOK_EVENTS = ['content.published', 'content.unpublished'] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export interface ContentEventInput {
  contentItemId: string;
  placeId: string | null;
  /** Why: "unpublished" or "taken_down" for content.unpublished; "updated" for a published item that changed. */
  reason?: string;
}

/** One delivery row per active webhook subscribed to the event. Returns how many were queued. */
export async function queueContentEvent(tx: Tx, tenantId: string, event: WebhookEvent, input: ContentEventInput, now: Date = new Date()): Promise<number> {
  const hooks = await tx.select({ id: webhooks.id, events: webhooks.events }).from(webhooks).where(and(eq(webhooks.tenantId, tenantId), eq(webhooks.active, true)));
  const subscribed = hooks.filter((h) => h.events.includes(event));
  if (subscribed.length === 0) return 0;
  await tx.insert(webhookDeliveries).values(
    subscribed.map((h) => ({
      tenantId,
      webhookId: h.id,
      event,
      contentItemId: input.contentItemId,
      payload: { event, occurredAt: now.toISOString(), contentItemId: input.contentItemId, placeId: input.placeId, ...(input.reason && { reason: input.reason }) },
      nextAttemptAt: now,
    })),
  );
  return subscribed.length;
}
