/** Small display helpers. Pure, tested in test/format.test.ts. */

export function cn(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ');
}

/** 1234 -> "1.2K", 1500000 -> "1.5M". */
export function compact(n: number | null | undefined): string {
  if (n === null || n === undefined) return '–';
  if (n < 1000) return String(n);
  const [value, unit] = n < 1_000_000 ? [n / 1000, 'K'] : n < 1_000_000_000 ? [n / 1_000_000, 'M'] : [n / 1_000_000_000, 'B'];
  return `${value >= 100 ? Math.round(value) : Math.round(value * 10) / 10}${unit}`;
}

/** Cents to "12.50". The API stores no currency; providers bill in US dollars. */
export function money(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return '–';
  return (cents / 100).toFixed(2);
}

/** "3 min ago", "2 h ago", "5 d ago"; "in 4 h" for the future. */
export function relativeTime(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return '–';
  const diff = now - new Date(iso).getTime();
  const abs = Math.abs(diff);
  const text = abs < 60_000 ? 'under a minute' : abs < 3_600_000 ? `${Math.round(abs / 60_000)} min` : abs < 86_400_000 ? `${Math.round(abs / 3_600_000)} h` : `${Math.round(abs / 86_400_000)} d`;
  return diff >= 0 ? `${text} ago` : `in ${text}`;
}

/** 90 -> "1 h 30 min", 1440 -> "1 d". */
export function minutesText(minutes: number): string {
  const d = Math.floor(minutes / 1440);
  const h = Math.floor((minutes % 1440) / 60);
  const m = minutes % 60;
  return [d && `${d} d`, h && `${h} h`, m && `${m} min`].filter(Boolean).join(' ') || '0 min';
}

export function percent(value: number | null | undefined): string {
  return value === null || value === undefined ? '–' : `${Math.round(value * 100)}%`;
}

/** Only http(s) links are ever put in an href or src: collected content is untrusted. */
export function safeUrl(url: string | null | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

/** Hosts we show in an iframe: the platforms' own embed players, nothing else. */
const EMBED_HOSTS = new Set(['www.youtube.com', 'www.youtube-nocookie.com']);
export function safeEmbedUrl(url: string | null | undefined): string | undefined {
  const safe = safeUrl(url);
  if (!safe) return undefined;
  const parsed = new URL(safe);
  return parsed.protocol === 'https:' && EMBED_HOSTS.has(parsed.hostname) && parsed.pathname.startsWith('/embed/') ? parsed.href : undefined;
}
