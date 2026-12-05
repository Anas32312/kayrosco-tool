import { NextResponse, type NextRequest } from 'next/server';
import { SESSION_COOKIE, apiUrl, cookieSecure } from '@/lib/server';

/**
 * The panel's only door to the API: /api/hub/<path> becomes <API>/admin/<path>, with the
 * session token added on the server. The API still checks the role on every call.
 */
async function forward(request: NextRequest, context: { params: Promise<{ path: string[] }> }): Promise<NextResponse> {
  const token = request.cookies.get(SESSION_COOKIE)?.value;
  if (!token) return NextResponse.json({ message: 'Not signed in' }, { status: 401 });

  // A change must come from this site's own pages (the cookie is SameSite=Strict as well).
  if (request.method !== 'GET') {
    const origin = request.headers.get('origin');
    const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host');
    let originHost: string | undefined;
    try {
      originHost = origin ? new URL(origin).host : undefined;
    } catch {
      originHost = undefined;
    }
    if (!originHost || originHost !== host) return NextResponse.json({ message: 'Cross-site request refused' }, { status: 403 });
  }

  const { path } = await context.params;
  if (path.some((segment) => segment === '..' || segment === '.' || segment.includes('/'))) return NextResponse.json({ message: 'Bad path' }, { status: 400 });
  const url = `${apiUrl()}/admin/${path.map(encodeURIComponent).join('/')}${request.nextUrl.search}`;
  const hasBody = request.method !== 'GET' && request.method !== 'DELETE';
  const ip = request.headers.get('x-forwarded-for');

  let upstream: Response;
  try {
    upstream = await fetch(url, {
      method: request.method,
      headers: { Authorization: `Bearer ${token}`, ...(hasBody && { 'Content-Type': 'application/json' }), ...(ip && { 'X-Forwarded-For': ip }) },
      ...(hasBody && { body: (await request.text()) || '{}' }),
      cache: 'no-store',
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    return NextResponse.json({ message: 'The API is not reachable. Is it running?' }, { status: 502 });
  }

  if (upstream.status === 204) return new NextResponse(null, { status: 204 });
  const response = new NextResponse(await upstream.text(), { status: upstream.status, headers: { 'Content-Type': upstream.headers.get('content-type') ?? 'application/json', 'Cache-Control': 'no-store' } });
  // An expired or revoked token: drop the cookie so the next page load goes to the login page.
  if (upstream.status === 401) response.cookies.set(SESSION_COOKIE, '', { httpOnly: true, sameSite: 'strict', secure: cookieSecure(), path: '/', maxAge: 0 });
  return response;
}

export { forward as GET, forward as POST, forward as PATCH, forward as DELETE };
