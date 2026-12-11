/**
 * Router state that belongs to the provider, not to a tenant: circuits, adaptive rates
 * and quota use (one API key, one IP for everyone). Held in memory by this process and
 * written to Redis after every job, so a restart does not forget an open circuit or a
 * spent quota.
 *
 * Several worker processes keep each other up to date through RouterSync (below): quota
 * use and call pacing are shared exactly, circuits and adaptive rates after every job.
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

// ---------------------------------------------------------------- several worker processes

/**
 * The few operations the shared state needs from Redis, so tests can run two "processes"
 * against one in-memory store.
 */
export interface SharedStore {
  hgetall(key: string): Promise<Record<string, string>>;
  hset(key: string, field: string, value: string): Promise<unknown>;
  hdel(key: string, field: string): Promise<unknown>;
  hincrby(key: string, field: string, by: number): Promise<number>;
  /** Raise a number field to at least `value`. */
  hmax(key: string, field: string, value: number): Promise<unknown>;
  /** The next free call slot for a key, at least `intervalMs` after the one before: milliseconds to wait. */
  reserveSlot(key: string, intervalMs: number): Promise<number>;
}

export class InMemorySharedStore implements SharedStore {
  private readonly hashes = new Map<string, Map<string, string>>();
  private readonly slots = new Map<string, number>();
  constructor(private readonly now: () => number = Date.now) {}
  private hash(key: string): Map<string, string> {
    let h = this.hashes.get(key);
    if (!h) this.hashes.set(key, (h = new Map()));
    return h;
  }
  async hgetall(key: string) {
    return Object.fromEntries(this.hash(key));
  }
  async hset(key: string, field: string, value: string) {
    this.hash(key).set(field, value);
  }
  async hdel(key: string, field: string) {
    this.hash(key).delete(field);
  }
  async hincrby(key: string, field: string, by: number) {
    const next = Number(this.hash(key).get(field) ?? 0) + by;
    this.hash(key).set(field, String(next));
    return next;
  }
  async hmax(key: string, field: string, value: number) {
    if (Number(this.hash(key).get(field) ?? 0) < value) this.hash(key).set(field, String(value));
  }
  async reserveSlot(key: string, intervalMs: number) {
    const now = this.now();
    const slot = Math.max(now, this.slots.get(key) ?? 0);
    this.slots.set(key, slot + intervalMs);
    return slot - now;
  }
}

/** Redis commands used by RedisSharedStore (ioredis has them all). */
export interface RedisHashLike {
  hgetall(key: string): Promise<Record<string, string>>;
  hset(key: string, field: string, value: string): Promise<unknown>;
  hdel(key: string, field: string): Promise<unknown>;
  hincrby(key: string, field: string, by: number): Promise<number>;
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
}

const HMAX = `
local cur = tonumber(redis.call('HGET', KEYS[1], ARGV[1]) or '0')
if cur < tonumber(ARGV[2]) then redis.call('HSET', KEYS[1], ARGV[1], ARGV[2]) end
return 1`;

/** Redis's own clock is used, so processes with slightly different clocks still agree on the slot. */
const SLOT = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local slot = math.max(now, tonumber(redis.call('GET', KEYS[1]) or '0'))
redis.call('SET', KEYS[1], slot + math.ceil(tonumber(ARGV[1])), 'PX', 3600000)
return slot - now`;

export class RedisSharedStore implements SharedStore {
  constructor(private readonly redis: RedisHashLike) {}
  hgetall(key: string) {
    return this.redis.hgetall(key);
  }
  hset(key: string, field: string, value: string) {
    return this.redis.hset(key, field, value);
  }
  hdel(key: string, field: string) {
    return this.redis.hdel(key, field);
  }
  hincrby(key: string, field: string, by: number) {
    return this.redis.hincrby(key, field, by);
  }
  hmax(key: string, field: string, value: number) {
    return this.redis.eval(HMAX, 1, key, field, value);
  }
  async reserveSlot(key: string, intervalMs: number) {
    return Number(await this.redis.eval(SLOT, 1, key, intervalMs));
  }
}

/** Field that numbers the writes to a hash. */
const SEQ = '__seq';
const CLOSED: CircuitSnapshot = { failures: [], openedAt: null };
/** Quota counts of days this old are deleted. */
const QUOTA_KEEP_DAYS = 3;

/**
 * Keeps this process's router state in step with every other worker process, through Redis.
 *
 * - Quota use (YouTube units and the like) is published the moment it is counted, as an
 *   atomic increment, and read before every job. Two processes can therefore overshoot
 *   only by what was in flight in the same instant; the provider's own limit is the
 *   backstop, and the free YouTube quota has no paid overage.
 * - Call pacing is exact: the next call slot for a connector or a web domain is handed out
 *   by Redis, so N processes together still make one call per interval.
 * - Circuits and adaptive rates are read before a job and written after it; the last
 *   writer wins. A failure counted by two processes at the same moment may be counted once,
 *   and a half-open circuit may get one test call per process.
 *
 * If Redis is unreachable nothing fails: each process carries on with what it knows.
 */
export class RouterSync {
  private readonly keys: { circuits: string; rates: string; quotas: string; slots: string };
  /** What we last wrote or read per key, as text, and when it was written. */
  private readonly known = { circuits: new Map<string, string>(), rates: new Map<string, string>() };
  private readonly seenAt = { circuits: new Map<string, number>(), rates: new Map<string, number>() };
  /** Failures to publish are counted, not thrown. */
  errors = 0;

  constructor(
    private readonly state: SharedRouterState,
    private readonly store: SharedStore,
    private readonly now: () => number = Date.now,
    prefix = 'hub:router',
  ) {
    this.keys = { circuits: `${prefix}:circuits`, rates: `${prefix}:rates`, quotas: `${prefix}:quotas`, slots: `${prefix}:slot` };
    state.quotas.onChange = (change) => {
      const field = `${change.key}|${change.day}`;
      const done = change.exhausted ? this.store.hmax(this.keys.quotas, field, change.used) : this.store.hincrby(this.keys.quotas, field, change.added);
      void Promise.resolve(done).catch(() => void this.errors++);
    };
    state.limiters.coordinator = (key, intervalMs) => this.store.reserveSlot(`${this.keys.slots}:${key}`, intervalMs);
  }

  /** Take in what other processes have learned. Call before a job. */
  async pull(): Promise<void> {
    try {
      const [circuits, rates, quotas] = await Promise.all([this.store.hgetall(this.keys.circuits), this.store.hgetall(this.keys.rates), this.store.hgetall(this.keys.quotas)]);

      const restoredCircuits: Record<string, CircuitSnapshot> = {};
      for (const [key, raw] of Object.entries(circuits)) {
        const entry = parse<{ failures: number[]; openedAt: number | null; at: number }>(raw);
        if (key === SEQ || !entry || typeof entry.at !== 'number' || entry.at <= (this.seenAt.circuits.get(key) ?? 0)) continue;
        const value: CircuitSnapshot = { failures: entry.failures ?? [], openedAt: entry.openedAt ?? null };
        this.seenAt.circuits.set(key, entry.at);
        this.known.circuits.set(key, JSON.stringify(value));
        restoredCircuits[key] = value;
      }
      this.state.breakers.restore(restoredCircuits);

      for (const [key, raw] of Object.entries(rates)) {
        const entry = parse<{ rate: number | null; at: number }>(raw);
        if (key === SEQ || !entry || typeof entry.at !== 'number' || entry.at <= (this.seenAt.rates.get(key) ?? 0)) continue;
        this.seenAt.rates.set(key, entry.at);
        this.known.rates.set(key, JSON.stringify(entry.rate));
        // null: back at the ceiling. setRate clamps to it.
        this.state.limiters.for(key).setRate(entry.rate ?? Number.MAX_VALUE);
      }

      const merged: Record<string, { day: string; used: number }> = {};
      const oldest = new Date(this.now() - QUOTA_KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
      for (const [field, raw] of Object.entries(quotas)) {
        const cut = field.lastIndexOf('|');
        const day = field.slice(cut + 1);
        if (day < oldest) {
          void Promise.resolve(this.store.hdel(this.keys.quotas, field)).catch(() => undefined);
          continue;
        }
        const key = field.slice(0, cut);
        const used = Number(raw);
        if (cut > 0 && Number.isFinite(used) && (!merged[key] || day > merged[key].day)) merged[key] = { day, used };
      }
      this.state.quotas.merge(merged);
    } catch {
      this.errors++;
    }
  }

  /** Publish what this process learned about circuits and rates. Call after a job. */
  async push(): Promise<void> {
    try {
      const circuits = this.state.breakers.snapshot();
      for (const key of new Set([...Object.keys(circuits), ...this.known.circuits.keys()])) {
        const text = JSON.stringify(circuits[key] ?? CLOSED);
        if (this.known.circuits.get(key) === text || (!this.known.circuits.has(key) && !circuits[key])) continue;
        this.known.circuits.set(key, text);
        // A counter kept by Redis orders the writes; clocks of different machines would not.
        const at = await this.store.hincrby(this.keys.circuits, SEQ, 1);
        this.seenAt.circuits.set(key, at);
        await this.store.hset(this.keys.circuits, key, JSON.stringify({ ...(circuits[key] ?? CLOSED), at }));
      }
      const rates = this.state.limiters.snapshot();
      for (const key of new Set([...Object.keys(rates), ...this.known.rates.keys()])) {
        const text = JSON.stringify(rates[key] ?? null);
        if (this.known.rates.get(key) === text || (!this.known.rates.has(key) && rates[key] === undefined)) continue;
        this.known.rates.set(key, text);
        const at = await this.store.hincrby(this.keys.rates, SEQ, 1);
        this.seenAt.rates.set(key, at);
        await this.store.hset(this.keys.rates, key, JSON.stringify({ rate: rates[key] ?? null, at }));
      }
    } catch {
      this.errors++;
    }
  }
}

function parse<T>(raw: string): T | undefined {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}
