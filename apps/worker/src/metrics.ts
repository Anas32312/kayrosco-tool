import { createServer, type Server } from 'node:http';
import { Counter, Gauge, Registry, collectDefaultMetrics } from 'prom-client';

/** Prometheus metrics per connector: runs, items, errors, cost. */
export class Metrics {
  readonly registry = new Registry();
  private readonly runs = new Counter({ name: 'hub_connector_runs_total', help: 'Connector calls by outcome', labelNames: ['connector', 'status'], registers: [this.registry] });
  private readonly items = new Counter({ name: 'hub_connector_items_total', help: 'Items delivered by connector', labelNames: ['connector'], registers: [this.registry] });
  private readonly errors = new Counter({ name: 'hub_connector_errors_total', help: 'Connector errors by kind', labelNames: ['connector', 'kind'], registers: [this.registry] });
  private readonly cost = new Counter({ name: 'hub_connector_cost_cents_total', help: 'Money spent per connector, in cents', labelNames: ['connector'], registers: [this.registry] });
  private readonly jobs = new Counter({ name: 'hub_collect_jobs_total', help: 'Collection jobs by outcome', labelNames: ['status'], registers: [this.registry] });
  private readonly scheduled = new Counter({ name: 'hub_scheduler_enqueued_total', help: 'Jobs queued by the scheduler', registers: [this.registry] });
  private readonly engagement = new Counter({ name: 'hub_engagement_refreshed_total', help: 'Items whose engagement was re-read', labelNames: ['outcome'], registers: [this.registry] });
  private readonly pipelineJobs = new Counter({ name: 'hub_pipeline_jobs_total', help: 'Pipeline jobs by step and outcome', labelNames: ['step', 'outcome'], registers: [this.registry] });
  private readonly budget = new Gauge({ name: 'hub_tenant_budget_level', help: 'Tenant budget: 0 ok, 1 warn (80%), 2 exhausted', labelNames: ['tenant'], registers: [this.registry] });

  constructor(options: { defaults?: boolean } = {}) {
    if (options.defaults) collectDefaultMetrics({ register: this.registry });
  }

  attempt(connector: string, ok: boolean, items: number, costCents: number, errorKind?: string): void {
    this.runs.inc({ connector, status: ok ? 'success' : 'failure' });
    if (items) this.items.inc({ connector }, items);
    if (costCents > 0) this.cost.inc({ connector }, costCents);
    if (!ok) this.errors.inc({ connector, kind: errorKind ?? 'unknown' });
  }

  job(status: string): void {
    this.jobs.inc({ status });
  }

  enqueued(n: number): void {
    if (n) this.scheduled.inc(n);
  }

  engagementRefreshed(refreshed: number, missing: number): void {
    if (refreshed) this.engagement.inc({ outcome: 'refreshed' }, refreshed);
    if (missing) this.engagement.inc({ outcome: 'missing' }, missing);
  }

  pipeline(step: 'ingest' | 'enrich', outcome: string): void {
    this.pipelineJobs.inc({ step, outcome });
  }

  budgetLevel(tenant: string, level: 'ok' | 'warn' | 'exhausted'): void {
    this.budget.set({ tenant }, level === 'ok' ? 0 : level === 'warn' ? 1 : 2);
  }

  /** Serves GET /metrics. Port 0 picks a free port. */
  /** Listens on this machine only unless told otherwise: the numbers include tenant ids and spend. */
  serve(port: number, host = '127.0.0.1'): Promise<Server> {
    const server = createServer((req, res) => {
      if (req.url !== '/metrics') {
        res.writeHead(404).end();
        return;
      }
      this.registry
        .metrics()
        .then((body) => res.writeHead(200, { 'Content-Type': this.registry.contentType }).end(body))
        .catch(() => res.writeHead(500).end());
    });
    return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
  }
}
