import type { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';
import type { AppConfig } from './config.js';

/**
 * Settings every instance of the API gets, in production and in tests alike.
 *
 * Client address: X-Forwarded-For is believed only when the request comes from an address
 * listed in TRUSTED_PROXIES (the panel, a reverse proxy). Otherwise anyone could write
 * their own address into the audit log and dodge the login throttle by changing a header.
 */
export function harden(app: NestExpressApplication, config: Pick<AppConfig, 'trustedProxies'>): void {
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustedProxies.length ? config.trustedProxies : false);
  app.use((_req: Request, res: Response, next: NextFunction) => {
    // The API answers with JSON only; nothing it sends should be framed, sniffed or run.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
    next();
  });
}
