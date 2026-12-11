import { ConnectorError } from './errors.js';

/** The subset of fetch connectors use. Tests pass a fake that serves recorded responses. */
export type HttpClient = (url: string, init?: HttpRequest) => Promise<HttpResponse>;

export interface HttpRequest {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  /** 'manual' returns 3xx responses instead of following them. */
  redirect?: 'follow' | 'manual';
  /** Stop reading the body after this many bytes (clients that support it). */
  maxBytes?: number;
}

export interface HttpResponse {
  status: number;
  text(): Promise<string>;
  /** Response header by name (case-insensitive), when the client exposes headers. */
  header?(name: string): string | null;
}

export const defaultHttp: HttpClient = async (url, init) => {
  // For the providers' own fixed API addresses. Addresses that come from outside go through publicHttp (safe-http.ts).
  const { maxBytes: _maxBytes, ...rest } = init ?? {};
  const res = await fetch(url, rest);
  return { status: res.status, text: () => res.text(), header: (name) => res.headers.get(name) };
};

export interface JsonResult {
  status: number;
  /** Parsed body, or undefined when the body is empty or not JSON. */
  body: unknown;
}

/**
 * One JSON call. Network failures become transient ConnectorErrors whose message never
 * contains the URL, because some providers carry the API key in the query string.
 */
export async function requestJson(http: HttpClient, url: string, init: HttpRequest | undefined, label: string): Promise<JsonResult> {
  let res: HttpResponse;
  try {
    res = await http(url, init);
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw new ConnectorError('aborted', `${label}: aborted`);
    throw new ConnectorError('transient', `${label}: network error`);
  }
  const text = await res.text().catch(() => '');
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  return { status: res.status, body };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
