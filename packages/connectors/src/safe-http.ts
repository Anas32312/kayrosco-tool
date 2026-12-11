/**
 * Outgoing HTTP to addresses that come from outside (a website to crawl, a redirect it
 * sends, a tenant's webhook). The rule: only public addresses, and the check is made on
 * the address the connection is actually opened to. Checking the name first and fetching
 * afterwards is not enough: the name can answer differently the second time (DNS
 * rebinding), and a redirect can name an internal host.
 */
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { isIP } from 'node:net';
import { isPrivateAddress } from '@hub/core';
import { Agent, buildConnector, fetch as undiciFetch, type Dispatcher } from 'undici';
import type { HttpClient } from './http.js';

export class PrivateAddressError extends Error {
  readonly code = 'EPRIVATEADDRESS';
  constructor(host: string) {
    super(`${host} is not a public address`);
    this.name = 'PrivateAddressError';
  }
}

/**
 * Names that can only mean this machine or this network: no dot ("api", "redis", "s3" —
 * the other containers), localhost, and the suffixes reserved for private use.
 */
export function isLocalName(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (isIP(host.replace(/^\[|\]$/g, ''))) return false;
  return !host.includes('.') || host === 'localhost' || /\.(localhost|local|internal|lan|home|corp|intranet|test|invalid|example)$/.test(host);
}

/** True when a URL's host must not be called: a private or local literal address, or a local name. */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return isIP(host) ? isPrivateAddress(host) : isLocalName(host);
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address?: string | LookupAddress[], family?: number) => void;

/** dns.lookup that fails when ANY address of the name is private: the one we would connect to is always among those checked. */
export function guardedLookup(hostname: string, options: { all?: boolean; family?: number; hints?: number } | undefined, callback: LookupCallback): void {
  if (isLocalName(hostname)) return callback(new PrivateAddressError(hostname));
  dnsLookup(hostname, { ...(options?.family !== undefined && { family: options.family }), ...(options?.hints !== undefined && { hints: options.hints }), all: true }, (err, addresses) => {
    if (err) return callback(err);
    if (addresses.length === 0 || addresses.some((a) => isPrivateAddress(a.address))) return callback(new PrivateAddressError(hostname));
    if (options?.all) return callback(null, addresses);
    callback(null, addresses[0]!.address, addresses[0]!.family);
  });
}

const connector = buildConnector({ lookup: guardedLookup as never, timeout: 10_000 });

/**
 * Every connection made through this dispatcher is checked: names when they are resolved,
 * literal addresses (which are never resolved) here. That covers each redirect hop too.
 */
export const publicOnlyDispatcher: Dispatcher = new Agent({
  connect: (options, callback) => {
    const host = options.hostname.replace(/^\[|\]$/g, '');
    if (isPrivateHost(host)) return callback(new PrivateAddressError(host), null);
    connector(options, callback);
  },
  headersTimeout: 20_000,
  bodyTimeout: 20_000,
});

/** The error at the bottom of a failed fetch, if it was our refusal. */
export function privateAddressRefusal(err: unknown): PrivateAddressError | undefined {
  for (let e: unknown = err, depth = 0; e && typeof e === 'object' && depth < 6; e = (e as { cause?: unknown }).cause, depth++) {
    if (e instanceof PrivateAddressError || (e as { code?: unknown }).code === 'EPRIVATEADDRESS') return e as PrivateAddressError;
  }
  return undefined;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;

/** fetch through the public-only dispatcher, with a total time limit. Redirects are followed (each hop is checked) unless `redirect: 'manual'`. */
export async function publicFetch(url: string, init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal; redirect?: 'follow' | 'manual'; timeoutMs?: number } = {}) {
  const timeout = AbortSignal.timeout(init.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  let current = url;
  for (let hop = 0; ; hop++) {
    const res = await undiciFetch(current, {
      method: init.method ?? 'GET',
      ...(init.headers && { headers: init.headers }),
      ...(init.body !== undefined && { body: init.body }),
      signal,
      redirect: 'manual',
      dispatcher: publicOnlyDispatcher,
    });
    const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (init.redirect === 'manual' || !location) return res;
    await res.body?.cancel().catch(() => undefined);
    if (hop >= MAX_REDIRECTS) throw new Error('too many redirects');
    const next = new URL(location, current);
    if (next.protocol !== 'http:' && next.protocol !== 'https:') throw new PrivateAddressError(next.protocol);
    current = next.toString();
  }
}

/** Reads at most `maxBytes` of a body, then stops the download. A compressed body is counted after it is unpacked. */
export async function readLimited(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  if (!body) return { text: '', truncated: false };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - size));
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated };
}

/** The HttpClient for crawling: public addresses only, time-limited, body cut at `maxBytes` (default 4 MB). */
export const publicHttp: HttpClient = async (url, init) => {
  const res = await publicFetch(url, init);
  let read: Promise<{ text: string; truncated: boolean }> | undefined;
  return {
    status: res.status,
    text: async () => (await (read ??= readLimited(res.body as ReadableStream<Uint8Array> | null, init?.maxBytes ?? 4_000_000))).text,
    header: (name) => res.headers.get(name),
  };
};
