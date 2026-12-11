import { z } from 'zod';

const flag = z
  .enum(['true', 'false', '1', '0', ''])
  .default('false')
  .transform((v) => v === 'true' || v === '1');
const optional = z
  .string()
  .optional()
  .transform((v) => (v ? v : undefined));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  WORKER_METRICS_PORT: z.coerce.number().int().min(0).default(9464),
  /** Where /metrics listens. Default: this machine only. Set 0.0.0.0 only on a private network (e.g. for Prometheus in another container). */
  WORKER_METRICS_HOST: z.string().default('127.0.0.1'),
  COLLECT_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
  /** Items asked for per collection run. */
  COLLECT_MAX_ITEMS: z.coerce.number().int().min(1).max(1000).default(50),
  /** New connectors start switched on. Leave false in production: the operator enables each from the panel. */
  CONNECTORS_ENABLE_NEW: flag,

  /**
   * Zero-spend switch. While false, nothing that costs money is registered, selected or
   * called, whatever else is configured.
   */
  PAID_SERVICES_ENABLED: flag,
  /** Development only: webhooks may use http and private addresses. Ignored when NODE_ENV=production. */
  WEBHOOK_ALLOW_PRIVATE: flag,
  /** Paid connectors need their own flag as well as PAID_SERVICES_ENABLED. Both default to off. */
  APIFY_ENABLED: flag,
  GOOGLE_PLACES_ENABLED: flag,
  /** Our own daily ceilings for YouTube. Values above the free allocation are clamped to it. */
  YOUTUBE_DAILY_SEARCH_CALLS: z.coerce.number().int().min(0).max(100).default(100),
  YOUTUBE_DAILY_UNITS: z.coerce.number().int().min(0).max(10_000).default(10_000),

  YOUTUBE_API_KEY: optional,
  GOOGLE_PLACES_API_KEY: optional,
  APIFY_TOKEN: optional,
  APIFY_TIKTOK_ACTOR: optional,
  APIFY_TIKTOK_USD_PER_1000: z.coerce.number().positive().optional(),
  /** Object storage for raw payloads (any S3-compatible service; local in docker-compose). */
  S3_ENDPOINT: z.string().min(1).default('http://127.0.0.1:9000'),
  S3_REGION: z.string().min(1).default('us-east-1'),
  S3_BUCKET: z.string().min(1).default('hub-raw'),
  S3_ACCESS_KEY: z.string().min(1),
  S3_SECRET_KEY: z.string().min(1),
  INGEST_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
  /** Local embedding models use every core for one text; keep this low. */
  ENRICH_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(1),

  /**
   * The one switch for the AI step. "fake": deterministic local rules, free (default).
   * "anthropic": the Claude API, which also needs PAID_SERVICES_ENABLED=true.
   */
  ENRICHMENT_PROVIDER: z.enum(['fake', 'anthropic']).default('fake'),
  ANTHROPIC_API_KEY: optional,
  ANTHROPIC_MODEL: z.string().min(1).default('claude-opus-5-5'),
  ANTHROPIC_EFFORT: z.enum(['low', 'medium', 'high']).default('low'),

  /** "local": open-source multilingual-e5-large on this machine. "hash": no model. "off". */
  EMBEDDINGS_PROVIDER: z.enum(['local', 'hash', 'off']).default('local'),
  EMBEDDINGS_MODEL: optional,
  EMBEDDINGS_DTYPE: z.enum(['q8', 'fp32', 'fp16']).default('q8'),
  EMBEDDINGS_CACHE_DIR: optional,

  /** "BotName/1.0 (+https://your-site/bot; contact@your-site)". Web connectors stay off without it. */
  CRAWLER_USER_AGENT: optional,
  /** Start Chromium for web.playwright. Needs `npx playwright install chromium`. */
  WEB_BROWSER_ENABLED: flag,
});

export type WorkerConfig = z.output<typeof schema>;

/** All credentials come from the environment. Errors name the variable, never its value. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  // "NAME=" in an env file means "not set": the default applies.
  const parsed = schema.safeParse(Object.fromEntries(Object.entries(env).filter(([, value]) => value !== '')));
  if (!parsed.success) {
    throw new Error(`Invalid configuration: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  const v = parsed.data;
  // The passwords in docker-compose.yml's fallbacks are public: they are for development only.
  if (v.NODE_ENV === 'production') {
    if (v.DATABASE_URL.includes('hub_app_dev_password')) throw new Error('Invalid configuration: DATABASE_URL still has the development password (set APP_DB_PASSWORD)');
    if (v.S3_SECRET_KEY === 'hub_dev_s3_secret') throw new Error('Invalid configuration: S3_SECRET_KEY still has the development value');
  }
  return v;
}
