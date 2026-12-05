import { HttpException, HttpStatus, Injectable } from '@nestjs/common';

/**
 * Slows password guessing: after 5 failures for the same e-mail + IP inside 15 minutes,
 * further attempts are refused until the oldest failure ages out.
 *
 * In memory, so it is per API process. Move to Redis when the API runs as more than
 * one instance (Redis arrives with the queue in M3).
 */
@Injectable()
export class LoginThrottle {
  static readonly MAX_FAILURES = 5;
  static readonly WINDOW_MS = 15 * 60 * 1000;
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

  assertAllowed(key: string): void {
    const list = this.recent(key);
    if (list.length >= LoginThrottle.MAX_FAILURES) {
      const retryAfterSeconds = Math.ceil((list[0]! + LoginThrottle.WINDOW_MS - this.now()) / 1000);
      throw new HttpException(
        { message: 'Too many failed logins. Try again later.', retryAfterSeconds },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  recordFailure(key: string): void {
    const list = this.recent(key);
    list.push(this.now());
    this.failures.set(key, list);
    // Bound memory under a spray of distinct keys: drop the oldest entries.
    while (this.failures.size > LoginThrottle.MAX_KEYS) {
      const oldest = this.failures.keys().next().value;
      if (oldest === undefined) break;
      this.failures.delete(oldest);
    }
  }

  reset(key: string): void {
    this.failures.delete(key);
  }
}
