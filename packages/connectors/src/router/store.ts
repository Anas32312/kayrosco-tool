import type { ConnectorErrorKind } from '../errors.js';
import { EMPTY_STATS, SCORE_WINDOW_MS, type ConnectorStats } from './scoring.js';

export interface RunRecord {
  connectorId: string;
  tenantId: string;
  targetId?: string | undefined;
  /** Epoch ms the run finished. */
  at: number;
  ok: boolean;
  items: number;
  costCents: number;
  latencyMs: number;
  errorKind?: ConnectorErrorKind | undefined;
  error?: string | undefined;
}

/** Feedback from the pipeline once it has judged items a connector delivered. */
export interface QualityRecord {
  connectorId: string;
  at: number;
  useful: boolean;
  /** 0..1 */
  quality: number;
}

/**
 * Where the router keeps what it learns. The in-memory version below serves tests and a
 * single process; the worker (M3) provides one backed by collection_runs.
 */
export interface RouterStore {
  recordRun(run: RunRecord): void | Promise<void>;
  recordQuality(record: QualityRecord): void | Promise<void>;
  stats(connectorId: string, sinceMs: number): ConnectorStats | Promise<ConnectorStats>;
}

export class InMemoryRouterStore implements RouterStore {
  readonly runs: RunRecord[] = [];
  private readonly quality: QualityRecord[] = [];

  constructor(private readonly now: () => number = Date.now) {}

  recordRun(run: RunRecord): void {
    this.runs.push(run);
    this.prune();
  }

  recordQuality(record: QualityRecord): void {
    this.quality.push(record);
  }

  stats(connectorId: string, sinceMs: number): ConnectorStats {
    const s = { ...EMPTY_STATS };
    for (const r of this.runs) {
      if (r.connectorId !== connectorId || r.at < sinceMs) continue;
      s.runs++;
      if (r.ok) s.successes++;
      s.items += r.items;
      s.costCents += r.costCents;
      s.latencyMsTotal += r.latencyMs;
    }
    for (const q of this.quality) {
      if (q.connectorId !== connectorId || q.at < sinceMs) continue;
      s.judgedItems++;
      if (q.useful) s.usefulItems++;
      s.qualitySum += q.quality;
    }
    return s;
  }

  private prune(): void {
    const cutoff = this.now() - SCORE_WINDOW_MS;
    while (this.runs.length && this.runs[0]!.at < cutoff) this.runs.shift();
    while (this.quality.length && this.quality[0]!.at < cutoff) this.quality.shift();
  }
}
