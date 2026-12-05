import { HttpException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { LoginThrottle } from '../src/auth/login-throttle.js';

function throttleAt(start: number) {
  const t = new LoginThrottle();
  let now = start;
  t.now = () => now;
  return { t, advance: (ms: number) => (now += ms) };
}

describe('LoginThrottle', () => {
  it('allows up to 5 failures, then refuses with 429', () => {
    const { t } = throttleAt(0);
    for (let i = 0; i < LoginThrottle.MAX_FAILURES; i++) {
      t.assertAllowed('a');
      t.recordFailure('a');
    }
    expect(() => t.assertAllowed('a')).toThrow(HttpException);
    try {
      t.assertAllowed('a');
    } catch (e) {
      expect((e as HttpException).getStatus()).toBe(429);
    }
  });

  it('keys are independent', () => {
    const { t } = throttleAt(0);
    for (let i = 0; i < 5; i++) t.recordFailure('a');
    expect(() => t.assertAllowed('b')).not.toThrow();
  });

  it('failures age out after the window', () => {
    const { t, advance } = throttleAt(0);
    for (let i = 0; i < 5; i++) t.recordFailure('a');
    advance(LoginThrottle.WINDOW_MS - 1);
    expect(() => t.assertAllowed('a')).toThrow();
    advance(2);
    expect(() => t.assertAllowed('a')).not.toThrow();
  });

  it('a successful login resets the count', () => {
    const { t } = throttleAt(0);
    for (let i = 0; i < 4; i++) t.recordFailure('a');
    t.reset('a');
    for (let i = 0; i < 4; i++) t.recordFailure('a');
    expect(() => t.assertAllowed('a')).not.toThrow();
  });
});
