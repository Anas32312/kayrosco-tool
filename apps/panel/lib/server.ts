/** Server-side only: where the API is, and the session cookie. The browser never sees the token. */
import { cookies } from 'next/headers';
import { clientAddress, sameOrigin } from './safe';

export const SESSION_COOKIE = 'hub_session';
/** Matches the API's default token lifetime (JWT_TTL=8h). An expired token is a 401 and a new login. */
export const SESSION_MAX_AGE_SECONDS = 8 * 60 * 60;

export function apiUrl(): string {
  return (process.env.API_URL ?? `http://127.0.0.1:${process.env.API_PORT ?? '4000'}`).replace(/\/+$/, '');
}

/** Secure cookies in production, unless the panel is served over plain HTTP on purpose (local Docker). */
export function cookieSecure(): boolean {
  if (process.env.PANEL_COOKIE_SECURE) return process.env.PANEL_COOKIE_SECURE === 'true';
  return process.env.NODE_ENV === 'production';
}

/**
 * The header that tells the API who the visitor is, for its login throttle and audit log.
 * PANEL_PROXY_HOPS is the number of reverse proxies in front of the panel (0 when the
 * browser talks to it directly, 1 behind nginx or Caddy). Whatever the visitor sent in
 * X-Forwarded-For themselves is never passed on.
 */
export function forwardedFor(request: Request): Record<string, string> {
  const address = clientAddress(request.headers.get('x-forwarded-for'), Number(process.env.PANEL_PROXY_HOPS ?? '0'));
  return address ? { 'X-Forwarded-For': address } : {};
}

/** A change must come from one of this site's own pages. */
export function fromThisSite(request: Request): boolean {
  return sameOrigin(request.headers.get('origin'), request.headers.get('x-forwarded-host') ?? request.headers.get('host'));
}

export interface SessionUser {
  id: string;
  tenantId: string;
  email: string;
  displayName: string;
  role: 'owner' | 'admin' | 'moderator' | 'analyst' | 'viewer';
  /** The owner requires two-factor for this role and this user has not set it up yet. */
  twoFactorSetupRequired?: boolean;
}

/** The signed-in user, asked from the API on every page load; null when there is no valid session. */
export async function currentUser(): Promise<SessionUser | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) return null;
  try {
    const res = await fetch(`${apiUrl()}/admin/auth/me`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: AbortSignal.timeout(10_000) });
    return res.ok ? ((await res.json()) as SessionUser) : null;
  } catch {
    return null;
  }
}
