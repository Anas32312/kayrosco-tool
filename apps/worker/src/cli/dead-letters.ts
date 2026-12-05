/**
 * Dead-letter queue from the command line.
 *
 *   node dist/cli/dead-letters.js list   <ingest|enrich|collect>
 *   node dist/cli/dead-letters.js replay <ingest|enrich|collect> [jobId]
 */
import { loadRootEnv } from '@hub/db';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { listDeadLetters, replayDeadLetters } from '../pipeline/replay.js';
import { QUEUES } from '../queue.js';

async function main(): Promise<void> {
  loadRootEnv();
  const [action, name, jobId] = process.argv.slice(2);
  const queueName = name === 'ingest' || name === 'enrich' || name === 'collect' ? QUEUES[name] : undefined;
  if ((action !== 'list' && action !== 'replay') || !queueName) {
    console.error('usage: dead-letters <list|replay> <ingest|enrich|collect> [jobId]');
    process.exit(2);
  }
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) throw new Error('REDIS_URL is not set');
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
  const queue = new Queue(queueName, { connection: redis });
  try {
    if (action === 'list') {
      for (const job of await listDeadLetters(queue, 200)) console.log(JSON.stringify(job));
    } else {
      console.log(`replayed ${await replayDeadLetters(queue, jobId ? { jobId } : {})} job(s) on ${queueName}`);
    }
  } finally {
    await queue.close();
    await redis.quit();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
