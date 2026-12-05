export interface RateLimitOptions {
  /** Ceiling the rate recovers to. */
  maxPerMinute: number;
  /** Floor: the rate never halves below this. */
  minPerMinute: number;
  /** Multiplier applied on each success until the ceiling is reached. */
  recoveryFactor: number;
}

export const DEFAULT_RATE_LIMIT: RateLimitOptions = { maxPerMinute: 60, minPerMinute: 1, recoveryFactor: 1.05 };

export type Sleep = (ms: number) => Promise<void>;
export const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Adaptive rate limit: on HTTP 429 or 403 the rate halves; each success grows it back
 * by 5% until it reaches the ceiling. Calls are spaced evenly at the current rate.
 */
export class AdaptiveRateLimiter {
  private rate: number;
  private nextSlotAt = 0;

  constructor(
    private readonly options: RateLimitOptions = DEFAULT_RATE_LIMIT,
    private readonly now: () => number = Date.now,
    private readonly sleep: Sleep = realSleep,
  ) {
    this.rate = options.maxPerMinute;
  }

  get perMinute(): number {
    return this.rate;
  }

  /** Wait for the next free slot. Resolves immediately when the limiter is idle. */
  async acquire(): Promise<void> {
    const now = this.now();
    const slot = Math.max(now, this.nextSlotAt);
    this.nextSlotAt = slot + 60_000 / this.rate;
    if (slot > now) await this.sleep(slot - now);
  }

  /** Restore a rate saved before a restart, clamped to this limiter's bounds. */
  setRate(perMinute: number): void {
    if (Number.isFinite(perMinute)) this.rate = Math.min(this.options.maxPerMinute, Math.max(this.options.minPerMinute, perMinute));
  }

  penalize(): void {
    this.rate = Math.max(this.options.minPerMinute, this.rate / 2);
  }

  onSuccess(): void {
    this.rate = Math.min(this.options.maxPerMinute, this.rate * this.options.recoveryFactor);
  }
}

/** One limiter per key: a connector id, or a domain for the web connectors. */
export class RateLimiters {
  private readonly limiters = new Map<string, AdaptiveRateLimiter>();
  private readonly overrides = new Map<string, Partial<RateLimitOptions>>();

  constructor(
    private readonly defaults: RateLimitOptions = DEFAULT_RATE_LIMIT,
    private readonly now: () => number = Date.now,
    private readonly sleep: Sleep = realSleep,
  ) {}

  /** Set before first use of the key (from connectors.rate_limit_per_minute). */
  configure(key: string, options: Partial<RateLimitOptions>): void {
    this.overrides.set(key, options);
    this.limiters.delete(key);
  }

  for(key: string): AdaptiveRateLimiter {
    let limiter = this.limiters.get(key);
    if (!limiter) {
      limiter = new AdaptiveRateLimiter({ ...this.defaults, ...this.overrides.get(key) }, this.now, this.sleep);
      this.limiters.set(key, limiter);
    }
    return limiter;
  }

  /** Current rate of every limiter that is running below its ceiling. */
  snapshot(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [key, limiter] of this.limiters) {
      const max = { ...this.defaults, ...this.overrides.get(key) }.maxPerMinute;
      if (limiter.perMinute < max) out[key] = limiter.perMinute;
    }
    return out;
  }

  restore(rates: Record<string, number>): void {
    for (const [key, rate] of Object.entries(rates)) this.for(key).setRate(rate);
  }
}
