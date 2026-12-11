import { isRole, type Role } from '@hub/core';
import { hashPassword, users, verifyPassword } from '@hub/db';
import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { eq, sql } from '@hub/db';
import { AuditService } from '../audit/audit.service.js';
import { Database } from '../db/database.js';
import type { TokenPayload } from './auth.guard.js';
import type { AuthUser } from './decorators.js';
import { LoginThrottle } from './login-throttle.js';
import { TwoFactorService } from './two-factor.service.js';

interface LoginRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  email: string;
  display_name: string;
  password_hash: string;
  role: Role;
  active: boolean;
}

export interface LoginResult {
  accessToken: string;
  user: AuthUser;
}

@Injectable()
export class AuthService {
  /** Verified against when the e-mail is unknown, so both paths cost one scrypt. */
  private dummyHash: Promise<string> | undefined;

  constructor(
    private readonly database: Database,
    private readonly jwt: JwtService,
    private readonly audit: AuditService,
    private readonly throttle: LoginThrottle,
    private readonly twoFactor: TwoFactorService,
  ) {}

  async login(email: string, password: string, ip: string | undefined, code?: string): Promise<LoginResult> {
    const throttleKey = `${email.toLowerCase()}|${ip ?? ''}`;
    // Counted before the password is checked, and forgiven below if it was right.
    const attempt = this.throttle.attempt([{ key: throttleKey }, ...(ip ? [{ key: `ip|${ip}`, max: LoginThrottle.MAX_FAILURES_PER_ADDRESS }] : [])]);

    const found = await this.database.unscoped.execute<LoginRow>(sql`select * from auth_find_user_by_email(${email})`);
    const row = found.rows[0];
    this.dummyHash ??= hashPassword('not-a-real-password');
    const passwordOk = await verifyPassword(password, row?.password_hash ?? (await this.dummyHash));

    if (!row || !passwordOk || !row.active || !isRole(row.role)) {
      if (row) {
        await this.database.withTenant(row.tenant_id, (tx) =>
          this.audit.record(tx, { tenantId: row.tenant_id, userId: row.id, ip }, {
            action: 'auth.login_failed',
            entity: 'user',
            entityId: row.id,
            after: { reason: passwordOk ? 'inactive' : 'bad_password' },
          }),
        );
      }
      // One message for every cause: do not reveal which e-mails exist.
      throw new UnauthorizedException('Invalid e-mail or password');
    }

    // Second step, for users who switched two-factor on. Guesses at the code are limited per
    // account, whatever address they come from: six digits must not be searchable.
    attempt.forgive();
    const codeKey = this.twoFactor.throttleKey(row.id);
    // A code, like a password, is counted before it is checked.
    if (code) this.throttle.attempt([{ key: codeKey }]);
    else this.throttle.assertAllowed(codeKey);
    const second = await this.database.withTenant(row.tenant_id, async (tx) => {
      const checked = await this.twoFactor.verifyAtLogin(tx, row.id, code);
      if (checked.required && !checked.result.ok) {
        if (checked.given) {
          await this.audit.record(tx, { tenantId: row.tenant_id, userId: row.id, ip }, { action: 'auth.login_failed', entity: 'user', entityId: row.id, after: { reason: 'bad_2fa_code' } });
        }
        return checked;
      }
      await tx.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, row.id));
      await this.audit.record(tx, { tenantId: row.tenant_id, userId: row.id, ip }, {
        action: 'auth.login',
        entity: 'user',
        entityId: row.id,
        ...(checked.required && checked.result.ok && { after: { secondFactor: checked.result.method, recoveryCodesLeft: checked.result.recoveryCodesLeft } }),
      });
      return checked;
    });
    if (second.required && !second.result.ok) {
      // The password was right, so saying that a code is needed reveals nothing new.
      throw new UnauthorizedException({ message: second.given ? 'That code is not right' : 'Enter the code from your authenticator app', twoFactorRequired: true });
    }
    this.throttle.reset(throttleKey);
    this.throttle.reset(codeKey);

    const payload: TokenPayload = { sub: row.id, tid: row.tenant_id, ims: Date.now() };
    return {
      accessToken: await this.jwt.signAsync(payload),
      user: { id: row.id, tenantId: row.tenant_id, email: row.email, displayName: row.display_name, role: row.role },
    };
  }
}
