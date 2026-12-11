/** Small checks shared by the panel's pages and its server routes. No imports: usable anywhere. */

/**
 * Where to go after signing in. Only a path of this site is accepted: "//evil.example",
 * "/\evil.example" and "/<tab>/evil.example" all look like paths and are read by browsers
 * as other sites, so the value is parsed the way a browser would and its origin compared.
 */
export function safeNext(next: string | null | undefined, origin: string): string {
  if (!next || !next.startsWith('/')) return '/';
  try {
    const url = new URL(next, origin);
    if (url.origin !== new URL(origin).origin) return '/';
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return '/';
  }
}

/**
 * The visitor's address, from X-Forwarded-For. A visitor can write anything into that
 * header; each reverse proxy in front of the panel appends the address it saw. So with
 * `hops` proxies, the entry `hops` from the end is the last one a proxy of ours wrote, and
 * the only one to believe. With no proxy (hops 0) nothing in the header can be believed.
 */
export function clientAddress(forwardedFor: string | null | undefined, hops: number): string | undefined {
  if (!forwardedFor || !Number.isInteger(hops) || hops < 1) return undefined;
  const parts = forwardedFor.split(',').map((p) => p.trim()).filter(Boolean);
  const address = parts[parts.length - hops];
  return address && /^[0-9a-fA-F:.]{3,45}$/.test(address) ? address : undefined;
}

/** True when a request's Origin header names the site it was sent to. */
export function sameOrigin(origin: string | null | undefined, host: string | null | undefined): boolean {
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}
