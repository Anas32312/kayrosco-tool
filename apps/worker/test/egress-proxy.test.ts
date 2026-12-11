import { createServer, request, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startEgressProxy, type EgressProxy } from '../src/egress-proxy.js';

/** One request through the proxy, as a browser makes it. */
function viaProxy(proxyUrl: string, target: string): Promise<{ status: number; body: string }> {
  const proxy = new URL(proxyUrl);
  return new Promise((resolve, reject) => {
    const req = request({ host: proxy.hostname, port: proxy.port, path: target, headers: { host: URL.canParse(target) ? new URL(target).host : 'x' } }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => (body += c.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}
function tunnel(proxyUrl: string, hostPort: string): Promise<string> {
  const proxy = new URL(proxyUrl);
  return new Promise((resolve, reject) => {
    const socket = connect(Number(proxy.port), proxy.hostname, () => socket.write(`CONNECT ${hostPort} HTTP/1.1\r\nHost: ${hostPort}\r\n\r\n`));
    socket.once('data', (d) => {
      resolve(d.toString().split('\r\n')[0]!);
      socket.destroy();
    });
    socket.on('error', reject);
  });
}

describe('egress proxy for the headless browser', () => {
  let internal: Server;
  let port: number;
  let hits = 0;
  let strict: EgressProxy;

  beforeAll(async () => {
    internal = createServer((_req, res) => {
      hits++;
      res.end('internal');
    });
    await new Promise<void>((r) => internal.listen(0, '127.0.0.1', r));
    port = (internal.address() as AddressInfo).port;
    // As in production, except that the test server's port is allowed, so only the address rule decides.
    strict = await startEgressProxy({ allowPort: () => true });
  });
  afterAll(async () => {
    await strict.close();
    await new Promise<void>((r) => internal.close(() => r()));
  });

  it('forwards when the rule allows it (so the refusals below are the rule, not a broken proxy)', async () => {
    const lookupFree = await startEgressProxy({ allowPort: () => true, isBlocked: () => false, lookup: ((host: string, _o: unknown, cb: (e: null, a: string, f: number) => void) => cb(null, '127.0.0.1', 4)) as never });
    try {
      expect(await viaProxy(lookupFree.url, `http://127.0.0.1:${port}/x`)).toEqual({ status: 200, body: 'internal' });
      expect(await tunnel(lookupFree.url, `127.0.0.1:${port}`)).toMatch(/200/);
    } finally {
      await lookupFree.close();
    }
    expect(hits).toBe(1);
  });

  it('refuses plain requests and tunnels to loopback, private and container addresses', async () => {
    const before = hits;
    for (const target of [`http://127.0.0.1:${port}/`, `http://localhost:${port}/`, 'http://169.254.169.254/latest/meta-data/', 'http://api:4000/', 'http://10.0.0.5/']) {
      expect((await viaProxy(strict.url, target)).status, target).toBe(403);
    }
    for (const target of [`127.0.0.1:${port}`, `localhost:${port}`, '169.254.169.254:443', 'redis:6379', '[::1]:443']) {
      expect(await tunnel(strict.url, target), target).toMatch(/403/);
    }
    expect(hits).toBe(before);
    expect(strict.refused()).toBe(10);
  });

  it('by default only ports 80 and 443 are reachable', async () => {
    const real = await startEgressProxy({ isBlocked: () => false });
    try {
      expect((await viaProxy(real.url, `http://127.0.0.1:${port}/`)).status).toBe(403);
      expect(await tunnel(real.url, 'example.al:22')).toMatch(/403/);
    } finally {
      await real.close();
    }
  });

  it('refuses things that are not http', async () => {
    expect((await viaProxy(strict.url, 'ftp://example.al/x')).status).toBe(403);
    expect((await viaProxy(strict.url, '/relative')).status).toBe(400);
  });

  it('listens on loopback only', () => {
    expect(new URL(strict.url).hostname).toBe('127.0.0.1');
  });
});
