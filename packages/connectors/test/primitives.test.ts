import { describe, expect, it } from 'vitest';
import { AdaptiveRateLimiter, BudgetTracker, CircuitBreaker, DEFAULT_CIRCUIT, QuotaTracker, isTierAllowed, scoreConnector, EMPTY_STATS } from '../src/index.js';
import { fakeClock } from '../src/testing/index.js';

const MIN = 60_000;

describe('CircuitBreaker', () => {
  it('opens after 5 failures inside 10 minutes', () => {
    const clock = fakeClock();
    const b = new CircuitBreaker(DEFAULT_CIRCUIT, clock.now);
    for (let i = 0; i < 4; i++) {
      b.onFailure();
      clock.advance(MIN);
    }
    expect(b.state()).toBe('closed');
    b.onFailure();
    expect(b.state()).toBe('open');
    expect(b.tryAcquire()).toBe(false);
  });

  it('does not open when failures are spread over more than 10 minutes', () => {
    const clock = fakeClock();
    const b = new CircuitBreaker(DEFAULT_CIRCUIT, clock.now);
    for (let i = 0; i < 8; i++) {
      b.onFailure();
      clock.advance(3 * MIN);
    }
    expect(b.state()).toBe('closed');
  });

  it('a success clears earlier failures', () => {
    const clock = fakeClock();
    const b = new CircuitBreaker(DEFAULT_CIRCUIT, clock.now);
    for (let i = 0; i < 4; i++) b.onFailure();
    b.onSuccess();
    for (let i = 0; i < 4; i++) b.onFailure();
    expect(b.state()).toBe('closed');
  });

  it('after 30 minutes allows exactly one test call; success closes it', () => {
    const clock = fakeClock();
    const b = new CircuitBreaker(DEFAULT_CIRCUIT, clock.now);
    for (let i = 0; i < 5; i++) b.onFailure();
    clock.advance(30 * MIN - 1);
    expect(b.state()).toBe('open');
    clock.advance(1);
    expect(b.state()).toBe('half_open');
    expect(b.tryAcquire()).toBe(true);
    expect(b.tryAcquire()).toBe(false);
    b.onSuccess();
    expect(b.state()).toBe('closed');
    expect(b.tryAcquire()).toBe(true);
  });

  it('a failed test call reopens it for another 30 minutes', () => {
    const clock = fakeClock();
    const b = new CircuitBreaker(DEFAULT_CIRCUIT, clock.now);
    for (let i = 0; i < 5; i++) b.onFailure();
    clock.advance(30 * MIN);
    expect(b.tryAcquire()).toBe(true);
    b.onFailure();
    expect(b.state()).toBe('open');
    clock.advance(29 * MIN);
    expect(b.state()).toBe('open');
    clock.advance(MIN);
    expect(b.tryAcquire()).toBe(true);
  });

  it('survives a restart through snapshot and restore', () => {
    const clock = fakeClock();
    const a = new CircuitBreaker(DEFAULT_CIRCUIT, clock.now);
    for (let i = 0; i < 5; i++) a.onFailure();
    const b = new CircuitBreaker(DEFAULT_CIRCUIT, clock.now);
    b.restore(a.snapshot());
    expect(b.state()).toBe('open');
  });
});

describe('AdaptiveRateLimiter', () => {
  const options = { maxPerMinute: 60, minPerMinute: 1, recoveryFactor: 1.05 };

  it('halves on each penalty, down to the floor', () => {
    const l = new AdaptiveRateLimiter(options);
    l.penalize();
    expect(l.perMinute).toBe(30);
    l.penalize();
    expect(l.perMinute).toBe(15);
    for (let i = 0; i < 20; i++) l.penalize();
    expect(l.perMinute).toBe(1);
  });

  it('recovers slowly on success and never passes the ceiling', () => {
    const l = new AdaptiveRateLimiter(options);
    l.penalize();
    l.onSuccess();
    expect(l.perMinute).toBeCloseTo(31.5);
    // One success does not undo a penalty: getting back takes many.
    let successes = 1;
    while (l.perMinute < 60) {
      l.onSuccess();
      successes++;
    }
    expect(successes).toBeGreaterThan(10);
    l.onSuccess();
    expect(l.perMinute).toBe(60);
  });

  it('spaces calls at the current rate and waits longer after a penalty', async () => {
    const clock = fakeClock();
    const l = new AdaptiveRateLimiter(options, clock.now, clock.sleep);
    await l.acquire();
    expect(clock.sleeps).toEqual([]);
    await l.acquire();
    expect(clock.sleeps).toEqual([1_000]);
    l.penalize();
    await l.acquire();
    await l.acquire();
    expect(clock.sleeps.at(-1)).toBe(2_000);
  });
});

describe('BudgetTracker', () => {
  it('warns at 80% and is exhausted at 100% of the daily cap', () => {
    const clock = fakeClock();
    const b = new BudgetTracker(clock.now);
    b.setCaps('s', { dailyCents: 100 });
    b.spend('s', 79);
    expect(b.level('s')).toBe('ok');
    b.spend('s', 1);
    expect(b.level('s')).toBe('warn');
    b.spend('s', 20);
    expect(b.level('s')).toBe('exhausted');
  });

  it('the daily count resets the next day; the monthly one does not', () => {
    const clock = fakeClock(Date.UTC(2026, 6, 10, 12));
    const b = new BudgetTracker(clock.now);
    b.setCaps('s', { dailyCents: 100, monthlyCents: 150 });
    b.spend('s', 100);
    expect(b.level('s')).toBe('exhausted');
    clock.advance(24 * 60 * MIN);
    expect(b.usage('s')).toEqual({ dailyCents: 0, monthlyCents: 100 });
    expect(b.level('s')).toBe('ok');
    b.spend('s', 50);
    expect(b.level('s')).toBe('exhausted');
    // New month: everything resets.
    clock.advance(31 * 24 * 60 * MIN);
    expect(b.level('s')).toBe('ok');
  });

  it('wouldExceed looks ahead; scopes without caps never block', () => {
    const b = new BudgetTracker(fakeClock().now);
    b.setCaps('s', { dailyCents: 100 });
    b.spend('s', 90);
    expect(b.wouldExceed('s', 10)).toBe(false);
    expect(b.wouldExceed('s', 11)).toBe(true);
    expect(b.wouldExceed('uncapped', 1_000_000)).toBe(false);
    expect(b.level('uncapped')).toBe('ok');
  });
});

describe('QuotaTracker', () => {
  const limit = { bucket: 'units', perDay: 100, resetTimeZone: 'America/Los_Angeles' };

  it('counts down and refuses a job that would not fit', () => {
    const q = new QuotaTracker(fakeClock().now);
    q.setLimits('c', [limit]);
    q.consume('c', [{ bucket: 'units', units: 95 }]);
    expect(q.remaining('c', 'units')).toBe(5);
    expect(q.canAfford('c', [{ bucket: 'units', units: 5 }])).toBe(true);
    expect(q.canAfford('c', [{ bucket: 'units', units: 6 }])).toBe(false);
    expect(q.canAfford('c', [{ bucket: 'undeclared', units: 999 }])).toBe(true);
  });

  it('resets at midnight Pacific Time, not UTC', () => {
    // 2026-07-15 05:00 UTC is still 14 July, 22:00 in Los Angeles.
    const clock = fakeClock(Date.UTC(2026, 6, 15, 5));
    const q = new QuotaTracker(clock.now);
    q.setLimits('c', [limit]);
    q.markExhausted('c', ['units']);
    expect(q.remaining('c', 'units')).toBe(0);
    clock.advance(1.5 * 60 * MIN); // 23:30 PT, already 15 July 06:30 UTC
    expect(q.remaining('c', 'units')).toBe(0);
    clock.advance(60 * MIN); // 00:30 PT
    expect(q.remaining('c', 'units')).toBe(100);
  });
});

describe('policy', () => {
  it('never allows tier 3 for YouTube, Google, Meta or TikTok', () => {
    for (const source of ['youtube', 'google_places', 'tiktok', 'instagram', 'facebook'] as const) {
      expect(isTierAllowed(source, 3)).toBe(false);
    }
  });

  it('Google Places is official only; the open web may be fetched directly', () => {
    expect(isTierAllowed('google_places', 1)).toBe(true);
    expect(isTierAllowed('google_places', 2)).toBe(false);
    expect(isTierAllowed('web', 3)).toBe(true);
    expect(isTierAllowed('tiktok', 2)).toBe(true);
  });
});

describe('scoreConnector', () => {
  const stats = (over: Partial<typeof EMPTY_STATS>) => ({ ...EMPTY_STATS, runs: 10, successes: 10, items: 100, ...over });

  it('a connector with no history gets the neutral score', () => {
    expect(scoreConnector(EMPTY_STATS, 0).total).toBeCloseTo(0.5);
  });

  it('each factor moves the score the right way', () => {
    const base = scoreConnector(stats({}), 10).total;
    expect(scoreConnector(stats({ successes: 5 }), 10).total).toBeLessThan(base);
    expect(scoreConnector(stats({ items: 20 }), 10).total).toBeLessThan(base);
    expect(scoreConnector(stats({ costCents: 500 }), 10).total).toBeLessThan(base);
    expect(scoreConnector(stats({ latencyMsTotal: 600_000 }), 10).total).toBeLessThan(base);
    const good = scoreConnector(stats({ judgedItems: 10, usefulItems: 9, qualitySum: 9 }), 10).total;
    const bad = scoreConnector(stats({ judgedItems: 10, usefulItems: 1, qualitySum: 1 }), 10).total;
    expect(good).toBeGreaterThan(bad);
  });

  it('cost is judged per useful item, not per item', () => {
    const manyUseful = scoreConnector(stats({ costCents: 100, judgedItems: 10, usefulItems: 10, qualitySum: 5 }), 10);
    const fewUseful = scoreConnector(stats({ costCents: 100, judgedItems: 10, usefulItems: 1, qualitySum: 5 }), 10);
    expect(manyUseful.cost).toBeGreaterThan(fewUseful.cost);
  });
});

describe('operator rate ceiling (set in the panel)', () => {
  it('lowers the rate, never raises it past the code ceiling, and can be removed', async () => {
    const { RateLimiters } = await import('../src/router/rate-limiter.js');
    const limiters = new RateLimiters({ maxPerMinute: 60, minPerMinute: 1, recoveryFactor: 1.05 });
    expect(limiters.for('youtube.api').perMinute).toBe(60);

    limiters.setCeiling('youtube.api', 30);
    expect(limiters.for('youtube.api').perMinute).toBe(30);
    // Successes cannot grow the rate past the operator's ceiling.
    for (let i = 0; i < 50; i++) limiters.for('youtube.api').onSuccess();
    expect(limiters.for('youtube.api').perMinute).toBe(30);

    // A ceiling above the code's own maximum changes nothing.
    limiters.setCeiling('youtube.api', 500);
    expect(limiters.for('youtube.api').perMinute).toBe(30);
    for (let i = 0; i < 50; i++) limiters.for('youtube.api').onSuccess();
    expect(limiters.for('youtube.api').perMinute).toBe(60);

    // A penalised rate is kept when the ceiling changes, and other keys are untouched.
    limiters.for('youtube.api').penalize();
    limiters.setCeiling('youtube.api', 45);
    expect(limiters.for('youtube.api').perMinute).toBe(30);
    expect(limiters.for('web.http').perMinute).toBe(60);

    limiters.setCeiling('youtube.api', undefined);
    for (let i = 0; i < 50; i++) limiters.for('youtube.api').onSuccess();
    expect(limiters.for('youtube.api').perMinute).toBe(60);
    // A ceiling below the minimum pulls the minimum down with it.
    limiters.setCeiling('web.http', 0.5);
    expect(limiters.for('web.http').perMinute).toBe(0.5);
  });
});
