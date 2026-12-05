import { createSpendPolicy } from '@hub/core';
import { createDb, loadRootEnv } from '@hub/db';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { pino } from 'pino';
import { createPlaywrightRenderer } from './browser.js';
import { processCollectJob } from './collect.js';
import { loadConfig } from './config.js';
import { runEngagementTick } from './engagement.js';
import { Metrics } from './metrics.js';
import { BullJobQueue, QUEUES, type CollectPayload } from './queue.js';
import { buildRegistry } from './registry.js';
import { RedisStateStorage, createSharedState, loadState, saveState } from './router-state.js';
import { runSchedulerTick } from './scheduler.js';

async function main(): Promise<void> {
  loadRootEnv();
  const config = loadConfig();
  const log = pino({ level: config.LOG_LEVEL });

  const { db, close: closeDb } = createDb(config.DATABASE_URL);
  // BullMQ needs maxRetriesPerRequest: null on the connections its workers block on.
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  const connection = { connection: redis };

  const spend = createSpendPolicy({ paidServicesEnabled: config.PAID_SERVICES_ENABLED, log: (message) => log.warn({ paidServicesEnabled: false }, message) });
  if (!spend.paidServicesEnabled) log.info('PAID_SERVICES_ENABLED is false: zero-spend mode, only free sources run');
  else log.warn('PAID_SERVICES_ENABLED is true: paid connectors may run and spend money');

  const shared = createSharedState();
  const renderer = config.WEB_BROWSER_ENABLED ? await createPlaywrightRenderer() : undefined;
  const registry = buildRegistry(config, { spend, quotas: shared.quotas, ...(renderer && { renderer }) });
  log.info({ connectors: registry.connectors.map((c) => c.id), missing: registry.missing }, 'connectors ready');

  const storage = new RedisStateStorage(redis);
  if (await loadState(shared, storage)) log.info('router state restored');

  const metrics = new Metrics({ defaults: true });
  const metricsServer = config.WORKER_METRICS_PORT ? await metrics.serve(config.WORKER_METRICS_PORT) : undefined;

  const schedulerQueue = new Queue(QUEUES.scheduler, connection);
  const collectQueue = new Queue(QUEUES.collect, connection);
  const ingestQueue = new Queue(QUEUES.ingest, connection);
  const engagementQueue = new Queue(QUEUES.engagement, connection);
  const queue = new BullJobQueue(collectQueue, ingestQueue);

  // The scheduler looks for due targets every minute; engagement is checked every 15.
  await schedulerQueue.upsertJobScheduler('tick', { every: 60_000 }, { name: 'tick', opts: { removeOnComplete: 100, removeOnFail: 500 } });
  await engagementQueue.upsertJobScheduler('tick', { every: 15 * 60_000 }, { name: 'tick', opts: { removeOnComplete: 100, removeOnFail: 500 } });

  const workers = [
    new Worker(
      QUEUES.scheduler,
      async () => {
        const result = await runSchedulerTick({ db, queue, now: () => new Date(), random: Math.random });
        metrics.enqueued(result.enqueued);
        if (result.enqueued) log.info(result, 'scheduler tick');
        return result;
      },
      { ...connection, concurrency: 1 },
    ),
    new Worker<CollectPayload>(
      QUEUES.collect,
      async (job) => {
        const outcome = await processCollectJob(
          { db, queue, connectors: registry.connectors, shared, storage, metrics, spend, now: Date.now, maxItems: config.COLLECT_MAX_ITEMS, enableNewConnectors: config.CONNECTORS_ENABLE_NEW },
          job.data,
        );
        log.info({ ...job.data, outcome }, 'collect job');
        if (outcome.status !== 'skipped' && outcome.tenantBudget !== 'ok') {
          log.warn({ tenantId: job.data.tenantId, level: outcome.tenantBudget }, 'tenant budget');
        }
        return outcome;
      },
      { ...connection, concurrency: config.COLLECT_CONCURRENCY },
    ),
    new Worker(
      QUEUES.engagement,
      async () => {
        const result = await runEngagementTick({ db, connectors: registry.connectors, shared, metrics, spend, now: Date.now });
        // The refresh spends shared quota too.
        await saveState(shared, storage);
        if (result.refreshed || result.missing || result.deferred) log.info(result, 'engagement tick');
        return result;
      },
      { ...connection, concurrency: 1 },
    ),
  ];
  for (const worker of workers) worker.on('failed', (job, err) => log.error({ queue: worker.name, jobId: job?.id, err: err.message }, 'job failed'));

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info({ signal }, 'shutting down');
    await Promise.all(workers.map((w) => w.close()));
    await Promise.all([schedulerQueue.close(), collectQueue.close(), ingestQueue.close(), engagementQueue.close()]);
    await renderer?.close();
    metricsServer?.close();
    await closeDb();
    await redis.quit();
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  log.info('worker started');
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
