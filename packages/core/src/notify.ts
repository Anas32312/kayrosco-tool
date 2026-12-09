/**
 * Alert channels: Slack incoming webhooks and Telegram bots. Both are free services.
 * The Telegram bot token is a secret and comes from the environment, never the database.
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
  return post(url, { text });
}

export function sendTelegram(botToken: string, chatId: string, text: string): Promise<NotifyResult> {
  if (!/^\d+:[\w-]{20,}$/.test(botToken)) return Promise.resolve({ ok: false, error: 'TELEGRAM_BOT_TOKEN looks wrong' });
  return post(`https://api.telegram.org/bot${botToken}/sendMessage`, { chat_id: chatId, text, disable_web_page_preview: true });
}

export const ALERT_CHANNEL_KINDS = ['slack', 'telegram'] as const;
export type AlertChannelKind = (typeof ALERT_CHANNEL_KINDS)[number];

export interface AlertChannelConfig {
  kind: string;
  config: Record<string, string>;
}

/** Send one message to one channel. */
export function sendToChannel(channel: AlertChannelConfig, text: string, env: { TELEGRAM_BOT_TOKEN?: string | undefined } = process.env): Promise<NotifyResult> {
  if (channel.kind === 'slack') return sendSlack(channel.config.url ?? '', text);
  if (channel.kind === 'telegram') {
    if (!env.TELEGRAM_BOT_TOKEN) return Promise.resolve({ ok: false, error: 'TELEGRAM_BOT_TOKEN is not set' });
    return sendTelegram(env.TELEGRAM_BOT_TOKEN, channel.config.chatId ?? '', text);
  }
  return Promise.resolve({ ok: false, error: `Unknown channel kind ${channel.kind}` });
}
