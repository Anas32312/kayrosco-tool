/** Browser-side calls. They go to this app's own /api/hub proxy, which adds the token. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly issues?: { path: string; message: string }[],
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`/api/hub/${path.replace(/^\/+/, '')}`, {
    method: init.method ?? 'GET',
    ...(init.body !== undefined && { body: JSON.stringify(init.body), headers: { 'Content-Type': 'application/json' } }),
    cache: 'no-store',
  });
  if (res.status === 401) {
    // The session ended: back to the login page, then return here.
    window.location.assign(`/login?next=${encodeURIComponent(window.location.pathname)}`);
    throw new ApiError(401, 'Signed out');
  }
  if (res.status === 204) return undefined as T;
  const data: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const body = (data ?? {}) as { message?: unknown; issues?: { path: string; message: string }[] };
    const message = typeof body.message === 'string' ? body.message : `Request failed (${res.status})`;
    throw new ApiError(res.status, body.issues?.length ? `${message}: ${body.issues.map((i) => `${i.path} ${i.message}`.trim()).join('; ')}` : message, body.issues);
  }
  return data as T;
}

export const errorText = (err: unknown): string => (err instanceof Error ? err.message : 'Something went wrong');
