import { NextResponse, type NextRequest } from 'next/server';
import { SESSION_COOKIE, SESSION_MAX_AGE_SECONDS, apiUrl, cookieSecure, forwardedFor, fromThisSite } from '@/lib/server';

/** Log in: the API's token goes into an httpOnly cookie, so page scripts can never read it. */
export async function POST(request: NextRequest): Promise<NextResponse> {
  // Another site must not be able to sign a visitor in to an account of its choosing: the
  // request has to come from this site's own login page, as JSON (a plain form cannot send that).
  if (!fromThisSite(request)) return NextResponse.json({ message: 'Cross-site request refused' }, { status: 403 });
  if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) return NextResponse.json({ message: 'Send JSON' }, { status: 415 });
  const body: unknown = await request.json().catch(() => null);
  let upstream: Response;
  try {
    upstream = await fetch(`${apiUrl()}/admin/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...forwardedFor(request) },
      body: JSON.stringify(body ?? {}),
      cache: 'no-store',
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return NextResponse.json({ message: 'The API is not reachable. Is it running?' }, { status: 502 });
  }
  const data = (await upstream.json().catch(() => ({}))) as { accessToken?: string; user?: unknown; message?: string; twoFactorRequired?: boolean };
  if (!upstream.ok || !data.accessToken) {
    // twoFactorRequired: the password was right and the account wants a code as well.
    return NextResponse.json({ message: typeof data.message === 'string' ? data.message : 'Sign-in failed', ...(data.twoFactorRequired === true && { twoFactorRequired: true }) }, { status: upstream.ok ? 502 : upstream.status });
  }
  const response = NextResponse.json({ user: data.user });
  response.cookies.set(SESSION_COOKIE, data.accessToken, { httpOnly: true, sameSite: 'strict', secure: cookieSecure(), path: '/', maxAge: SESSION_MAX_AGE_SECONDS });
  return response;
}

/** Log out. */
export async function DELETE(request: NextRequest): Promise<NextResponse> {
  if (!fromThisSite(request)) return NextResponse.json({ message: 'Cross-site request refused' }, { status: 403 });
  const response = NextResponse.json({ ok: true });
  response.cookies.set(SESSION_COOKIE, '', { httpOnly: true, sameSite: 'strict', secure: cookieSecure(), path: '/', maxAge: 0 });
  return response;
}
