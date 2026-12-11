/**
 * Alert channels: Slack incoming webhooks, Telegram bots and e-mail. All free.
 * The Telegram bot token and the mail password are secrets and come from the environment,
 * never the database. E-mail itself is sent by @hub/mail (it needs sockets, and this
 * package must also load in a browser); the caller hands the mailer in.
 */
export interface NotifyResult {
  ok: boolean;
  status?: number;
  error?: string;
}

const TIMEOUT_MS = 10_000;

export function checkSlackUrl(text: string): boolean {
  try {
    const url = new URL(text);
    return url.protocol === 'https:' && url.hostname === 'hooks.slack.com' && url.pathname.startsWith('/services/');
  } catch {
    return false;
  }
}

async function post(url: string, body: unknown): Promise<NotifyResult> {
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' });
    return res.ok ? { ok: true, status: res.status } : { ok: false, status: res.status, error: `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'failed' };
  }
}

export function sendSlack(url: string, text: string): Promise<NotifyResult> {
  if (!checkSlackUrl(url)) return Promise.resolve({ ok: false, error: 'Not a Slack incoming webhook address' });
  return post(url, { text: escapeSlack(text) });
}

/**
 * Alert texts quote collected content (a review, a hashtag, a requester's name). In Slack,
 * "<!channel>" pings everyone and "<https://evil|Click here>" is a disguised link, so the
 * three characters Slack gives meaning to are escaped, as its documentation asks.
 */
export const escapeSlack = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function sendTelegram(botToken: string, chatId: string, text: string): Promise<NotifyResult> {
  if (!/^\d+:[\w-]{20,}$/.test(botToken)) return Promise.resolve({ ok: false, error: 'TELEGRAM_BOT_TOKEN looks wrong' });
  return post(`https://api.telegram.org/bot${botToken}/sendMessage`, { chat_id: chatId, text, disable_web_page_preview: true });
}

export const ALERT_CHANNEL_KINDS = ['slack', 'telegram', 'email'] as const;
export type AlertChannelKind = (typeof ALERT_CHANNEL_KINDS)[number];

export interface AlertChannelConfig {
  kind: string;
  config: Record<string, string>;
}

/** Sends one e-mail. Absent when e-mail is switched off (no SMTP settings). */
export type SendMail = (to: string, subject: string, text: string) => Promise<NotifyResult>;

/** The subject of an alert e-mail: the product's name and the alert's first line, without its emoji. */
export function alertSubject(text: string): string {
  const first = (text.split('\n')[0] ?? '').replace(/^[^\p{L}\p{N}]+/u, '').trim();
  return `Albania Content Hub: ${first.length > 90 ? `${first.slice(0, 89)}…` : first}`;
}

/** Send one message to one channel. */
export function sendToChannel(channel: AlertChannelConfig, text: string, env: { TELEGRAM_BOT_TOKEN?: string | undefined } = process.env, mail?: SendMail): Promise<NotifyResult> {
  if (channel.kind === 'email') {
    if (!mail) return Promise.resolve({ ok: false, error: 'E-mail is not set up on the server (SMTP_HOST is not set)' });
    return mail(channel.config.to ?? '', alertSubject(text), text);
  }
  if (channel.kind === 'slack') return sendSlack(channel.config.url ?? '', text);
  if (channel.kind === 'telegram') {
    if (!env.TELEGRAM_BOT_TOKEN) return Promise.resolve({ ok: false, error: 'TELEGRAM_BOT_TOKEN is not set' });
    return sendTelegram(env.TELEGRAM_BOT_TOKEN, channel.config.chatId ?? '', text);
  }
  return Promise.resolve({ ok: false, error: `Unknown channel kind ${channel.kind}` });
}
