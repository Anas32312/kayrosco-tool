/**
 * A small forward proxy on loopback that the headless browser is made to use. A browser
 * follows redirects, loads sub-resources and resolves names on its own, where our code
 * cannot check each step; here every connection it opens passes the same rule as the plain
 * crawler: public addresses only, checked on the address actually connected to.
 */
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect as netConnect, type AddressInfo, type LookupFunction, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { guardedLookup, isPrivateHost } from '@hub/connectors';

export interface EgressProxy {
  /** e.g. "http://127.0.0.1:41873" */
  url: string;
  close(): Promise<void>;
  /** Connections refused since start. */
  refused(): number;
}

export interface EgressProxyOptions {
  /** Replaceable in tests. Default: private and local hosts are blocked. */
  isBlocked?: (host: string) => boolean;
  lookup?: LookupFunction;
  /** Only these ports. Default: 80 and 443. Tests add their own. */
  allowPort?: (port: number) => boolean;
}

export async function startEgressProxy(options: EgressProxyOptions = {}): Promise<EgressProxy> {
  const isBlocked = options.isBlocked ?? isPrivateHost;
  const lookup = options.lookup ?? (guardedLookup as unknown as LookupFunction);
  const allowPort = options.allowPort ?? ((port) => port === 80 || port === 443);
  let refused = 0;
  const sockets = new Set<Duplex>();
  const track = <T extends Duplex>(socket: T): T => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    return socket;
  };
  const allowed = (host: string, port: number) => Number.isInteger(port) && allowPort(port) && !isBlocked(host);

  // Plain http: the browser sends the full URL to the proxy.
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let target: URL;
    try {
      target = new URL(req.url ?? '');
    } catch {
      res.writeHead(400).end();
      return;
    }
    const port = Number(target.port || 80);
    const host = target.hostname.replace(/^\[|\]$/g, '');
    if (target.protocol !== 'http:' || !allowed(host, port)) {
      refused++;
      res.writeHead(403, { 'content-type': 'text/plain' }).end('refused by the egress proxy');
      return;
    }
    const headers = { ...req.headers };
    delete headers['proxy-connection'];
    delete headers['proxy-authorization'];
    const upstream = httpRequest({ host, port, path: `${target.pathname}${target.search}`, method: req.method, headers, lookup, timeout: 20_000 }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
    upstream.on('error', (err) => {
      if ((err as NodeJS.ErrnoException).code === 'EPRIVATEADDRESS') refused++;
      if (!res.headersSent) res.writeHead((err as NodeJS.ErrnoException).code === 'EPRIVATEADDRESS' ? 403 : 502);
      res.end();
    });
    req.pipe(upstream);
  });

  // https: the browser asks for a tunnel to host:port.
  server.on('connect', (req: IncomingMessage, client: Duplex, head: Buffer) => {
    track(client);
    client.on('error', () => undefined);
    const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(req.url ?? '');
    const host = match?.[1]?.replace(/^\[|\]$/g, '') ?? '';
    const port = Number(match?.[2]);
    if (!match || !allowed(host, port)) {
      refused++;
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const upstream: Socket = track(netConnect({ host, port, lookup, timeout: 20_000 }));
    upstream.on('connect', () => {
      upstream.setTimeout(0);
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
    upstream.on('error', (err) => {
      if ((err as NodeJS.ErrnoException).code === 'EPRIVATEADDRESS') refused++;
      if (client.writable) client.end((err as NodeJS.ErrnoException).code === 'EPRIVATEADDRESS' ? 'HTTP/1.1 403 Forbidden\r\n\r\n' : 'HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });
    client.on('close', () => upstream.destroy());
  });
  server.on('connection', (socket) => track(socket));

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    // Loopback only: nothing but this machine's browser can use it.
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    refused: () => refused,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
