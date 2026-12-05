import { NextResponse, type NextRequest } from 'next/server';
import { SESSION_COOKIE, SESSION_MAX_AGE_SECONDS, apiUrl, cookieSecure } from '@/lib/server';

/** Log in: the API's token goes into an httpOnly cookie, so page scripts can never read it. */
export async function POST(request: NextRequest): Promise<NextResponse> {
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
  const data = (await upstream.json().catch(() => ({}))) as { accessToken?: string; user?: unknown; message?: string };
  if (!upstream.ok || !data.accessToken) {
    return NextResponse.json({ message: typeof data.message === 'string' ? data.message : 'Sign-in failed' }, { status: upstream.ok ? 502 : upstream.status });
  }
  const response = NextResponse.json({ user: data.user });
  response.cookies.set(SESSION_COOKIE, data.accessToken, { httpOnly: true, sameSite: 'strict', secure: cookieSecure(), path: '/', maxAge: SESSION_MAX_AGE_SECONDS });
  return response;
}

/** Log out. */
export async function DELETE(): Promise<NextResponse> {
  const response = NextResponse.json({ ok: true });
  response.cookies.set(SESSION_COOKIE, '', { httpOnly: true, sameSite: 'strict', secure: cookieSecure(), path: '/', maxAge: 0 });
  return response;
}

/** The API throttles logins and writes the audit log by client address. */
function forwardedFor(request: NextRequest): Record<string, string> {
  const ip = request.headers.get('x-forwarded-for');
  return ip ? { 'X-Forwarded-For': ip } : {};
}
