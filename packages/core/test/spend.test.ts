import { describe, expect, it } from 'vitest';
import { PaidServiceRefusedError, ZERO_SPEND, createSpendPolicy, paidServicesEnabled } from '../src/index.js';

describe('PAID_SERVICES_ENABLED', () => {
  it('is off unless set to exactly true or 1', () => {
    expect(paidServicesEnabled({})).toBe(false);
    for (const off of ['', 'false', '0', 'no', 'yes', 'on', 'enabled', 'TRUE!', ' ']) expect(paidServicesEnabled({ PAID_SERVICES_ENABLED: off })).toBe(false);
    for (const on of ['true', 'TRUE', '1', ' true ']) expect(paidServicesEnabled({ PAID_SERVICES_ENABLED: on })).toBe(true);
  });

  it('when off, check() logs a clear message and throws', () => {
    const logged: string[] = [];
    const policy = createSpendPolicy({ paidServicesEnabled: false, log: (m) => logged.push(m) });
    expect(() => policy.check('an Apify run')).toThrow(PaidServiceRefusedError);
    expect(logged).toEqual(['PAID_SERVICES_ENABLED is false: refused an Apify run. Nothing was called and nothing was spent.']);
  });

  it('when on, check() passes and nothing is logged', () => {
    const logged: string[] = [];
    const policy = createSpendPolicy({ paidServicesEnabled: true, log: (m) => logged.push(m) });
    expect(() => policy.check('an Apify run')).not.toThrow();
    policy.refuse('x');
    expect(logged).toEqual([]);
  });

  it('the default policy refuses', () => {
    expect(ZERO_SPEND.paidServicesEnabled).toBe(false);
  });
});
