/** What the router learned about one connector over the scoring window (30 days). */
export interface ConnectorStats {
  runs: number;
  successes: number;
  /** Items delivered. */
  items: number;
  /** Items the pipeline later judged, and how many of those were useful. */
  judgedItems: number;
  usefulItems: number;
  /** Sum of quality scores (0..1) over judged items. */
  qualitySum: number;
  costCents: number;
  latencyMsTotal: number;
}

export const EMPTY_STATS: ConnectorStats = {
  runs: 0,
  successes: 0,
  items: 0,
  judgedItems: 0,
  usefulItems: 0,
  qualitySum: 0,
  costCents: 0,
  latencyMsTotal: 0,
};

export const SCORE_WINDOW_MS = 30 * 24 * 60 * 60_000;

export const SCORE_WEIGHTS = { success: 0.35, yield: 0.2, quality: 0.2, cost: 0.15, latency: 0.1 } as const;

/** Used for every part a connector has no data for yet, so new connectors get a fair try. */
const NEUTRAL = 0.5;

export interface ScoreBreakdown {
  success: number;
  yield: number;
  quality: number;
  cost: number;
  latency: number;
  total: number;
}

/**
 * Score 0..1 from: success rate, items per run, data quality, cost per useful item and
 * latency. `bestItemsPerRun` is the highest yield among the connectors being compared,
 * so yield is relative to what the alternatives deliver.
 */
export function scoreConnector(stats: ConnectorStats, bestItemsPerRun: number): ScoreBreakdown {
  const hasRuns = stats.runs > 0;
  const success = hasRuns ? stats.successes / stats.runs : NEUTRAL;

  const itemsPerRun = hasRuns ? stats.items / stats.runs : 0;
  const yieldScore = hasRuns && bestItemsPerRun > 0 ? Math.min(1, itemsPerRun / bestItemsPerRun) : NEUTRAL;

  const quality = stats.judgedItems > 0 ? stats.qualitySum / stats.judgedItems : NEUTRAL;

  // Useful items are known only after the pipeline judged them; until then assume the
  // delivered items carry the same share of useful ones as the judged sample (or all).
  const usefulShare = stats.judgedItems > 0 ? stats.usefulItems / stats.judgedItems : 1;
  const usefulEstimate = stats.items * usefulShare;
  let cost: number = NEUTRAL;
  if (hasRuns) {
    if (stats.costCents === 0) cost = 1;
    else if (usefulEstimate <= 0) cost = 0;
    else cost = 1 / (1 + stats.costCents / usefulEstimate); // 1 cent per useful item scores 0.5
  }

  const latency = hasRuns ? 1 / (1 + stats.latencyMsTotal / stats.runs / 10_000) : NEUTRAL; // 10 s scores 0.5

  const total =
    SCORE_WEIGHTS.success * success +
    SCORE_WEIGHTS.yield * yieldScore +
    SCORE_WEIGHTS.quality * quality +
    SCORE_WEIGHTS.cost * cost +
    SCORE_WEIGHTS.latency * latency;
  return { success, yield: yieldScore, quality, cost, latency, total };
}
