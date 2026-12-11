import type { QuotaCost, QuotaLimit } from '../types.js';

/** YYYY-MM-DD of `ms` in an IANA time zone. */
function dayInZone(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

/**
 * Tracks daily provider quotas (YouTube units, Google call caps) so the router can skip
 * a connector that cannot finish the job instead of letting the run fail halfway.
 */
export class QuotaTracker {
  private readonly limits = new Map<string, QuotaLimit>();
  /** key -> { day, used } */
  private readonly used = new Map<string, { day: string; used: number }>();

  /**
   * Told about every change, so use can be published to other worker processes at once.
   * `added` is the units just used; `exhausted` means the provider said the quota is gone.
   */
  onChange: ((change: { key: string; day: string; added: number; used: number; exhausted: boolean }) => void) | undefined;

  constructor(private readonly now: () => number = Date.now) {}

  private key(connectorId: string, bucket: string): string {
    return `${connectorId}#${bucket}`;
  }

  setLimits(connectorId: string, limits: readonly QuotaLimit[]): void {
    for (const limit of limits) this.limits.set(this.key(connectorId, limit.bucket), limit);
  }

  private usedToday(key: string, limit: QuotaLimit): number {
    const entry = this.used.get(key);
    return entry && entry.day === dayInZone(this.now(), limit.resetTimeZone) ? entry.used : 0;
  }

  /** Infinity for a bucket nobody declared a limit for. */
  remaining(connectorId: string, bucket: string): number {
    const key = this.key(connectorId, bucket);
    const limit = this.limits.get(key);
    if (!limit) return Infinity;
    return Math.max(0, limit.perDay - this.usedToday(key, limit));
  }

  canAfford(connectorId: string, quota: readonly QuotaCost[]): boolean {
    return quota.every((q) => q.units <= this.remaining(connectorId, q.bucket));
  }

  consume(connectorId: string, quota: readonly QuotaCost[]): void {
    for (const q of quota) {
      const key = this.key(connectorId, q.bucket);
      const limit = this.limits.get(key);
      if (!limit) continue;
      const day = dayInZone(this.now(), limit.resetTimeZone);
      const used = this.usedToday(key, limit) + q.units;
      this.used.set(key, { day, used });
      this.onChange?.({ key, day, added: q.units, used, exhausted: false });
    }
  }

  snapshot(): Record<string, { day: string; used: number }> {
    return Object.fromEntries(this.used);
  }

  restore(used: Record<string, { day: string; used: number }>): void {
    for (const [key, entry] of Object.entries(used)) this.used.set(key, entry);
  }

  /**
   * What other worker processes have used. Never lowers a count: for the same day the
   * larger number wins, and a newer day replaces an older one.
   */
  merge(used: Record<string, { day: string; used: number }>): void {
    for (const [key, entry] of Object.entries(used)) {
      const mine = this.used.get(key);
      if (!mine || entry.day > mine.day || (entry.day === mine.day && entry.used > mine.used)) this.used.set(key, entry);
    }
  }

  /** The provider said the quota is gone (our count can drift): zero it until the reset. */
  markExhausted(connectorId: string, buckets: readonly string[]): void {
    for (const bucket of buckets) {
      const key = this.key(connectorId, bucket);
      const limit = this.limits.get(key);
      if (!limit) continue;
      const day = dayInZone(this.now(), limit.resetTimeZone);
      this.used.set(key, { day, used: limit.perDay });
      this.onChange?.({ key, day, added: 0, used: limit.perDay, exhausted: true });
    }
  }
}
