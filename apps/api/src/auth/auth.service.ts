import { isRole, type Role } from '@hub/core';
import { hashPassword, users, verifyPassword } from '@hub/db';
import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { eq, sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service.js';
import { Database } from '../db/database.js';
import type { TokenPayload } from './auth.guard.js';
import type { AuthUser } from './decorators.js';
import { LoginThrottle } from './login-throttle.js';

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
  ) {}

  async login(email: string, password: string, ip: string | undefined): Promise<LoginResult> {
    const throttleKey = `${email.toLowerCase()}|${ip ?? ''}`;
    this.throttle.assertAllowed(throttleKey);

    const found = await this.database.unscoped.execute<LoginRow>(sql`select * from auth_find_user_by_email(${email})`);
    const row = found.rows[0];
    this.dummyHash ??= hashPassword('not-a-real-password');
    const passwordOk = await verifyPassword(password, row?.password_hash ?? (await this.dummyHash));

    if (!row || !passwordOk || !row.active || !isRole(row.role)) {
      this.throttle.recordFailure(throttleKey);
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

    this.throttle.reset(throttleKey);
    await this.database.withTenant(row.tenant_id, async (tx) => {
      await tx.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, row.id));
      await this.audit.record(tx, { tenantId: row.tenant_id, userId: row.id, ip }, {
        action: 'auth.login',
        entity: 'user',
        entityId: row.id,
      });
    });

    const payload: TokenPayload = { sub: row.id, tid: row.tenant_id };
    return {
      accessToken: await this.jwt.signAsync(payload),
      user: { id: row.id, tenantId: row.tenant_id, email: row.email, displayName: row.display_name, role: row.role },
    };
  }
}
