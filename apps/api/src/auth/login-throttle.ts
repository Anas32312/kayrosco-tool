import { HttpException, HttpStatus, Injectable } from '@nestjs/common';

/**
 * Slows password guessing: after 5 failures for the same key inside 15 minutes, further
 * attempts are refused until the oldest failure ages out. A key is an e-mail + address,
 * an account (for two-factor codes), or an address alone (with its own, higher limit).
 *
 * An attempt is counted before it is checked (see `attempt`), so sending many guesses at
 * the same moment gets no more tries than sending them one by one.
 *
 * In memory, so it is per API process. Move to Redis when the API runs as more than
 * one instance (Redis arrives with the queue in M3).
 */
@Injectable()
export class LoginThrottle {
  static readonly MAX_FAILURES = 5;
  static readonly WINDOW_MS = 15 * 60 * 1000;
  /** Failures from one address, whatever the e-mail: stops one machine trying one password on many accounts. */
  static readonly MAX_FAILURES_PER_ADDRESS = 50;
  private static readonly MAX_KEYS = 10_000;

  private readonly failures = new Map<string, number[]>();
  /** Replaceable in tests. */
  now: () => number = Date.now;

  private recent(key: string): number[] {
    const cutoff = this.now() - LoginThrottle.WINDOW_MS;
    const list = (this.failures.get(key) ?? []).filter((t) => t > cutoff);
    if (list.length) this.failures.set(key, list);
    else this.failures.delete(key);
    return list;
  }

  assertAllowed(key: string, max = LoginThrottle.MAX_FAILURES): void {
    const list = this.recent(key);
    if (list.length >= max) {
      const retryAfterSeconds = Math.ceil((list[0]! + LoginThrottle.WINDOW_MS - this.now()) / 1000);
      throw new HttpException(
        { message: 'Too many failed logins. Try again later.', retryAfterSeconds },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  recordFailure(key: string, at = this.now()): void {
    const list = this.recent(key);
    list.push(at);
    this.failures.set(key, list);
    // Bound memory under a spray of distinct keys: drop the oldest entries.
    while (this.failures.size > LoginThrottle.MAX_KEYS) {
      const oldest = this.failures.keys().next().value;
      if (oldest === undefined) break;
      this.failures.delete(oldest);
    }
  }

  /**
   * Counts one attempt against every key before the secret is checked, refusing if any key
   * is already at its limit. Call `forgive()` when the attempt turns out not to be a failure.
   */
  attempt(keys: { key: string; max?: number }[]): { forgive: () => void } {
    for (const k of keys) this.assertAllowed(k.key, k.max);
    const at = this.now();
    for (const k of keys) this.recordFailure(k.key, at);
    return {
      forgive: () => {
        for (const k of keys) {
          const list = this.failures.get(k.key);
          const i = list?.indexOf(at) ?? -1;
          if (!list || i < 0) continue;
          list.splice(i, 1);
          if (!list.length) this.failures.delete(k.key);
        }
      },
    };
  }

  reset(key: string): void {
    this.failures.delete(key);
  }
}
