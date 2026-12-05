/**
 * Router state that belongs to the provider, not to a tenant: circuits, adaptive rates
 * and quota use (one API key, one IP for everyone). Held in memory by this process and
 * written to Redis after every job, so a restart does not forget an open circuit or a
 * spent quota.
 *
 * This assumes one worker process. Running several needs these to become shared
 * counters in Redis; that is the "split workers into services" scale trigger.
 */
import { CircuitBreakers, QuotaTracker, RateLimiters, type CircuitSnapshot, type Sleep } from '@hub/connectors';

export interface SharedRouterState {
  breakers: CircuitBreakers;
  limiters: RateLimiters;
  quotas: QuotaTracker;
}

export function createSharedState(now: () => number = Date.now, sleep?: Sleep): SharedRouterState {
  return {
    breakers: new CircuitBreakers(undefined, now),
    limiters: new RateLimiters(undefined, now, sleep),
    quotas: new QuotaTracker(now),
  };
}

export interface StateStorage {
  load(): Promise<string | null>;
  save(value: string): Promise<void>;
}

export class InMemoryStateStorage implements StateStorage {
  value: string | null = null;
  async load() {
    return this.value;
  }
  async save(value: string) {
    this.value = value;
  }
}

/** Minimal Redis surface, so tests need no Redis. */
export interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
}

export class RedisStateStorage implements StateStorage {
  constructor(
    private readonly redis: RedisLike,
    private readonly key = 'hub:router-state',
  ) {}
  load() {
    return this.redis.get(this.key);
  }
  async save(value: string) {
    await this.redis.set(this.key, value);
  }
}

interface Snapshot {
  circuits: Record<string, CircuitSnapshot>;
  rates: Record<string, number>;
  quotas: Record<string, { day: string; used: number }>;
}

export async function saveState(state: SharedRouterState, storage: StateStorage): Promise<void> {
  const snapshot: Snapshot = { circuits: state.breakers.snapshot(), rates: state.limiters.snapshot(), quotas: state.quotas.snapshot() };
  await storage.save(JSON.stringify(snapshot));
}

/** Restores what was saved. A missing or unreadable snapshot means a clean start. */
export async function loadState(state: SharedRouterState, storage: StateStorage): Promise<boolean> {
  const raw = await storage.load();
  if (!raw) return false;
  try {
    const snapshot = JSON.parse(raw) as Partial<Snapshot>;
    state.breakers.restore(snapshot.circuits ?? {});
    state.limiters.restore(snapshot.rates ?? {});
    state.quotas.restore(snapshot.quotas ?? {});
    return true;
  } catch {
    return false;
  }
}
