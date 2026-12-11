/**
 * Alerts: looks for things a person should hear about and sends them to the tenant's
 * Slack / Telegram / e-mail channels. E-mail goes over SMTP through the operator's own
 * mail account and is off until SMTP_HOST is set (see docs/adr/0012-security-hardening.md).
 *
 * What is watched: a connector failing, the monthly budget at 80% and 100%, a new negative
 * review (rating 2 or lower), a hashtag suddenly much more frequent than usual, and a
 * takedown request that is due soon or overdue.
 *
 * The same condition is not sent again before its cooldown has passed (alert_state). A
 * condition is only recorded as sent when at least one channel received it, so adding a
 * channel later still delivers what is wrong right now.
 */
import { connectorInfo, sendToChannel, type NotifyResult, type SendMail } from '@hub/core';
import { alertChannels, alertState, eq, sql, tenants, withTenant, type Db } from '@hub/db';
import { tenantIds } from './scheduler.js';

const HOUR = 3_600_000;

export interface Alert {
  key: string;
  text: string;
  /** Not sent again for this long. Infinity: once. */
  cooldownMs: number;
}

export interface AlertDeps {
  db: Db;
  now: () => number;
  /** Replaceable in tests. */
  send?: (channel: { kind: string; config: Record<string, string> }, text: string) => Promise<NotifyResult>;
  onlyTenants?: readonly string[];
  /** Sends e-mail. Absent: e-mail channels report that e-mail is not set up. */
  mail?: SendMail | undefined;
}

export interface AlertResult {
  found: number;
  sent: number;
  /** Found but held back: same alert still cooling down. */
  suppressed: number;
}

/** Conditions that hold right now for one tenant. */
export async function findAlerts(db: Db, tenantId: string, now: Date): Promise<Alert[]> {
  return withTenant(db, tenantId, async (tx) => {
    const alerts: Alert[] = [];
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

    // Connectors that are failing: circuit not closed, or the last runs (up to three) in the past day all failed.
    const failing = await tx.execute<{ key: string; circuit_state: string; last_error: string | null }>(sql`
      select c.key, c.circuit_state,
             (select r.error from collection_runs r where r.connector_id = c.id and r.status = 'failed' order by r.started_at desc limit 1) as last_error
      from connectors c
      where c.enabled and (
        c.circuit_state <> 'closed'
        or (select count(*) from (select status from collection_runs r where r.connector_id = c.id and r.started_at >= ${new Date(now.getTime() - 24 * HOUR)} order by r.started_at desc limit 3) x) > 0
           and not exists (select 1 from (select status from collection_runs r where r.connector_id = c.id and r.started_at >= ${new Date(now.getTime() - 24 * HOUR)} order by r.started_at desc limit 3) x where x.status <> 'failed')
      )`);
    for (const f of failing.rows) {
      alerts.push({ key: `connector:${f.key}`, cooldownMs: 6 * HOUR, text: `⚠️ Source failing: ${connectorInfo(f.key)?.name ?? f.key} (${f.circuit_state === 'closed' ? 'recent runs failed' : `circuit ${f.circuit_state}`}).${f.last_error ? ` Last error: ${f.last_error.slice(0, 200)}` : ''}` });
    }

    // Budget.
    const [tenant] = await tx.select({ settings: tenants.settings }).from(tenants).where(eq(tenants.id, tenantId));
    const budget = tenant?.settings.budget?.monthlyCents ?? null;
    if (budget !== null && budget > 0) {
      const spent = await tx.execute<{ cents: string }>(sql`select coalesce(sum(cost_cents), 0) as cents from collection_runs where started_at >= ${monthStart}`);
      const cents = Number(spent.rows[0]?.cents ?? 0);
      const month = monthStart.toISOString().slice(0, 7);
      if (cents >= budget) alerts.push({ key: `budget:exhausted:${month}`, cooldownMs: Infinity, text: `🛑 Monthly budget used up: ${(cents / 100).toFixed(2)} of ${(budget / 100).toFixed(2)}. Paid collection is stopped for this month.` });
      else if (cents >= budget * 0.8) alerts.push({ key: `budget:warn:${month}`, cooldownMs: Infinity, text: `⚠️ 80% of the monthly budget used: ${(cents / 100).toFixed(2)} of ${(budget / 100).toFixed(2)}.` });
    }

    // New negative reviews in the last day. Each is announced once.
    const negative = await tx.execute<{ id: string; rating: string; text: string | null; place: string }>(sql`
      select r.id, r.rating, r.text, coalesce(p.names->>'en', p.slug) as place
      from reviews r join places p on p.id = r.place_id
      where r.rating <= 2 and r.created_at >= ${new Date(now.getTime() - 24 * HOUR)}
      order by r.created_at desc limit 20`);
    for (const r of negative.rows) alerts.push({ key: `review:${r.id}`, cooldownMs: Infinity, text: `⭐ New ${r.rating}-star review for ${r.place}${r.text ? `: "${r.text.slice(0, 200)}"` : ''}` });

    // A hashtag at least 5 times in the last 24h and at least 3 times its daily average of the 7 days before.
    const trends = await tx.execute<{ tag: string; today: number; usual: string }>(sql`
      select tag, (count(*) filter (where created_at >= ${new Date(now.getTime() - 24 * HOUR)}))::int as today,
             (count(*) filter (where created_at < ${new Date(now.getTime() - 24 * HOUR)}) / 7.0)::text as usual
      from (select c.created_at, lower(jsonb_array_elements_text(c.hashtags)) as tag from content_items c
            where c.status not in ('rejected', 'taken_down') and c.created_at >= ${new Date(now.getTime() - 8 * 24 * HOUR)}) t
      group by tag
      having count(*) filter (where created_at >= ${new Date(now.getTime() - 24 * HOUR)}) >= 5
         and count(*) filter (where created_at >= ${new Date(now.getTime() - 24 * HOUR)}) >= 3 * greatest(count(*) filter (where created_at < ${new Date(now.getTime() - 24 * HOUR)}) / 7.0, 1)
      order by today desc limit 5`);
    for (const t of trends.rows) alerts.push({ key: `trend:${t.tag}`, cooldownMs: 24 * HOUR, text: `📈 Sudden trend: #${t.tag} appeared ${t.today} times in 24 hours (usual: ${Number(t.usual).toFixed(1)} a day).` });

    // Takedowns: due within 24 hours, or overdue. The 72-hour deadline is a promise.
    const takedowns = await tx.execute<{ id: string; requester: string; overdue: boolean; hours: string }>(sql`
      select id, requester, due_at < ${now} as overdue, (extract(epoch from (due_at - ${now})) / 3600)::text as hours
      from takedown_requests
      where status in ('received', 'in_progress') and due_at < ${new Date(now.getTime() + 24 * HOUR)}`);
    for (const t of takedowns.rows) {
      alerts.push({
        key: `takedown:${t.id}:${t.overdue ? 'overdue' : 'soon'}`,
        cooldownMs: 12 * HOUR,
        text: t.overdue ? `🚨 Takedown request from ${t.requester} is OVERDUE (72-hour deadline passed).` : `⏰ Takedown request from ${t.requester} is due in ${Math.max(0, Math.round(Number(t.hours)))} hours.`,
      });
    }
    return alerts;
  });
}

export async function runAlertTick(deps: AlertDeps): Promise<AlertResult> {
  const total: AlertResult = { found: 0, sent: 0, suppressed: 0 };
  const send = deps.send ?? ((channel, text) => sendToChannel(channel, text, process.env, deps.mail));
  for (const tenantId of deps.onlyTenants ?? (await tenantIds(deps.db))) {
    const now = new Date(deps.now());
    const alerts = await findAlerts(deps.db, tenantId, now);
    total.found += alerts.length;
    if (alerts.length === 0) continue;

    const { channels, state } = await withTenant(deps.db, tenantId, async (tx) => ({
      channels: await tx.select().from(alertChannels).where(eq(alertChannels.enabled, true)),
      state: new Map((await tx.select().from(alertState)).map((s) => [s.key, s.lastSentAt])),
    }));
    if (channels.length === 0) continue;

    for (const alert of alerts) {
      const last = state.get(alert.key);
      if (last && now.getTime() - last.getTime() < alert.cooldownMs) {
        total.suppressed++;
        continue;
      }
      const results = await Promise.all(channels.map((c) => send({ kind: c.kind, config: c.config }, alert.text).catch((): NotifyResult => ({ ok: false, error: 'send failed' }))));
      if (!results.some((r) => r.ok)) continue;
      await withTenant(deps.db, tenantId, (tx) =>
        tx
          .insert(alertState)
          .values({ tenantId, key: alert.key, lastSentAt: now, lastMessage: alert.text.slice(0, 500) })
          .onConflictDoUpdate({ target: [alertState.tenantId, alertState.key], set: { lastSentAt: now, lastMessage: alert.text.slice(0, 500) } }),
      );
      total.sent++;
    }
  }
  return total;
}
