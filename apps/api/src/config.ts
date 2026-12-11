import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_TTL: z.string().regex(/^\d+[smhd]$/, 'JWT_TTL looks like 15m, 8h or 7d').default('8h'),
  API_PORT: z.coerce.number().int().positive().default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** Needed for "Run now": the API adds jobs to the worker's queue. */
  REDIS_URL: z.string().min(1).optional(),
  /** Zero-spend switch, the same variable the worker reads. Only "true" or "1" turn it on. */
  PAID_SERVICES_ENABLED: z.string().optional(),
  /** Development only: allow http:// and local addresses for webhooks. */
  WEBHOOK_ALLOW_PRIVATE: z.string().optional(),
  /** Only to tell the panel whether Telegram alerts can be sent. The worker sends them. */
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  /**
   * Addresses allowed to say who the real client is (X-Forwarded-For): the panel and any
   * reverse proxy in front of the API. Comma-separated addresses, ranges (10.0.0.0/8) or
   * the words loopback, linklocal, uniquelocal. Empty: the header is ignored.
   */
  TRUSTED_PROXIES: z.string().optional(),
  /** E-mail alerts: off until SMTP_HOST is set. Read by @hub/mail; the password never enters this object. */
  SMTP_HOST: z.string().optional(),
});

export interface AppConfig {
  env: 'development' | 'test' | 'production';
  databaseUrl: string;
  jwtSecret: string;
  jwtTtl: string;
  port: number;
  logLevel: string;
  redisUrl: string | undefined;
  paidServicesEnabled: boolean;
  allowPrivateWebhooks: boolean;
  telegramConfigured: boolean;
  trustedProxies: string[];
  emailConfigured: boolean;
}

export const APP_CONFIG = Symbol('APP_CONFIG');

/** All secrets come from the environment. Fails fast, naming what is wrong but never the value. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  // "NAME=" in an env file means "not set".
  const parsed = schema.safeParse(Object.fromEntries(Object.entries(env).filter(([, value]) => value !== '')));
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${problems}`);
  }
  const v = parsed.data;
  if (v.NODE_ENV === 'production' && v.JWT_SECRET.startsWith('dev-only')) {
    throw new Error('Invalid configuration: JWT_SECRET is the development placeholder');
  }
  if (v.NODE_ENV === 'production' && v.DATABASE_URL.includes('hub_app_dev_password')) {
    throw new Error('Invalid configuration: DATABASE_URL still has the development password (set APP_DB_PASSWORD)');
  }
  return {
    env: v.NODE_ENV,
    databaseUrl: v.DATABASE_URL,
    jwtSecret: v.JWT_SECRET,
    jwtTtl: v.JWT_TTL,
    port: v.API_PORT,
    logLevel: v.LOG_LEVEL,
    redisUrl: v.REDIS_URL,
    paidServicesEnabled: v.PAID_SERVICES_ENABLED === 'true' || v.PAID_SERVICES_ENABLED === '1',
    allowPrivateWebhooks: v.WEBHOOK_ALLOW_PRIVATE === 'true' && v.NODE_ENV !== 'production',
    telegramConfigured: Boolean(v.TELEGRAM_BOT_TOKEN),
    emailConfigured: Boolean(v.SMTP_HOST?.trim()),
    trustedProxies: (v.TRUSTED_PROXIES ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  };
}
