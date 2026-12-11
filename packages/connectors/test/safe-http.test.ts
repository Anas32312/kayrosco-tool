import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RateLimiters } from '../src/router/rate-limiter.js';
import { fakeClock } from '../src/testing/index.js';
import { PoliteFetcher } from '../src/web/polite-fetcher.js';
import { guardedLookup, isLocalName, isPrivateHost, privateAddressRefusal, publicFetch, publicHttp, readLimited } from '../src/safe-http.js';

const UA = 'TestBot/1.0 (+https://example.al/bot; bot@example.al)';

describe('which hosts may be called', () => {
  it('refuses names that can only be local, the other containers included', () => {
    for (const name of ['localhost', 'localhost.', 'api', 's3', 'redis', 'postgres', 'db.internal', 'printer.local', 'x.localhost', 'nas.lan']) expect(isLocalName(name), name).toBe(true);
    for (const name of ['example.al', 'www.youtube.com', 'sub.example.co.uk.']) expect(isLocalName(name), name).toBe(false);
  });

  it('refuses private, loopback, link-local and carrier-NAT literals in every spelling the URL parser produces', () => {
    const urls = ['http://127.0.0.1/', 'http://2130706433/', 'http://0x7f.1/', 'http://017700000001/', 'http://10.1.2.3/', 'http://169.254.169.254/latest/meta-data', 'http://100.64.0.1/', 'http://192.168.1.1/', 'http://[::1]/', 'http://[::ffff:10.0.0.1]/', 'http://[fd00::1]/', 'http://[fe80::1]/', 'http://0.0.0.0/', 'http://localhost./'];
    for (const url of urls) expect(isPrivateHost(new URL(url).hostname), url).toBe(true);
    for (const url of ['http://93.184.216.34/', 'https://example.al/', 'http://[2606:2800:220:1:248:1893:25c8:1946]/']) expect(isPrivateHost(new URL(url).hostname), url).toBe(false);
    for (const url of ['http://api:4000/', 'http://localhost./x', 'http://169.254.169.254/']) expect(() => PoliteFetcher.publicUrl(url), url).toThrow(/private and local/);
  });

  it('the resolver refuses a name when any of its addresses is private', async () => {
    const lookup = (name: string) => new Promise<unknown>((resolve) => guardedLookup(name, { all: true }, (err, addresses) => resolve(err ?? addresses)));
    // "localhost" resolves to loopback on every machine; a dotless name is refused before any lookup.
    expect(privateAddressRefusal(await lookup('localhost'))).toBeDefined();
    expect(privateAddressRefusal(await lookup('redis'))).toBeDefined();
  });
});

describe('connections are checked where they are opened', () => {
  let internal: Server;
  let port: number;
  let hits = 0;

  beforeAll(async () => {
    // Stands for an internal service: it must never receive a request.
    internal = createServer((_req, res) => {
      hits++;
      res.end('secret');
    });
    await new Promise<void>((r) => internal.listen(0, '127.0.0.1', r));
    port = (internal.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => internal.close(() => r())));

  it('a literal loopback address is refused and nothing is sent', async () => {
    const err = await publicFetch(`http://127.0.0.1:${port}/`).catch((e: unknown) => e);
    expect(privateAddressRefusal(err)).toBeDefined();
    const err6 = await publicFetch(`http://[::ffff:127.0.0.1]:${port}/`).catch((e: unknown) => e);
    expect(privateAddressRefusal(err6)).toBeDefined();
    expect(hits).toBe(0);
  });

  it('a name that resolves to loopback is refused at connect time', async () => {
    // *.localtest.me style names need the network; "localhost" with a dot-suffix trick is covered by the name rule,
    // so use the resolver path directly through a name the OS resolves locally.
    const err = await publicFetch(`http://localhost:${port}/`).catch((e: unknown) => e);
    expect(privateAddressRefusal(err)).toBeDefined();
    expect(hits).toBe(0);
  });

  it('the crawler reports a refusal as a bad request, for pages and for robots.txt alike', async () => {
    const fetcher = new PoliteFetcher({ userAgent: UA });
    await expect(fetcher.get(`http://127.0.0.1:${port}/page`)).rejects.toMatchObject({ kind: 'bad_request' });
    // A fake transport that pretends a public site redirects to the internal service: the hop is checked.
    // The per-domain waits run on a fake clock.
    const clock = fakeClock();
    const limiters = new RateLimiters({ maxPerMinute: 6, minPerMinute: 0.5, recoveryFactor: 1.05 }, clock.now, clock.sleep);
    const redirecting = new PoliteFetcher({
      userAgent: UA,
      limiters,
      now: clock.now,
      http: async (url) =>
        url.endsWith('/robots.txt')
          ? { status: 404, text: async () => '', header: () => null }
          : { status: 302, text: async () => '', header: (n) => (n === 'location' ? `http://127.0.0.1:${port}/admin` : null) },
    });
    await expect(redirecting.get('https://public.example.al/a')).rejects.toMatchObject({ kind: 'bad_request' });
    const toContainer = new PoliteFetcher({
      userAgent: UA,
      limiters,
      now: clock.now,
      http: async (url) => (url.endsWith('/robots.txt') ? { status: 404, text: async () => '', header: () => null } : { status: 302, text: async () => '', header: (n) => (n === 'location' ? 'http://s3:7070/' : null) }),
    });
    await expect(toContainer.get('https://public.example.al/a')).rejects.toMatchObject({ kind: 'bad_request' });
    expect(hits).toBe(0);
  });

  it('publicHttp surfaces the refusal so callers can tell it from an outage', async () => {
    const err = await publicHttp(`http://127.0.0.1:${port}/`).catch((e: unknown) => e);
    expect(privateAddressRefusal(err)?.code).toBe('EPRIVATEADDRESS');
  });
});

describe('bodies are cut while they download', () => {
  const stream = (chunks: string[], onCancel?: () => void) =>
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = chunks.shift();
        if (next === undefined) controller.close();
        else controller.enqueue(new TextEncoder().encode(next));
      },
      cancel: () => onCancel?.(),
    });

  it('stops reading at the limit and cancels the rest', async () => {
    let cancelled = false;
    const endless = Array.from({ length: 1000 }, () => 'x'.repeat(1000));
    const read = await readLimited(stream(endless, () => (cancelled = true)), 2500);
    expect(read).toEqual({ text: 'x'.repeat(2500), truncated: true });
    expect(cancelled).toBe(true);
    expect(endless.length).toBeGreaterThan(990);
  });

  it('returns short bodies whole', async () => {
    expect(await readLimited(stream(['ab', 'c']), 10)).toEqual({ text: 'abc', truncated: false });
    expect(await readLimited(null, 10)).toEqual({ text: '', truncated: false });
  });
});
