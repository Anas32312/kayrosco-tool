/**
 * Rules for outgoing calls to addresses an operator typed in (webhooks, alert channels).
 * Pure functions, no network: the worker resolves the name and then asks `isPrivateAddress`.
 */

/** True for loopback, private, link-local, carrier-grade NAT, multicast and other non-public addresses. */
export function isPrivateAddress(address: string): boolean {
  const a = address.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a);
  if (v4) {
    const [p, q] = [Number(v4[1]), Number(v4[2])];
    if ([1, 2, 3, 4].some((i) => Number(v4[i]) > 255)) return true;
    return (
      p === 0 ||
      p === 10 ||
      p === 127 ||
      (p === 100 && q >= 64 && q <= 127) ||
      (p === 169 && q === 254) ||
      (p === 172 && q >= 16 && q <= 31) ||
      (p === 192 && q === 168) ||
      (p === 192 && q === 0) ||
      (p === 198 && (q === 18 || q === 19)) ||
      p >= 224
    );
  }
  if (a.includes(':')) {
    // An IPv4 address inside IPv6 ("::ffff:10.0.0.1") is judged as the IPv4 address.
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
    if (mapped) return isPrivateAddress(mapped[1]!);
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(a);
    if (hex) {
      const [hi, lo] = [parseInt(hex[1]!, 16), parseInt(hex[2]!, 16)];
      return isPrivateAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    return a === '::' || a === '::1' || a.startsWith('fc') || a.startsWith('fd') || /^fe[89ab]/.test(a) || a.startsWith('ff') || a.startsWith('64:ff9b') || a.startsWith('2001:db8');
  }
  return false;
}

/**
 * Names that can only mean this machine or this network: no dot ("api", "redis" — other
 * containers), localhost, and the suffixes reserved for private use. Literal addresses
 * are not names: ask isPrivateAddress about those.
 */
export function isLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (host.includes(':') || /^\d+(\.\d+){3}$/.test(host)) return false;
  return !host.includes('.') || host === 'localhost' || /\.(localhost|local|internal|lan|home|corp|intranet|test|invalid|example)$/.test(host);
}

export interface UrlCheck {
  ok: boolean;
  message?: string;
  url?: URL;
}

/** Syntax checks for a webhook address. `allowHttp` is for local development only. */
export function checkWebhookUrl(text: string, options: { allowHttp?: boolean } = {}): UrlCheck {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, message: 'Not a valid address. Use a full URL such as https://example.al/hooks/content' };
  }
  if (url.protocol !== 'https:' && !(options.allowHttp && url.protocol === 'http:')) return { ok: false, message: 'The address must start with https://' };
  if (url.username || url.password) return { ok: false, message: 'Put no user name or password in the address' };
  if (isLocalHostname(url.hostname)) {
    if (!options.allowHttp) return { ok: false, message: 'The address points at this machine or a private network' };
  } else if (isPrivateAddress(url.hostname)) {
    if (!options.allowHttp) return { ok: false, message: 'The address points at a private network' };
  }
  return { ok: true, url };
}
