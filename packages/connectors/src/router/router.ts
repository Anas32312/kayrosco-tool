import { ZERO_SPEND, type SpendPolicy } from '@hub/core';
import { ConnectorError, toConnectorError, type ConnectorErrorKind } from '../errors.js';
import { isTierAllowed } from '../policy.js';
import { NO_COST, addMoney, type CollectionJob, type Connector, type Cursor, type Money, type RawItem } from '../types.js';
import { BudgetTracker, connectorScope, tenantScope, type BudgetLevel } from './budget.js';
import { CircuitBreakers } from './circuit-breaker.js';
import { QuotaTracker } from './quota.js';
import { RateLimiters, realSleep, type Sleep } from './rate-limiter.js';
import { SCORE_WINDOW_MS, scoreConnector, type ScoreBreakdown } from './scoring.js';
import { InMemoryRouterStore, type RouterStore } from './store.js';

export type ExclusionReason = 'disabled' | 'paid_disabled' | 'policy' | 'circuit_open' | 'out_of_quota' | 'over_budget';

export interface Candidate {
  connector: Connector;
  estimate: Money;
  score: ScoreBreakdown;
}

export interface RoutePlan {
  /** Best first. */
  candidates: Candidate[];
  excluded: { connectorId: string; reason: ExclusionReason }[];
  /** Tenant-wide budget level: "warn" at 80%, "exhausted" at 100% (tier 1 only). */
  tenantBudget: BudgetLevel;
}

export interface Attempt {
  connectorId: string;
  ok: boolean;
  items: number;
  latencyMs: number;
  errorKind?: ConnectorErrorKind;
  error?: string;
}

export interface RunResult {
  ok: boolean;
  /** The connector that completed the job, when one did. */
  connectorId?: string;
  /** Items handed to onItem by the successful connector. */
  items: number;
  cost: Money;
  /** Position to save for (target, connector) when ok. Unchanged if nothing newer was seen. */
  nextCursor?: Cursor | undefined;
  /** Every call made, in order, including retries and fallbacks. */
  attempts: Attempt[];
  plan: RoutePlan;
}

export interface RunOptions {
  /** Cursors are per (target, connector), so the caller supplies the one for whichever connector runs. */
  cursorFor?: (connectorId: string) => Cursor | undefined | Promise<Cursor | undefined>;
  /** Receives every item. Must be idempotent: a retry or fallback can deliver an item twice. */
  onItem: (item: RawItem, connector: Connector) => void | Promise<void>;
  signal?: AbortSignal;
}

export interface RetryOptions {
  /** Calls per connector before falling back to the next one. */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export interface RouterOptions {
  connectors: Connector[];
  breakers?: CircuitBreakers;
  limiters?: RateLimiters;
  budgets?: BudgetTracker;
  quotas?: QuotaTracker;
  store?: RouterStore;
  /** Per-tenant on/off switch from the panel (connectors.enabled). Default: everything on. */
  isEnabled?: (connectorId: string, tenantId: string) => boolean;
  /**
   * PAID_SERVICES_ENABLED. Default: refuse. While paid services are off, a connector
   * that is billed, or whose estimate for the job is above zero, is never selected.
   */
  spend?: SpendPolicy;
  retry?: Partial<RetryOptions>;
  now?: () => number;
  sleep?: Sleep;
  /** 0..1, for backoff jitter. */
  random?: () => number;
}

/** Circuit and rate limit are tracked per connector, or per domain for web connectors. */
export function scopeOf(connector: Connector, job: CollectionJob): string {
  return connector.scopeKey?.(job) ?? connector.id;
}

const DEFAULT_RETRY: RetryOptions = { maxAttempts: 3, baseDelayMs: 1_000, maxDelayMs: 30_000 };

/**
 * Picks the best method that is allowed, healthy and within budget for each job, and
 * falls back in order when it fails. Learns from every run through the store.
 */
export class SmartRouter {
  readonly breakers: CircuitBreakers;
  readonly limiters: RateLimiters;
  readonly budgets: BudgetTracker;
  readonly quotas: QuotaTracker;
  readonly store: RouterStore;
  private readonly connectors: Connector[];
  private readonly isEnabled: (connectorId: string, tenantId: string) => boolean;
  private readonly spend: SpendPolicy;
  private readonly retry: RetryOptions;
  private readonly now: () => number;
  private readonly sleep: Sleep;
  private readonly random: () => number;

  constructor(options: RouterOptions) {
    const ids = new Set<string>();
    for (const c of options.connectors) {
      if (ids.has(c.id)) throw new Error(`Duplicate connector id ${c.id}`);
      ids.add(c.id);
    }
    this.connectors = options.connectors;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? realSleep;
    this.random = options.random ?? Math.random;
    this.breakers = options.breakers ?? new CircuitBreakers(undefined, this.now);
    this.limiters = options.limiters ?? new RateLimiters(undefined, this.now, this.sleep);
    this.budgets = options.budgets ?? new BudgetTracker(this.now);
    this.quotas = options.quotas ?? new QuotaTracker(this.now);
    this.store = options.store ?? new InMemoryRouterStore(this.now);
    this.isEnabled = options.isEnabled ?? (() => true);
    this.spend = options.spend ?? ZERO_SPEND;
    this.retry = { ...DEFAULT_RETRY, ...options.retry };
    for (const c of this.connectors) if (c.quotaLimits) this.quotas.setLimits(c.id, c.quotaLimits);
  }

  /** Steps 1 to 4 of routing: filter, then rank. Makes no provider calls. */
  async plan(job: CollectionJob): Promise<RoutePlan> {
    const excluded: RoutePlan['excluded'] = [];
    const tenantBudget = this.budgets.level(tenantScope(job.tenantId));
    const eligible: { connector: Connector; estimate: Money }[] = [];

    // 1. Connectors that serve the job's source and capability.
    for (const connector of this.connectors) {
      if (connector.source !== job.source || !connector.capabilities.includes(job.capability)) continue;
      const drop = (reason: ExclusionReason) => excluded.push({ connectorId: connector.id, reason });

      if (!this.isEnabled(connector.id, job.tenantId)) {
        drop('disabled');
        continue;
      }
      // Zero spend: nothing that costs money while PAID_SERVICES_ENABLED is false.
      if (!this.spend.paidServicesEnabled && (connector.billing === 'paid' || connector.estimateCost(job).cents > 0)) {
        this.spend.refuse(`connector ${connector.id} for a ${job.source} ${job.capability} job`);
        drop('paid_disabled');
        continue;
      }
      // 2. Policy: tier 3 is never allowed for YouTube, Google, Meta and TikTok.
      if (!isTierAllowed(connector.source, connector.tier)) {
        drop('policy');
        continue;
      }
      // 3. Open circuit, out of quota, over budget.
      if (this.breakers.for(scopeOf(connector, job)).state() === 'open') {
        drop('circuit_open');
        continue;
      }
      const estimate = connector.estimateCost(job);
      if (!this.quotas.canAfford(connector.id, estimate.quota)) {
        drop('out_of_quota');
        continue;
      }
      // At 100% of a budget only tier 1 runs. Tier 1 spend is bounded by its quota instead.
      if (connector.tier !== 1) {
        const scope = connectorScope(connector.id, job.tenantId);
        const overBudget =
          tenantBudget === 'exhausted' ||
          this.budgets.level(scope) === 'exhausted' ||
          this.budgets.wouldExceed(scope, estimate.cents) ||
          this.budgets.wouldExceed(tenantScope(job.tenantId), estimate.cents);
        if (overBudget) {
          drop('over_budget');
          continue;
        }
      }
      eligible.push({ connector, estimate });
    }

    // 4. Rank by score from the last 30 days.
    const since = this.now() - SCORE_WINDOW_MS;
    const stats = await Promise.all(eligible.map((e) => this.store.stats(e.connector.id, since)));
    const bestItemsPerRun = Math.max(0, ...stats.map((s) => (s.runs ? s.items / s.runs : 0)));
    const candidates: Candidate[] = eligible.map((e, i) => ({ ...e, score: scoreConnector(stats[i]!, bestItemsPerRun) }));
    candidates.sort(
      (a, b) =>
        b.score.total - a.score.total ||
        // Equal scores (typically: no history yet): official first, then cheapest.
        a.connector.tier - b.connector.tier ||
        a.estimate.cents - b.estimate.cents ||
        a.connector.id.localeCompare(b.connector.id),
    );
    return { candidates, excluded, tenantBudget };
  }

  /** Step 5: run the best one; on failure retry with backoff, then move to the next. */
  async run(job: CollectionJob, options: RunOptions): Promise<RunResult> {
    const plan = await this.plan(job);
    const attempts: Attempt[] = [];
    let cost: Money = NO_COST;

    for (const { connector } of plan.candidates) {
      const breaker = this.breakers.for(scopeOf(connector, job));
      const limiter = this.limiters.for(scopeOf(connector, job));
      const cursor = await options.cursorFor?.(connector.id);

      for (let attempt = 1; attempt <= this.retry.maxAttempts; attempt++) {
        if (options.signal?.aborted) return { ok: false, items: 0, cost, attempts, plan };
        // Re-checked on every attempt: the circuit may have opened, or be half-open with
        // its single test call already out.
        if (!breaker.tryAcquire()) break;
        await limiter.acquire();

        const started = this.now();
        let items = 0;
        let attemptCents = 0;
        let newest: RawItem | undefined;
        const onUsage = (used: Money) => {
          cost = addMoney(cost, used);
          attemptCents += used.cents;
          this.quotas.consume(connector.id, used.quota);
          this.budgets.spend(connectorScope(connector.id, job.tenantId), used.cents);
          this.budgets.spend(tenantScope(job.tenantId), used.cents);
        };
        const record = (ok: boolean, error?: ConnectorError) => {
          const latencyMs = this.now() - started;
          attempts.push({
            connectorId: connector.id,
            ok,
            items,
            latencyMs,
            ...(error && { errorKind: error.kind, error: error.message }),
          });
          return this.store.recordRun({
            connectorId: connector.id,
            tenantId: job.tenantId,
            targetId: job.targetId,
            at: this.now(),
            ok,
            items,
            costCents: attemptCents,
            latencyMs,
            errorKind: error?.kind,
            error: error?.message,
          });
        };

        try {
          const ctx = options.signal ? { signal: options.signal, onUsage } : { onUsage };
          for await (const item of connector.fetch(job, cursor, ctx)) {
            await options.onItem(item, connector);
            items++;
            if (item.publishedAt && (!newest?.publishedAt || item.publishedAt > newest.publishedAt)) newest = item;
            if (items >= job.maxItems) break;
          }
        } catch (err) {
          const error = toConnectorError(err);
          if (error.kind === 'aborted') {
            // Our own cancellation says nothing about the connector's health.
            await record(false, error);
            return { ok: false, items: 0, cost, attempts, plan };
          }
          if (error.kind === 'paid_disabled') {
            // The connector refused to spend. Not a fault of the provider: no retry, next candidate.
            await record(false, error);
            break;
          }
          breaker.onFailure();
          if (error.throttles) limiter.penalize();
          if (error.kind === 'quota_exhausted') {
            this.quotas.markExhausted(connector.id, (connector.quotaLimits ?? []).map((l) => l.bucket));
          }
          await record(false, error);
          if (!error.retryable || attempt === this.retry.maxAttempts) break;
          const backoff = Math.min(this.retry.maxDelayMs, this.retry.baseDelayMs * 2 ** (attempt - 1));
          await this.sleep(backoff * (0.5 + this.random() / 2));
          continue;
        }

        breaker.onSuccess();
        limiter.onSuccess();
        await record(true);
        const nextCursor: Cursor | undefined = newest?.publishedAt
          ? { lastSeenId: newest.externalId, lastSeenAt: newest.publishedAt }
          : cursor;
        return { ok: true, connectorId: connector.id, items, cost, nextCursor, attempts, plan };
      }
    }
    return { ok: false, items: 0, cost, attempts, plan };
  }
}
