import { createSpendPolicy, type EmbedJobPayload, type EmbedJobResult } from '@hub/core';
import { createDb, loadRootEnv } from '@hub/db';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { pino } from 'pino';
import { createPlaywrightRenderer } from './browser.js';
import { processCollectJob } from './collect.js';
import { createEmbedder, processEmbedJob } from './pipeline/embeddings.js';
import { processEnrichJob } from './pipeline/enrich.js';
import { createEnrichmentProvider } from './pipeline/enrichment.js';
import { processIngestJob } from './pipeline/ingest.js';
import { S3RawStore } from './pipeline/raw-store.js';
import { loadConfig } from './config.js';
import { mailerFromEnv } from '@hub/mail';
import { runAlertTick } from './alerts.js';
import { runEngagementTick } from './engagement.js';
import { runPurgeTick } from './purge.js';
import { runPlaceIdRefreshTick, type PlaceIdRefresher } from './place-ids.js';
import { runWebhookTick } from './webhooks.js';
import { Metrics } from './metrics.js';
import { BullJobQueue, QUEUES, type CollectPayload, type EnrichPayload, type IngestPayload } from './queue.js';
import { buildRegistry } from './registry.js';
import { RedisSharedStore, RedisStateStorage, RouterSync, createSharedState, loadState, saveState } from './router-state.js';
import { runSchedulerTick } from './scheduler.js';

async function main(): Promise<void> {
  loadRootEnv();
  const config = loadConfig();
  const log = pino({ level: config.LOG_LEVEL });
  // E-mail alerts: off until SMTP_HOST is set. Half-filled settings stop the worker with a clear message.
  const mail = mailerFromEnv();
  log.info(mail ? 'e-mail alerts: on (SMTP)' : 'e-mail alerts: off (SMTP_HOST is not set)');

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
  // Several worker processes may run side by side: quota, pacing, circuits and rates are shared through Redis.
  const sync = new RouterSync(shared, new RedisSharedStore(redis));
  await sync.pull();

  const metrics = new Metrics({ defaults: true });
  const metricsServer = config.WORKER_METRICS_PORT ? await metrics.serve(config.WORKER_METRICS_PORT, config.WORKER_METRICS_HOST) : undefined;

  const schedulerQueue = new Queue(QUEUES.scheduler, connection);
  const collectQueue = new Queue(QUEUES.collect, connection);
  const ingestQueue = new Queue(QUEUES.ingest, connection);
  const engagementQueue = new Queue(QUEUES.engagement, connection);
  const enrichQueue = new Queue(QUEUES.enrich, connection);
  const webhookQueue = new Queue(QUEUES.webhooks, connection);
  const alertQueue = new Queue(QUEUES.alerts, connection);
  const purgeQueue = new Queue(QUEUES.purge, connection);
  const queue = new BullJobQueue(collectQueue, ingestQueue, enrichQueue);

  const raw = new S3RawStore({ endpoint: config.S3_ENDPOINT, region: config.S3_REGION, bucket: config.S3_BUCKET, accessKeyId: config.S3_ACCESS_KEY, secretAccessKey: config.S3_SECRET_KEY });
  await raw.ensureBucket();
  const provider = await createEnrichmentProvider(config, spend);
  const embedder = createEmbedder(config);
  log.info({ enrichment: provider.model, billing: provider.billing, embeddings: embedder?.model ?? 'off' }, 'pipeline ready');

  // The scheduler looks for due targets every minute; engagement is checked every 15.
  await schedulerQueue.upsertJobScheduler('tick', { every: 60_000 }, { name: 'tick', opts: { removeOnComplete: 100, removeOnFail: 500 } });
  await engagementQueue.upsertJobScheduler('tick', { every: 15 * 60_000 }, { name: 'tick', opts: { removeOnComplete: 100, removeOnFail: 500 } });

  const tick = { name: 'tick', opts: { removeOnComplete: 50, removeOnFail: 200 } };
  await webhookQueue.upsertJobScheduler('tick', { every: 30_000 }, tick);
  await alertQueue.upsertJobScheduler('tick', { every: 5 * 60_000 }, tick);
  await purgeQueue.upsertJobScheduler('tick', { every: 15 * 60_000 }, tick);
  // Once a day: confirm Google place IDs that are nearly a year old. Does nothing while Google is off.
  const placeIdQueue = new Queue(QUEUES.placeIds, connection);
  await placeIdQueue.upsertJobScheduler('tick', { every: 24 * 3_600_000 }, tick);
  const google = registry.connectors.find((c) => c.id === 'google_places.api') as (PlaceIdRefresher & { id: string }) | undefined;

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
          { db, queue, raw, connectors: registry.connectors, shared, storage, sync, metrics, spend, now: Date.now, maxItems: config.COLLECT_MAX_ITEMS, enableNewConnectors: config.CONNECTORS_ENABLE_NEW },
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
    new Worker<IngestPayload>(
      QUEUES.ingest,
      async (job) => {
        const outcome = await processIngestJob({ db, raw, queue, now: Date.now }, job.data);
        metrics.pipeline('ingest', outcome.status === 'skipped' ? `skipped_${outcome.reason}` : outcome.status);
        log.debug({ source: job.data.source, externalId: job.data.externalId, outcome }, 'ingest job');
        return outcome;
      },
      { ...connection, concurrency: config.INGEST_CONCURRENCY },
    ),
    new Worker<EnrichPayload>(
      QUEUES.enrich,
      async (job) => {
        const outcome = await processEnrichJob({ db, raw, provider, embedder, now: Date.now }, job.data);
        metrics.pipeline('enrich', outcome.status === 'skipped' ? `skipped_${outcome.reason}` : outcome.status);
        log.debug({ ...job.data, outcome }, 'enrich job');
        return outcome;
      },
      { ...connection, concurrency: config.ENRICH_CONCURRENCY },
    ),
    new Worker(
      QUEUES.placeIds,
      async () => {
        const result = await runPlaceIdRefreshTick({ db, refresher: google && typeof google.refreshPlaceId === 'function' ? google : undefined, now: Date.now });
        if (result.checked || result.failed || result.stopped) log.info(result, 'google place id check');
        return result;
      },
      { ...connection, concurrency: 1 },
    ),
    new Worker<EmbedJobPayload, EmbedJobResult>(QUEUES.embed, (job) => processEmbedJob(embedder, job.data), { ...connection, concurrency: 2 }),
    new Worker(
      QUEUES.engagement,
      async () => {
        await sync.pull();
        const result = await runEngagementTick({ db, connectors: registry.connectors, shared, metrics, spend, now: Date.now });
        // The refresh spends shared quota too.
        await saveState(shared, storage);
        await sync.push();
        if (result.refreshed || result.missing || result.deferred) log.info(result, 'engagement tick');
        return result;
      },
      { ...connection, concurrency: 1 },
    ),
    new Worker(
      QUEUES.webhooks,
      async () => {
        const result = await runWebhookTick({ db, now: Date.now, allowPrivate: config.WEBHOOK_ALLOW_PRIVATE && process.env.NODE_ENV !== 'production' });
        if (result.delivered || result.retrying || result.failed) log.info(result, 'webhook tick');
        return result;
      },
      { ...connection, concurrency: 1 },
    ),
    new Worker(
      QUEUES.alerts,
      async () => {
        const result = await runAlertTick({ db, now: Date.now, mail });
        if (result.sent) log.info(result, 'alert tick');
        return result;
      },
      { ...connection, concurrency: 1 },
    ),
    new Worker(
      QUEUES.purge,
      async () => {
        const result = await runPurgeTick({ db, raw });
        if (result.purged || result.failed) log.info(result, 'purge tick');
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
    await Promise.all([schedulerQueue.close(), collectQueue.close(), ingestQueue.close(), enrichQueue.close(), engagementQueue.close(), webhookQueue.close(), alertQueue.close(), purgeQueue.close(), placeIdQueue.close()]);
    raw.close();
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
