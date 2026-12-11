/** Two worker processes sharing one provider key: what one learns or uses, the other knows. */
import { describe, expect, it } from 'vitest';
import { InMemorySharedStore, RouterSync, createSharedState } from '../src/router-state.js';

const YT = [{ bucket: 'units', perDay: 10_000, resetTimeZone: 'America/Los_Angeles' }];

function twoWorkers(start = Date.UTC(2026, 11, 12, 12)) {
  let now = start;
  const clock = () => now;
  const store = new InMemorySharedStore(clock);
  const slept: number[] = [];
  const make = () => {
    const state = createSharedState(clock, async (ms) => void slept.push(ms));
    state.quotas.setLimits('youtube.api', YT);
    return { state, sync: new RouterSync(state, store, clock, 'test:router') };
  };
  return { a: make(), b: make(), make, store, slept, advance: (ms: number) => (now += ms) };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('router state across worker processes', () => {
  it('quota used by one process is gone for the other', async () => {
    const { a, b } = twoWorkers();
    a.state.quotas.consume('youtube.api', [{ bucket: 'units', units: 9_950 }]);
    await settle();
    expect(b.state.quotas.remaining('youtube.api', 'units')).toBe(10_000);
    await b.sync.pull();
    expect(b.state.quotas.remaining('youtube.api', 'units')).toBe(50);
    expect(b.state.quotas.canAfford('youtube.api', [{ bucket: 'units', units: 100 }])).toBe(false);
  });

  it('use from both processes adds up, however the reads and writes interleave', async () => {
    const { a, b } = twoWorkers();
    for (let i = 0; i < 20; i++) {
      (i % 2 ? a : b).state.quotas.consume('youtube.api', [{ bucket: 'units', units: 100 }]);
      if (i % 3 === 0) await a.sync.pull();
      if (i % 5 === 0) await b.sync.pull();
    }
    await settle();
    await a.sync.pull();
    await b.sync.pull();
    expect(a.state.quotas.remaining('youtube.api', 'units')).toBe(8_000);
    expect(b.state.quotas.remaining('youtube.api', 'units')).toBe(8_000);
  });

  it('"the provider says the quota is gone" reaches the other process, and a pull never lowers a count', async () => {
    const { a, b } = twoWorkers();
    b.state.quotas.consume('youtube.api', [{ bucket: 'units', units: 300 }]);
    a.state.quotas.markExhausted('youtube.api', ['units']);
    await settle();
    await b.sync.pull();
    expect(b.state.quotas.remaining('youtube.api', 'units')).toBe(0);
    await a.sync.pull();
    expect(a.state.quotas.remaining('youtube.api', 'units')).toBe(0);
  });

  it('the count starts again on the provider\'s next day, and old days are cleaned up', async () => {
    const { a, b, store, advance } = twoWorkers();
    a.state.quotas.consume('youtube.api', [{ bucket: 'units', units: 10_000 }]);
    await settle();
    advance(24 * 3_600_000);
    await b.sync.pull();
    expect(b.state.quotas.remaining('youtube.api', 'units')).toBe(10_000);
    advance(5 * 24 * 3_600_000);
    await b.sync.pull();
    await settle();
    expect(Object.keys(await store.hgetall('test:router:quotas'))).toEqual([]);
  });

  it('a circuit opened in one process is open in the other, and closes there too', async () => {
    const { a, b } = twoWorkers();
    for (let i = 0; i < 5; i++) a.state.breakers.for('youtube.api').onFailure();
    await a.sync.push();
    await b.sync.pull();
    expect(b.state.breakers.for('youtube.api').state()).toBe('open');
    expect(b.state.breakers.for('youtube.api').tryAcquire()).toBe(false);

    a.state.breakers.for('youtube.api').onSuccess();
    await a.sync.push();
    await b.sync.pull();
    expect(b.state.breakers.for('youtube.api').state()).toBe('closed');
  });

  it('a process that learned nothing does not overwrite what another one published', async () => {
    const { a, b, make } = twoWorkers();
    for (let i = 0; i < 5; i++) a.state.breakers.for('web.rss').onFailure();
    await a.sync.push();
    // b never pulled and has a clean breaker: pushing must not close a's circuit.
    b.state.breakers.for('web.rss');
    await b.sync.push();
    const third = make();
    await third.sync.pull();
    expect(third.state.breakers.for('web.rss').state()).toBe('open');
  });

  it('a halved rate is shared, and so is its recovery', async () => {
    const { a, b } = twoWorkers();
    a.state.limiters.for('youtube.api').penalize();
    a.state.limiters.for('youtube.api').penalize();
    await a.sync.push();
    await b.sync.pull();
    expect(b.state.limiters.for('youtube.api').perMinute).toBe(15);
    for (let i = 0; i < 40; i++) b.state.limiters.for('youtube.api').onSuccess();
    await b.sync.push();
    await a.sync.pull();
    expect(a.state.limiters.for('youtube.api').perMinute).toBe(60);
  });

  it('calls are paced together: two processes make one call per interval, not two', async () => {
    const { a, b, slept } = twoWorkers();
    // 6 a minute for this domain: one call every 10 seconds, whoever makes it.
    a.state.limiters.configure('example.al', { maxPerMinute: 6 });
    b.state.limiters.configure('example.al', { maxPerMinute: 6 });
    await a.state.limiters.for('example.al').acquire();
    await b.state.limiters.for('example.al').acquire();
    await a.state.limiters.for('example.al').acquire();
    await b.state.limiters.for('example.al').acquire();
    expect(slept).toEqual([10_000, 20_000, 30_000]);
  });

  it('with the shared store away nothing fails: each process carries on alone', async () => {
    const state = createSharedState();
    state.quotas.setLimits('youtube.api', YT);
    const down = new Proxy({}, { get: () => () => Promise.reject(new Error('redis is down')) }) as InMemorySharedStore;
    const sync = new RouterSync(state, down);
    await sync.pull();
    state.quotas.consume('youtube.api', [{ bucket: 'units', units: 100 }]);
    state.breakers.for('youtube.api').onFailure();
    await sync.push();
    await state.limiters.for('youtube.api').acquire();
    await settle();
    expect(state.quotas.remaining('youtube.api', 'units')).toBe(9_900);
    expect(sync.errors).toBeGreaterThan(0);
  });
});
