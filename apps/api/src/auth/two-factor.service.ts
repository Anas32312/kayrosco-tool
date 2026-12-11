import { twoFactorRequired, type TwoFactorRule } from '@hub/core';
import { eq, sql, tenants, users, verifyPassword, type Tx } from '@hub/db';
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { Database } from '../db/database.js';
import type { AuthUser } from './decorators.js';
import { LoginThrottle } from './login-throttle.js';
import { SecretBox, hashRecoveryCode, looksLikeRecoveryCode, newRecoveryCodes, newSecret, otpauthUrl, verifyCode } from './totp.js';

export const TOTP_ISSUER = 'Albania Content Hub';

export type SecondFactor = { ok: true; method: 'totp' | 'recovery'; recoveryCodesLeft: number } | { ok: false };

/**
 * Two-factor sign-in with an authenticator app. Opt-in per user unless the owner requires
 * it (for owners and admins, or for everyone). An admin can switch it off for someone who
 * lost their phone (users screen), which is written to the audit log; where it is
 * required, that person then has to set it up again before reaching anything else.
 */
@Injectable()
export class TwoFactorService {
  private readonly box: SecretBox;
  /** Replaceable in tests. */
  now: () => number = Date.now;

  constructor(
    private readonly database: Database,
    private readonly audit: AuditService,
    private readonly throttle: LoginThrottle,
    @Inject(APP_CONFIG) config: AppConfig,
  ) {
    this.box = new SecretBox(config.jwtSecret);
  }

  /** Who must use two-factor, and how many users would be affected. */
  async policy(actor: AuthUser) {
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const [tenant] = await tx.select({ settings: tenants.settings }).from(tenants).where(eq(tenants.id, actor.tenantId));
      const counts = await tx.execute<{ role: AuthUser['role']; total: number; enrolled: number }>(
        sql`select role, count(*)::int as total, (count(*) filter (where totp_enabled_at is not null))::int as enrolled from users where active group by role`,
      );
      const rule: TwoFactorRule = tenant?.settings.requireTwoFactor ?? 'none';
      const active = counts.rows.reduce((n, r) => n + r.total, 0);
      const enrolled = counts.rows.reduce((n, r) => n + r.enrolled, 0);
      // Users the current rule obliges who have not set it up: they are held at their account page.
      const waiting = counts.rows.reduce((n, r) => n + (twoFactorRequired(rule, r.role) ? r.total - r.enrolled : 0), 0);
      return { requireTwoFactor: rule, activeUsers: active, enrolledUsers: enrolled, waitingUsers: waiting };
    });
  }

  /**
   * Owners only. To require it of others you must use it yourself: that way at least one
   * person who can manage users is certain to get in afterwards.
   */
  async setPolicy(actor: AuthUser, rule: TwoFactorRule, ip: string | undefined) {
    if (actor.role !== 'owner') throw new ForbiddenException('Only an owner can change who must use two-factor sign-in');
    await this.database.withTenant(actor.tenantId, async (tx) => {
      const [row] = await tx.select({ settings: tenants.settings }).from(tenants).where(eq(tenants.id, actor.tenantId)).for('update');
      if (!row) throw new ForbiddenException('Tenant not found');
      const before: TwoFactorRule = row.settings.requireTwoFactor ?? 'none';
      if (before === rule) return;
      if (rule !== 'none') {
        const [me] = await tx.select({ enabledAt: users.totpEnabledAt }).from(users).where(eq(users.id, actor.id));
        if (!me?.enabledAt) throw new BadRequestException('Switch two-factor sign-in on for your own account first (Account), then require it of others');
      }
      await tx.update(tenants).set({ settings: { ...row.settings, requireTwoFactor: rule } }).where(eq(tenants.id, actor.tenantId));
      await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'auth.2fa_policy', entity: 'tenant', entityId: actor.tenantId, before: { requireTwoFactor: before }, after: { requireTwoFactor: rule } });
    });
    return this.policy(actor);
  }

  async status(actor: AuthUser) {
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const [row] = await tx.select({ enabledAt: users.totpEnabledAt, recovery: users.totpRecoveryHashes }).from(users).where(eq(users.id, actor.id));
      const [tenant] = await tx.select({ settings: tenants.settings }).from(tenants).where(eq(tenants.id, actor.tenantId));
      return { enabled: !!row?.enabledAt, enabledAt: row?.enabledAt ?? null, recoveryCodesLeft: row?.enabledAt ? row.recovery.length : 0, required: twoFactorRequired(tenant?.settings.requireTwoFactor, actor.role) };
    });
  }

  /** Step 1: a new secret, not yet in force. Asking again replaces it. */
  async setup(actor: AuthUser, password: string) {
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const row = await this.lock(tx, actor.id);
      await this.checkPassword(actor, password, row.passwordHash);
      if (row.totpEnabledAt) throw new ConflictException('Two-factor sign-in is already on. Switch it off first to set it up again.');
      const secret = newSecret();
      await tx.update(users).set({ totpSecret: this.box.seal(secret), totpLastStep: null }).where(eq(users.id, actor.id));
      return { secret, otpauthUrl: otpauthUrl(secret, actor.email, TOTP_ISSUER) };
    });
  }

  /** Step 2: prove the app shows the right code; from now on sign-in asks for one. Returns the recovery codes, once. */
  async enable(actor: AuthUser, code: string, ip: string | undefined) {
    this.throttle.assertAllowed(this.throttleKey(actor.id));
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const row = await this.lock(tx, actor.id);
      if (row.totpEnabledAt) throw new ConflictException('Two-factor sign-in is already on');
      const secret = row.totpSecret ? this.box.open(row.totpSecret) : null;
      if (!secret) throw new BadRequestException('Start the setup first');
      const step = verifyCode(secret, code, this.now(), null);
      if (step === null) {
        this.throttle.recordFailure(this.throttleKey(actor.id));
        throw new BadRequestException('That code is not right. Check the time on your phone and try the next code.');
      }
      const codes = newRecoveryCodes();
      await tx.update(users).set({ totpEnabledAt: new Date(this.now()), totpLastStep: step, totpRecoveryHashes: codes.map(hashRecoveryCode) }).where(eq(users.id, actor.id));
      await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'auth.2fa_enabled', entity: 'user', entityId: actor.id });
      return { recoveryCodes: codes };
    });
  }

  /** Needs the password and a current code (or a recovery code): a stolen session alone cannot switch it off. */
  async disable(actor: AuthUser, password: string, code: string, ip: string | undefined) {
    this.throttle.assertAllowed(this.throttleKey(actor.id));
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const row = await this.lock(tx, actor.id);
      await this.checkPassword(actor, password, row.passwordHash);
      if (!row.totpEnabledAt) throw new ConflictException('Two-factor sign-in is not on');
      const [tenant] = await tx.select({ settings: tenants.settings }).from(tenants).where(eq(tenants.id, actor.tenantId));
      if (twoFactorRequired(tenant?.settings.requireTwoFactor, actor.role)) throw new ForbiddenException('Two-factor sign-in is required for your role and cannot be switched off');
      const result = await this.check(tx, row, code);
      if (!result.ok) {
        this.throttle.recordFailure(this.throttleKey(actor.id));
        throw new BadRequestException('That code is not right');
      }
      await this.clear(tx, actor.id);
      await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'auth.2fa_disabled', entity: 'user', entityId: actor.id });
      return { enabled: false };
    });
  }

  /** New recovery codes; the old ones stop working. */
  async regenerateRecoveryCodes(actor: AuthUser, code: string, ip: string | undefined) {
    this.throttle.assertAllowed(this.throttleKey(actor.id));
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const row = await this.lock(tx, actor.id);
      if (!row.totpEnabledAt) throw new ConflictException('Two-factor sign-in is not on');
      const result = await this.check(tx, row, code);
      if (!result.ok || result.method !== 'totp') {
        this.throttle.recordFailure(this.throttleKey(actor.id));
        throw new BadRequestException('Enter the current code from your authenticator app');
      }
      const codes = newRecoveryCodes();
      await tx.update(users).set({ totpRecoveryHashes: codes.map(hashRecoveryCode) }).where(eq(users.id, actor.id));
      await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, { action: 'auth.2fa_recovery_regenerated', entity: 'user', entityId: actor.id });
      return { recoveryCodes: codes };
    });
  }

  /**
   * During sign-in, after the password was found right. `required: false` when the user
   * has not switched two-factor on. A code is spent by being accepted.
   */
  async verifyAtLogin(tx: Tx, userId: string, code: string | undefined): Promise<{ required: false } | { required: true; given: boolean; result: SecondFactor }> {
    const row = await this.lock(tx, userId);
    if (!row.totpEnabledAt) return { required: false };
    if (!code) return { required: true, given: false, result: { ok: false } };
    return { required: true, given: true, result: await this.check(tx, row, code) };
  }

  /** For an admin helping someone who lost their phone. */
  async clear(tx: Tx, userId: string): Promise<void> {
    await tx.update(users).set({ totpSecret: null, totpEnabledAt: null, totpLastStep: null, totpRecoveryHashes: [] }).where(eq(users.id, userId));
  }

  throttleKey(userId: string): string {
    return `2fa|${userId}`;
  }

  private async check(tx: Tx, row: Awaited<ReturnType<TwoFactorService['lock']>>, code: string): Promise<SecondFactor> {
    const secret = row.totpSecret ? this.box.open(row.totpSecret) : null;
    if (secret) {
      const step = verifyCode(secret, code, this.now(), row.totpLastStep);
      if (step !== null) {
        await tx.update(users).set({ totpLastStep: step }).where(eq(users.id, row.id));
        return { ok: true, method: 'totp', recoveryCodesLeft: row.totpRecoveryHashes.length };
      }
    }
    if (looksLikeRecoveryCode(code)) {
      const hash = hashRecoveryCode(code);
      if (row.totpRecoveryHashes.includes(hash)) {
        const left = row.totpRecoveryHashes.filter((h) => h !== hash);
        await tx.update(users).set({ totpRecoveryHashes: left }).where(eq(users.id, row.id));
        return { ok: true, method: 'recovery', recoveryCodesLeft: left.length };
      }
    }
    return { ok: false };
  }

  /** The row is locked, so two requests cannot spend the same code. */
  private async lock(tx: Tx, userId: string) {
    const [row] = await tx
      .select({ id: users.id, passwordHash: users.passwordHash, totpSecret: users.totpSecret, totpEnabledAt: users.totpEnabledAt, totpLastStep: users.totpLastStep, totpRecoveryHashes: users.totpRecoveryHashes })
      .from(users)
      .where(eq(users.id, userId))
      .for('update');
    if (!row) throw new UnauthorizedException('Account is not active');
    return row;
  }

  private async checkPassword(actor: AuthUser, password: string, hash: string): Promise<void> {
    const key = `pw|${actor.id}`;
    this.throttle.assertAllowed(key);
    if (!(await verifyPassword(password, hash))) {
      this.throttle.recordFailure(key);
      throw new UnauthorizedException('The password is not right');
    }
  }
}
