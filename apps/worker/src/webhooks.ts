/**
 * Webhook delivery: sends the rows the API queued (the outbox) to the subscribers' URLs.
 *
 * - Body is JSON; header X-Hub-Signature is "sha256=" + HMAC-SHA256 of the raw body with the
 *   webhook's secret, so the receiver can check it came from here.
 * - A 2xx answer is success. Anything else retries with growing waits (1, 2, 4 ... minutes,
 *   capped at 6 hours) up to MAX_ATTEMPTS, then the delivery is marked failed; the panel can retry it.
 * - The address is checked every time, after DNS: a name that points at a private address
 *   (a server-side request forgery) is refused. Redirects are not followed.
 */
import { createHmac } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { privateAddressRefusal, publicFetch } from '@hub/connectors';
import { checkWebhookUrl, isPrivateAddress } from '@hub/core';
import { and, asc, eq, lte, sql, webhookDeliveries, webhooks, withTenant, type Db } from '@hub/db';
import { tenantIds } from './scheduler.js';

export const MAX_ATTEMPTS = 8;
const TIMEOUT_MS = 10_000;
const MAX_WAIT_MS = 6 * 60 * 60_000;

export interface DeliveryDeps {
  db: Db;
  now: () => number;
  /** Dev only: allow http and private addresses (WEBHOOK_ALLOW_PRIVATE, never in production). */
  allowPrivate?: boolean;
  fetch?: typeof fetch;
  resolve?: (host: string) => Promise<string[]>;
  batchLimit?: number;
  onlyTenants?: readonly string[];
}

export interface DeliveryResult {
  delivered: number;
  retrying: number;
  failed: number;
}

export function sign(secret: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

/** Wait before the next try, after `attempts` tries so far. */
export function backoffMs(attempts: number): number {
  return Math.min(MAX_WAIT_MS, 60_000 * 2 ** Math.max(0, attempts - 1));
}

const defaultResolve = async (host: string) => (await lookup(host, { all: true })).map((a) => a.address);

/** Why this address may not be called, or null when it may. */
export async function refuseReason(url: string, deps: Pick<DeliveryDeps, 'allowPrivate' | 'resolve'>): Promise<string | null> {
  const check = checkWebhookUrl(url, { allowHttp: deps.allowPrivate ?? false });
  if (!check.ok) return check.message ?? 'Address refused';
  if (deps.allowPrivate) return null;
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  let addresses: string[];
  try {
    addresses = await (deps.resolve ?? defaultResolve)(host);
  } catch {
    return `Cannot resolve ${host}`;
  }
  if (addresses.length === 0) return `Cannot resolve ${host}`;
  const bad = addresses.find((a) => isPrivateAddress(a));
  // The address itself is not repeated: the message is shown to the tenant.
  return bad ? `${host} points to a private address` : null;
}

export async function runWebhookTick(deps: DeliveryDeps): Promise<DeliveryResult> {
  const total: DeliveryResult = { delivered: 0, retrying: 0, failed: 0 };
  // The pre-check above gives a clear message; this is what enforces it. The connection is
  // opened through the public-only dispatcher, which checks the address it really connects
  // to, so a name that answers differently a second time (DNS rebinding) gains nothing.
  const guarded = ((url: string, init: RequestInit) =>
    publicFetch(url, { method: init.method ?? 'POST', headers: init.headers as Record<string, string>, body: init.body as string, redirect: 'manual', timeoutMs: TIMEOUT_MS, ...(init.signal && { signal: init.signal }) })) as unknown as typeof fetch;
  const send = deps.fetch ?? (deps.allowPrivate ? fetch : guarded);
  for (const tenantId of deps.onlyTenants ?? (await tenantIds(deps.db))) {
    const now = new Date(deps.now());
    const due = await withTenant(deps.db, tenantId, (tx) =>
      tx
        .select({ id: webhookDeliveries.id, event: webhookDeliveries.event, payload: webhookDeliveries.payload, attempts: webhookDeliveries.attempts, url: webhooks.url, secret: webhooks.secret, active: webhooks.active })
        .from(webhookDeliveries)
        .innerJoin(webhooks, eq(webhooks.id, webhookDeliveries.webhookId))
        .where(and(eq(webhookDeliveries.status, 'pending'), lte(webhookDeliveries.nextAttemptAt, now)))
        .orderBy(asc(webhookDeliveries.nextAttemptAt))
        .limit(deps.batchLimit ?? 100),
    );

    for (const d of due) {
      const attempts = d.attempts + 1;
      let code: number | null = null;
      let error: string | null = null;
      let permanent = false;
      if (!d.active) {
        error = 'Webhook is switched off';
        permanent = true;
      } else {
        const refused = await refuseReason(d.url, deps);
        if (refused) {
          error = refused;
          permanent = true;
        } else {
          const body = JSON.stringify({ ...d.payload, deliveryId: d.id });
          try {
            const res = await send(d.url, {
              method: 'POST',
              redirect: 'manual',
              signal: AbortSignal.timeout(TIMEOUT_MS),
              headers: { 'content-type': 'application/json', 'user-agent': 'AlbaniaContentHub-Webhook/1', 'x-hub-event': d.event, 'x-hub-delivery': d.id, 'x-hub-signature': sign(d.secret, body) },
              body,
            });
            code = res.status;
            if (res.status < 200 || res.status >= 300) error = `Receiver answered ${res.status}`;
          } catch (err) {
            if (privateAddressRefusal(err)) {
              error = 'The address points to a private network';
              permanent = true;
            } else error = err instanceof Error ? err.message.slice(0, 300) : 'Request failed';
          }
        }
      }

      const done = error === null;
      const giveUp = !done && (permanent || attempts >= MAX_ATTEMPTS);
      await withTenant(deps.db, tenantId, (tx) =>
        tx
          .update(webhookDeliveries)
          .set({
            attempts,
            lastStatusCode: code,
            lastError: error,
            status: done ? 'delivered' : giveUp ? 'failed' : 'pending',
            deliveredAt: done ? new Date(deps.now()) : null,
            nextAttemptAt: done || giveUp ? sql`next_attempt_at` : new Date(deps.now() + backoffMs(attempts)),
          })
          .where(eq(webhookDeliveries.id, d.id)),
      );
      if (done) total.delivered++;
      else if (giveUp) total.failed++;
      else total.retrying++;
    }
  }
  return total;
}
