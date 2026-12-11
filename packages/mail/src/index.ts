/**
 * E-mail alerts over SMTP, through the operator's own mail account. No mail service is
 * bought or signed up for: this speaks plain SMTP to whatever server the environment names.
 *
 * Switched off until SMTP_HOST and SMTP_FROM are set. The password is a secret and comes
 * from the environment only; it is never stored in the database or written to a log.
 *
 * Node only (opens sockets), which is why it is not part of @hub/core.
 */
import type { NotifyResult } from '@hub/core';
import { createTransport } from 'nodemailer';

export interface SmtpConfig {
  host: string;
  port: number;
  /** true: TLS from the first byte (port 465). false: STARTTLS, which is then required. */
  secure: boolean;
  user?: string;
  password?: string;
  from: string;
}

export type MailEnv = Partial<Record<'SMTP_HOST' | 'SMTP_PORT' | 'SMTP_SECURE' | 'SMTP_USER' | 'SMTP_PASSWORD' | 'SMTP_FROM', string | undefined>>;

/** One address, nothing else: no display name, no second recipient, no line break. */
export function checkEmailAddress(text: string): boolean {
  return text.length <= 254 && /^[^\s@<>,;:"()[\]\\]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(text);
}

/**
 * Reads the SMTP settings. Returns null when e-mail is switched off (no SMTP_HOST), and
 * throws, naming the variable but never its value, when the settings are half-filled.
 */
export function smtpConfigFromEnv(env: MailEnv = process.env): SmtpConfig | null {
  const host = env.SMTP_HOST?.trim();
  if (!host) return null;
  const from = env.SMTP_FROM?.trim();
  if (!from || !checkEmailAddress(from)) throw new Error('Invalid configuration: SMTP_FROM must be an e-mail address when SMTP_HOST is set');
  const port = env.SMTP_PORT?.trim() ? Number(env.SMTP_PORT) : 587;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid configuration: SMTP_PORT must be a port number');
  const user = env.SMTP_USER?.trim() || undefined;
  const password = env.SMTP_PASSWORD || undefined;
  if (Boolean(user) !== Boolean(password)) throw new Error('Invalid configuration: set both SMTP_USER and SMTP_PASSWORD, or neither');
  const secure = env.SMTP_SECURE?.trim() ? env.SMTP_SECURE.trim() === 'true' : port === 465;
  return { host, port, secure, from, ...(user && password ? { user, password } : {}) };
}

/** The one thing a transport has to do. nodemailer's transports fit; tests pass a fake. */
export interface MailTransport {
  sendMail(message: { from: string; to: string; subject: string; text: string }): Promise<unknown>;
}

export type Mailer = (to: string, subject: string, text: string) => Promise<NotifyResult>;

const TIMEOUT_MS = 10_000;

export function smtpTransport(config: SmtpConfig): MailTransport {
  return createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    // Never send the password or the message over a connection that is not encrypted.
    requireTLS: !config.secure,
    tls: { minVersion: 'TLSv1.2' },
    ...(config.user && config.password ? { auth: { user: config.user, pass: config.password } } : {}),
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
    socketTimeout: TIMEOUT_MS,
    // Attachments and files are never sent, so the features that read from disk or fetch a URL stay off.
    disableFileAccess: true,
    disableUrlAccess: true,
  });
}

/** A header value on one line: a line break in a subject could otherwise add headers. */
const oneLine = (text: string): string => text.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();

export function createMailer(config: SmtpConfig, transport: MailTransport = smtpTransport(config)): Mailer {
  return async (to, subject, text) => {
    if (!checkEmailAddress(to)) return { ok: false, error: 'Not a valid e-mail address' };
    try {
      await transport.sendMail({ from: config.from, to, subject: oneLine(subject).slice(0, 150), text });
      return { ok: true };
    } catch (err) {
      // SMTP errors name the server and the reason ("Invalid login"), never the password.
      return { ok: false, error: oneLine(err instanceof Error ? err.message : 'failed').slice(0, 200) };
    }
  };
}

/** The mailer the environment describes, or undefined when e-mail is switched off. */
export function mailerFromEnv(env: MailEnv = process.env): Mailer | undefined {
  const config = smtpConfigFromEnv(env);
  return config ? createMailer(config) : undefined;
}
