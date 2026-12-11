import { describe, expect, it } from 'vitest';
import { alertSubject, sendToChannel, checkSlackUrl, checkWebhookUrl, escapeSlack, isLocalHostname, isPrivateAddress } from '../src/index.js';

describe('private addresses', () => {
  it('flags every non-public range, in IPv4 and IPv6', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:a00:1', '[::1]', '999.1.1.1']) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
  });
  it('lets public addresses through', () => {
    for (const ip of ['8.8.8.8', '93.184.216.34', '172.32.0.1', '172.15.0.1', '100.63.0.1', '2606:4700:4700::1111']) expect(isPrivateAddress(ip), ip).toBe(false);
  });
});

describe('webhook addresses', () => {
  it('accepts https to a public host', () => expect(checkWebhookUrl('https://example.al/hooks/content').ok).toBe(true));
  it('refuses http, credentials, private hosts and nonsense', () => {
    for (const bad of ['http://example.al/x', 'https://user:pw@example.al/x', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://10.0.0.5/x', 'https://localhost/x', 'https://db.internal/x', 'ftp://example.al', 'not a url', '']) {
      expect(checkWebhookUrl(bad).ok, bad).toBe(false);
    }
  });
  it('allows http and local hosts only when asked (development)', () => {
    expect(checkWebhookUrl('http://127.0.0.1:9999/x', { allowHttp: true }).ok).toBe(true);
    expect(checkWebhookUrl('http://localhost:9999/x', { allowHttp: true }).ok).toBe(true);
  });
  it('Slack: only incoming-webhook addresses', () => {
    expect(checkSlackUrl('https://hooks.slack.com/services/T000/B000/XXXX')).toBe(true);
    for (const bad of ['https://evil.example/services/T/B/X', 'http://hooks.slack.com/services/T/B/X', 'https://hooks.slack.com.evil.example/services/T/B/X', 'https://hooks.slack.com/other']) expect(checkSlackUrl(bad), bad).toBe(false);
  });
});

describe('local names', () => {
  it('flags names that can only mean this machine or this network', () => {
    for (const name of ['localhost', 'LOCALHOST', 'api', 'redis', 'db.internal', 'printer.local', 'a.localhost', 'nas.lan', 'localhost.']) expect(isLocalHostname(name), name).toBe(true);
  });
  it('leaves public names and literal addresses alone', () => {
    for (const name of ['example.al', 'www.visit-albania.example.com', '8.8.8.8', '[2001:db8::1]', '127.0.0.1']) expect(isLocalHostname(name), name).toBe(false);
  });
});

describe('Slack text', () => {
  it('escapes the characters Slack gives meaning to', () => {
    expect(escapeSlack('<!channel> see <https://evil.example|here> & more')).toBe('&lt;!channel&gt; see &lt;https://evil.example|here&gt; &amp; more');
    expect(escapeSlack('3 items waiting')).toBe('3 items waiting');
  });
});

describe('e-mail channel', () => {
  it('says so when e-mail is switched off', async () => {
    expect(await sendToChannel({ kind: 'email', config: { to: 'ops@example.al' } }, 'hello', {})).toEqual({ ok: false, error: expect.stringContaining('SMTP_HOST') });
  });
  it('hands the address, a subject and the text to the mailer', async () => {
    const calls: unknown[] = [];
    const result = await sendToChannel({ kind: 'email', config: { to: 'ops@example.al' } }, '⚠️ Source failing: YouTube (circuit open).\nmore', {}, async (...args) => (calls.push(args), { ok: true }));
    expect(result).toEqual({ ok: true });
    expect(calls).toEqual([['ops@example.al', 'Albania Content Hub: Source failing: YouTube (circuit open).', '⚠️ Source failing: YouTube (circuit open).\nmore']]);
  });
  it('keeps subjects short', () => {
    expect(alertSubject(`🚨 ${'x'.repeat(300)}`).length).toBeLessThanOrEqual(112);
  });
});
