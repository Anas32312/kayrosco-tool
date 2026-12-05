import type { CircuitState } from '@hub/core';

export interface CircuitBreakerOptions {
  failureThreshold: number;
  windowMs: number;
  openMs: number;
}

/** 5 failures in 10 minutes open the circuit for 30 minutes, then one test call. */
export const DEFAULT_CIRCUIT: CircuitBreakerOptions = {
  failureThreshold: 5,
  windowMs: 10 * 60_000,
  openMs: 30 * 60_000,
};

export interface CircuitSnapshot {
  failures: number[];
  openedAt: number | null;
}

export class CircuitBreaker {
  private failures: number[] = [];
  private openedAt: number | null = null;
  private probeInFlight = false;

  constructor(
    private readonly options: CircuitBreakerOptions = DEFAULT_CIRCUIT,
    private readonly now: () => number = Date.now,
  ) {}

  state(): CircuitState {
    if (this.openedAt === null) return 'closed';
    return this.now() - this.openedAt >= this.options.openMs ? 'half_open' : 'open';
  }

  /**
   * May a call go out now? Closed: yes. Open: no. Half-open: yes for exactly one test
   * call; further callers are refused until that call reports back.
   */
  tryAcquire(): boolean {
    const state = this.state();
    if (state === 'closed') return true;
    if (state === 'open' || this.probeInFlight) return false;
    this.probeInFlight = true;
    return true;
  }

  onSuccess(): void {
    this.failures = [];
    this.openedAt = null;
    this.probeInFlight = false;
  }

  onFailure(): void {
    const now = this.now();
    if (this.openedAt !== null) {
      // The test call failed (or a straggler did): stay open for a fresh period.
      this.openedAt = now;
      this.probeInFlight = false;
      return;
    }
    this.failures = this.failures.filter((t) => now - t < this.options.windowMs);
    this.failures.push(now);
    if (this.failures.length >= this.options.failureThreshold) {
      this.openedAt = now;
      this.failures = [];
    }
  }

  /** For persisting to connectors.circuit_state and restoring after a restart. */
  snapshot(): CircuitSnapshot {
    return { failures: [...this.failures], openedAt: this.openedAt };
  }

  restore(snapshot: CircuitSnapshot): void {
    this.failures = [...snapshot.failures];
    this.openedAt = snapshot.openedAt;
    this.probeInFlight = false;
  }
}

/** One breaker per connector id. */
export class CircuitBreakers {
  private readonly breakers = new Map<string, CircuitBreaker>();

  constructor(
    private readonly options: CircuitBreakerOptions = DEFAULT_CIRCUIT,
    private readonly now: () => number = Date.now,
  ) {}

  for(connectorId: string): CircuitBreaker {
    let breaker = this.breakers.get(connectorId);
    if (!breaker) {
      breaker = new CircuitBreaker(this.options, this.now);
      this.breakers.set(connectorId, breaker);
    }
    return breaker;
  }

  /** Only breakers that hold something worth keeping. */
  snapshot(): Record<string, CircuitSnapshot> {
    const out: Record<string, CircuitSnapshot> = {};
    for (const [key, breaker] of this.breakers) {
      const snap = breaker.snapshot();
      if (snap.openedAt !== null || snap.failures.length) out[key] = snap;
    }
    return out;
  }

  restore(snapshots: Record<string, CircuitSnapshot>): void {
    for (const [key, snap] of Object.entries(snapshots)) this.for(key).restore(snap);
  }
}
