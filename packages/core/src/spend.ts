/**
 * The zero-spend switch. PAID_SERVICES_ENABLED is false unless someone sets it to true,
 * and while it is false every code path that would cost money must call `check()` first,
 * which logs a clear message and throws.
 */
export class PaidServiceRefusedError extends Error {
  constructor(readonly what: string) {
    super(`Refused: ${what} would cost money and PAID_SERVICES_ENABLED is false`);
    this.name = 'PaidServiceRefusedError';
  }
}

export interface SpendPolicy {
  readonly paidServicesEnabled: boolean;
  /** Throws PaidServiceRefusedError (after logging) when paid services are off. */
  check(what: string): void;
  /** Logs the refusal without throwing, for callers that skip instead of failing. */
  refuse(what: string): void;
}

export type SpendLog = (message: string) => void;

export function createSpendPolicy(options: { paidServicesEnabled: boolean; log?: SpendLog }): SpendPolicy {
  const log = options.log ?? ((message: string) => console.warn(message));
  const refuse = (what: string) => log(`PAID_SERVICES_ENABLED is false: refused ${what}. Nothing was called and nothing was spent.`);
  return {
    paidServicesEnabled: options.paidServicesEnabled,
    refuse: (what) => {
      if (!options.paidServicesEnabled) refuse(what);
    },
    check: (what) => {
      if (options.paidServicesEnabled) return;
      refuse(what);
      throw new PaidServiceRefusedError(what);
    },
  };
}

/** Only the exact values "true" and "1" switch paid services on. Anything else, or nothing, is off. */
export function paidServicesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const value = env.PAID_SERVICES_ENABLED?.trim().toLowerCase();
  return value === 'true' || value === '1';
}

/** The default everywhere a policy is not passed in: refuse. */
export const ZERO_SPEND: SpendPolicy = createSpendPolicy({ paidServicesEnabled: false });
