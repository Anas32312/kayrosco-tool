import { createTransport } from 'nodemailer';
import { describe, expect, it } from 'vitest';
import { checkEmailAddress, createMailer, mailerFromEnv, smtpConfigFromEnv, type MailTransport } from '../src/index.js';

const settings = { SMTP_HOST: 'mail.example.al', SMTP_FROM: 'hub@example.al', SMTP_USER: 'hub@example.al', SMTP_PASSWORD: 'correct horse battery' };

describe('SMTP settings', () => {
  it('e-mail is off until a server is named', () => {
    expect(smtpConfigFromEnv({})).toBeNull();
    expect(smtpConfigFromEnv({ SMTP_HOST: '', SMTP_FROM: 'hub@example.al' })).toBeNull();
    expect(mailerFromEnv({})).toBeUndefined();
  });

  it('defaults to port 587 with STARTTLS, and to TLS from the start on 465', () => {
    expect(smtpConfigFromEnv(settings)).toEqual({ host: 'mail.example.al', port: 587, secure: false, from: 'hub@example.al', user: 'hub@example.al', password: 'correct horse battery' });
    expect(smtpConfigFromEnv({ ...settings, SMTP_PORT: '465' })).toMatchObject({ port: 465, secure: true });
    expect(smtpConfigFromEnv({ ...settings, SMTP_PORT: '2525', SMTP_SECURE: 'true' })).toMatchObject({ port: 2525, secure: true });
  });

  it('refuses half-filled settings without echoing the password', () => {
    expect(() => smtpConfigFromEnv({ SMTP_HOST: 'mail.example.al' })).toThrow(/SMTP_FROM/);
    expect(() => smtpConfigFromEnv({ ...settings, SMTP_PORT: 'abc' })).toThrow(/SMTP_PORT/);
    const half = () => smtpConfigFromEnv({ ...settings, SMTP_USER: '' });
    expect(half).toThrow(/SMTP_USER and SMTP_PASSWORD/);
    expect(half).not.toThrow(/correct horse/);
  });
});

describe('addresses', () => {
  it('accepts one plain address only', () => {
    for (const ok of ['a@example.al', 'first.last+tag@mail.example.co.uk']) expect(checkEmailAddress(ok), ok).toBe(true);
    for (const bad of ['', 'a', 'a@b', 'a@example.al, b@example.al', 'Name <a@example.al>', 'a@example.al\nBcc: x@evil.example', 'a b@example.al', `${'a'.repeat(250)}@example.al`]) expect(checkEmailAddress(bad), bad).toBe(false);
  });
});

describe('mailer', () => {
  const config = smtpConfigFromEnv(settings)!;

  it('sends one plain-text message from the configured address', async () => {
    const sent: unknown[] = [];
    const transport: MailTransport = { sendMail: async (m) => void sent.push(m) };
    const result = await createMailer(config, transport)('ops@example.al', 'Alert', 'Source failing');
    expect(result).toEqual({ ok: true });
    expect(sent).toEqual([{ from: 'hub@example.al', to: 'ops@example.al', subject: 'Alert', text: 'Source failing' }]);
  });

  it('a line break in the subject cannot add a header', async () => {
    // The real library builds the message; nothing leaves the machine (jsonTransport).
    const json = createTransport({ jsonTransport: true });
    let built = '';
    const transport: MailTransport = { sendMail: async (m) => void (built = ((await json.sendMail(m)) as { message: string }).message) };
    await createMailer(config, transport)('ops@example.al', 'Alert\r\nBcc: thief@evil.example', 'body');
    const message = JSON.parse(built) as { subject: string; bcc?: unknown; to: { address: string }[] };
    expect(message.subject).toBe('Alert Bcc: thief@evil.example');
    expect(message.bcc).toBeUndefined();
    expect(message.to.map((t) => t.address)).toEqual(['ops@example.al']);
  });

  it('refuses a bad recipient without contacting the server', async () => {
    let calls = 0;
    const transport: MailTransport = { sendMail: async () => void calls++ };
    expect(await createMailer(config, transport)('a@example.al, b@example.al', 's', 't')).toEqual({ ok: false, error: 'Not a valid e-mail address' });
    expect(calls).toBe(0);
  });

  it('reports a failure in one line and never throws', async () => {
    const transport: MailTransport = { sendMail: async () => Promise.reject(new Error('Invalid login:\r\n535 Authentication failed')) };
    expect(await createMailer(config, transport)('ops@example.al', 's', 't')).toEqual({ ok: false, error: 'Invalid login: 535 Authentication failed' });
  });

  it('an unreachable server is a failed result, not a crash (nothing listens on this port)', async () => {
    const mailer = createMailer({ host: '127.0.0.1', port: 9, secure: false, from: 'hub@example.al' });
    const result = await mailer('ops@example.al', 's', 't');
    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
  }, 20_000);
});
