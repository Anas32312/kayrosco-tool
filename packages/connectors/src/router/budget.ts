export interface BudgetCaps {
  dailyCents?: number | undefined;
  monthlyCents?: number | undefined;
}

export type BudgetLevel = 'ok' | 'warn' | 'exhausted';

export const BUDGET_WARN_RATIO = 0.8;

export const connectorScope = (connectorId: string, tenantId: string) => `connector:${tenantId}:${connectorId}`;
export const tenantScope = (tenantId: string) => `tenant:${tenantId}`;

const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * Daily and monthly money caps per connector and per tenant (UTC days and months).
 * At 80% the level is "warn" (the panel alerts); at 100% it is "exhausted" and the
 * router runs tier 1 only.
 */
export class BudgetTracker {
  private readonly caps = new Map<string, BudgetCaps>();
  /** scope -> day (YYYY-MM-DD) -> cents */
  private readonly spent = new Map<string, Map<string, number>>();

  constructor(private readonly now: () => number = Date.now) {}

  setCaps(scope: string, caps: BudgetCaps): void {
    this.caps.set(scope, caps);
  }

  spend(scope: string, cents: number): void {
    if (cents <= 0) return;
    const today = dayKey(this.now());
    let days = this.spent.get(scope);
    if (!days) this.spent.set(scope, (days = new Map()));
    days.set(today, (days.get(today) ?? 0) + cents);
    // Only the current month matters.
    for (const day of days.keys()) if (day.slice(0, 7) !== today.slice(0, 7)) days.delete(day);
  }

  /** Load spend already recorded elsewhere (the database), replacing what is held for the scope. */
  setUsage(scope: string, usage: { dailyCents: number; monthlyCents: number }): void {
    const today = dayKey(this.now());
    const days = new Map<string, number>();
    // Earlier days of the month are kept under a pseudo-day in the same month.
    const earlier = Math.max(0, usage.monthlyCents - usage.dailyCents);
    if (earlier > 0) days.set(today.slice(0, 7) + '-00', earlier);
    if (usage.dailyCents > 0) days.set(today, usage.dailyCents);
    this.spent.set(scope, days);
  }

  usage(scope: string): { dailyCents: number; monthlyCents: number } {
    const today = dayKey(this.now());
    const days = this.spent.get(scope);
    let monthlyCents = 0;
    for (const [day, cents] of days ?? []) if (day.slice(0, 7) === today.slice(0, 7)) monthlyCents += cents;
    return { dailyCents: days?.get(today) ?? 0, monthlyCents };
  }

  /** Highest ratio of spend (plus `extraCents`) to either cap; 0 when there are no caps. */
  private ratio(scope: string, extraCents: number): number {
    const caps = this.caps.get(scope);
    if (!caps) return 0;
    const { dailyCents, monthlyCents } = this.usage(scope);
    const of = (used: number, cap: number | undefined) => (cap === undefined ? 0 : cap <= 0 ? Infinity : used / cap);
    return Math.max(of(dailyCents + extraCents, caps.dailyCents), of(monthlyCents + extraCents, caps.monthlyCents));
  }

  level(scope: string): BudgetLevel {
    const ratio = this.ratio(scope, 0);
    return ratio >= 1 ? 'exhausted' : ratio >= BUDGET_WARN_RATIO ? 'warn' : 'ok';
  }

  /** Would spending `cents` more take this scope past a cap? */
  wouldExceed(scope: string, cents: number): boolean {
    return cents > 0 && this.ratio(scope, cents) > 1;
  }
}
