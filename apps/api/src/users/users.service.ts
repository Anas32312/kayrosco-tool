import { canManageRole, type Role } from '@hub/core';
import { hashPassword, users, type Tx } from '@hub/db';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { asc, eq, sql } from '@hub/db';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/decorators.js';
import { Database } from '../db/database.js';

/** What the API returns and what the audit log stores: never the password hash. */
const publicColumns = {
  id: users.id,
  email: users.email,
  displayName: users.displayName,
  role: users.role,
  active: users.active,
  lastLoginAt: users.lastLoginAt,
  createdAt: users.createdAt,
  /** Whether two-factor sign-in is on. Never the secret. */
  twoFactor: sql<boolean>`${users.totpEnabledAt} is not null`,
};

export interface CreateUserInput {
  email: string;
  displayName: string;
  role: Role;
  password: string;
}

export interface UpdateUserInput {
  displayName?: string | undefined;
  role?: Role | undefined;
  active?: boolean | undefined;
  password?: string | undefined;
  resetTwoFactor?: true | undefined;
}

function isUniqueViolation(err: unknown): boolean {
  for (let e: unknown = err; e && typeof e === 'object'; e = (e as { cause?: unknown }).cause) {
    if ((e as { code?: unknown }).code === '23505') return true;
  }
  return false;
}

@Injectable()
export class UsersService {
  constructor(
    private readonly database: Database,
    private readonly audit: AuditService,
  ) {}

  list(actor: AuthUser) {
    return this.database.withTenant(actor.tenantId, (tx) => tx.select(publicColumns).from(users).orderBy(asc(users.createdAt)));
  }

  async create(actor: AuthUser, input: CreateUserInput, ip: string | undefined) {
    if (!canManageRole(actor.role, input.role)) {
      throw new ForbiddenException(`A ${actor.role} cannot create a user with role ${input.role}`);
    }
    const passwordHash = await hashPassword(input.password);
    try {
      return await this.database.withTenant(actor.tenantId, async (tx) => {
        const [created] = await tx
          .insert(users)
          .values({ tenantId: actor.tenantId, email: input.email, displayName: input.displayName, role: input.role, passwordHash })
          .returning(publicColumns);
        if (!created) throw new Error('user insert returned no row');
        await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, {
          action: 'user.create',
          entity: 'user',
          entityId: created.id,
          after: created,
        });
        return created;
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw new ConflictException('A user with this e-mail already exists');
      throw err;
    }
  }

  async update(actor: AuthUser, userId: string, input: UpdateUserInput, ip: string | undefined) {
    const passwordHash = input.password === undefined ? undefined : await hashPassword(input.password);
    return this.database.withTenant(actor.tenantId, async (tx) => {
      const before = await this.findForUpdate(tx, userId);

      if (!canManageRole(actor.role, before.role)) {
        throw new ForbiddenException(`A ${actor.role} cannot change a user with role ${before.role}`);
      }
      if (input.role !== undefined && !canManageRole(actor.role, input.role)) {
        throw new ForbiddenException(`A ${actor.role} cannot grant role ${input.role}`);
      }
      // Nobody changes their own role or switches themselves off. Since only an owner can
      // touch an owner, this also guarantees a tenant always keeps one active owner.
      const changesOwnRole = input.role !== undefined && input.role !== before.role;
      if (before.id === actor.id && (changesOwnRole || input.active === false)) {
        throw new BadRequestException('You cannot change your own role or deactivate yourself');
      }

      const [after] = await tx
        .update(users)
        .set({
          ...(input.displayName !== undefined && { displayName: input.displayName }),
          ...(input.role !== undefined && { role: input.role }),
          ...(input.active !== undefined && { active: input.active }),
          ...(passwordHash !== undefined && { passwordHash }),
          ...((passwordHash !== undefined || input.resetTwoFactor) && { sessionsValidFrom: new Date() }),
          ...(input.resetTwoFactor && { totpSecret: null, totpEnabledAt: null, totpLastStep: null, totpRecoveryHashes: [] }),
        })
        .where(eq(users.id, userId))
        .returning(publicColumns);
      if (!after) throw new NotFoundException('User not found');

      await this.audit.record(tx, { tenantId: actor.tenantId, userId: actor.id, ip }, {
        action: 'user.update',
        entity: 'user',
        entityId: userId,
        before,
        after: { ...after, ...(passwordHash !== undefined && { passwordChanged: true }), ...(input.resetTwoFactor && { twoFactorReset: true }) },
      });
      return after;
    });
  }

  /** Row-level security scopes this to the actor's tenant: another tenant's user is a 404. */
  private async findForUpdate(tx: Tx, userId: string) {
    const [row] = await tx.select(publicColumns).from(users).where(eq(users.id, userId)).for('update');
    if (!row) throw new NotFoundException('User not found');
    return row;
  }
}
