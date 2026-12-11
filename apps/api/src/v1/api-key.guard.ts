import { apiKeys, eq, sql } from '@hub/db';
import { HttpException, HttpStatus, Injectable, UnauthorizedException, type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Database } from '../db/database.js';
import { hashApiKey, KEY_PREFIX } from '../integrations/integrations.service.js';
import { RateCounter } from './rate-counter.js';

export interface ApiClient {
  keyId: string;
  tenantId: string;
}
export type KeyedRequest = Request & { apiClient?: ApiClient };

type KeyRow = {
  id: string;
  tenant_id: string;
  active: boolean;
  rate_limit_per_minute: number;
};

const WINDOW_MS = 60_000;
/** Unknown keys are remembered this long, so guessing keys cannot hammer the database. Valid keys are looked up on every call, so a revoked key stops working at once. */
const UNKNOWN_CACHE_MS = 5_000;
/** last_used_at is written at most this often per key. */
const TOUCH_EVERY_MS = 60_000;
/** Requests with a missing, unknown or revoked key allowed per address per minute, before 429. */
export const BAD_KEY_LIMIT_PER_MINUTE = 30;

/**
 * Authenticates a request by API key (header X-API-Key, or Authorization: Bearer) and
 * enforces the key's own limit per minute. The count is shared through Redis, so several
 * API processes enforce one limit between them (see rate-counter.ts).
 */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  private readonly unknown = new Map<string, number>();
  private readonly touched = new Map<string, number>();

  constructor(
    private readonly database: Database,
    private readonly counter: RateCounter,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<KeyedRequest>();
    const res = ctx.switchToHttp().getResponse<Response>();
    const key = this.extract(req);
    const hash = key ? hashApiKey(key) : undefined;
    const row = hash ? await this.lookup(hash) : null;
    if (!row || !row.active) {
      // Guessing keys is slowed per address; a valid key is never affected by this.
      const bad = await this.counter.hit(`bad|${req.ip ?? 'unknown'}`, WINDOW_MS);
      if (bad.count > BAD_KEY_LIMIT_PER_MINUTE) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil(bad.resetMs / 1000))));
        throw new HttpException('Too many requests without a valid API key', HttpStatus.TOO_MANY_REQUESTS);
      }
      throw new UnauthorizedException(key ? 'Unknown or revoked API key' : 'Send your API key in the X-API-Key header');
    }

    const hit = await this.counter.hit(row.id, WINDOW_MS);
    const remaining = Math.max(0, row.rate_limit_per_minute - hit.count);
    const resetSeconds = Math.max(1, Math.ceil(hit.resetMs / 1000));
    res.setHeader('X-RateLimit-Limit', String(row.rate_limit_per_minute));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(resetSeconds));
    if (hit.count > row.rate_limit_per_minute) {
      res.setHeader('Retry-After', String(resetSeconds));
      throw new HttpException(`Rate limit of ${row.rate_limit_per_minute} requests per minute exceeded`, HttpStatus.TOO_MANY_REQUESTS);
    }

    req.apiClient = { keyId: row.id, tenantId: row.tenant_id };
    this.touch(row);
    return true;
  }

  private extract(req: Request): string | undefined {
    const header = req.headers['x-api-key'];
    const direct = Array.isArray(header) ? header[0] : header;
    const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    const key = (direct ?? bearer)?.trim();
    return key && key.startsWith(KEY_PREFIX) && key.length < 200 ? key : undefined;
  }

  private async lookup(hash: string): Promise<KeyRow | null> {
    const unknownAt = this.unknown.get(hash);
    if (unknownAt !== undefined && Date.now() - unknownAt < UNKNOWN_CACHE_MS) return null;
    const found = await this.database.unscoped.execute<KeyRow>(sql`select * from auth_find_api_key(${hash})`);
    const row = found.rows[0] ?? null;
    if (!row) {
      this.unknown.set(hash, Date.now());
      if (this.unknown.size > 5000) this.unknown.clear();
    }
    return row;
  }

  private touch(row: KeyRow): void {
    const now = Date.now();
    if (now - (this.touched.get(row.id) ?? 0) < TOUCH_EVERY_MS) return;
    this.touched.set(row.id, now);
    // Best effort: a failed write must never fail the request.
    void this.database.withTenant(row.tenant_id, (tx) => tx.update(apiKeys).set({ lastUsedAt: new Date(now) }).where(eq(apiKeys.id, row.id))).catch(() => undefined);
  }
}
