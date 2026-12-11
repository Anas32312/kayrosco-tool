import { can, isRole, twoFactorRequired } from '@hub/core';
import { tenants, users } from '@hub/db';
import { ForbiddenException, Injectable, UnauthorizedException, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { eq } from '@hub/db';
import { Database } from '../db/database.js';
import { ACCESS_KEY, SETUP_KEY, type Access, type AuthedRequest } from './decorators.js';

export interface TokenPayload {
  sub: string;
  tid: string;
  /** Issued at, in seconds. Added by the JWT library. */
  iat?: number;
  /** Issued at, in milliseconds: "sign out everywhere" must also catch a token from the same second. */
  ims?: number;
}

/**
 * Global guard: a role check on every endpoint. Deny by default: a handler without
 * @Public, @Authenticated or @RequirePermission is refused, so a forgotten decorator
 * fails closed. The user is re-read on every request, so deactivating someone,
 * changing their role or changing their password takes effect at once, not when
 * their token expires.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
    private readonly database: Database,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const access = this.reflector.getAllAndOverride<Access | undefined>(ACCESS_KEY, [ctx.getHandler(), ctx.getClass()]);
    if (access?.kind === 'public') return true;

    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const [scheme, token] = (req.headers.authorization ?? '').split(' ');
    if (scheme !== 'Bearer' || !token) throw new UnauthorizedException('Missing bearer token');

    let payload: TokenPayload;
    try {
      payload = await this.jwt.verifyAsync<TokenPayload>(token);
    } catch {
      throw new UnauthorizedException('Invalid or expired token');
    }

    const [user] = await this.database.withTenant(payload.tid, (tx) =>
      tx
        .select({
          id: users.id,
          tenantId: users.tenantId,
          email: users.email,
          displayName: users.displayName,
          role: users.role,
          active: users.active,
          sessionsValidFrom: users.sessionsValidFrom,
          totpEnabledAt: users.totpEnabledAt,
          settings: tenants.settings,
        })
        .from(users)
        .innerJoin(tenants, eq(tenants.id, users.tenantId))
        .where(eq(users.id, payload.sub)),
    );
    if (!user || !user.active || !isRole(user.role)) throw new UnauthorizedException('Account is not active');
    // A password change or a two-factor reset ends the sign-ins made before it.
    if (user.sessionsValidFrom && (payload.ims ?? (payload.iat ?? 0) * 1000) < user.sessionsValidFrom.getTime()) {
      throw new UnauthorizedException('Signed out because the password or two-factor setting changed. Sign in again.');
    }
    // The tenant may require two-factor for this role. Someone who has not set it up yet can
    // sign in, but reaches nothing except their own account until they have.
    const mustSetUp = !user.totpEnabledAt && twoFactorRequired(user.settings.requireTwoFactor, user.role);
    req.user = { id: user.id, tenantId: user.tenantId, email: user.email, displayName: user.displayName, role: user.role, ...(mustSetUp && { twoFactorSetupRequired: true }) };
    if (mustSetUp && !this.reflector.getAllAndOverride<boolean | undefined>(SETUP_KEY, [ctx.getHandler(), ctx.getClass()])) {
      throw new ForbiddenException({ message: 'Two-factor sign-in is required for your role. Set it up under Account first.', twoFactorSetupRequired: true });
    }

    if (!access) throw new ForbiddenException('This endpoint declares no access rule');
    if (access.kind === 'permission' && !can(user.role, access.permission)) {
      throw new ForbiddenException(`Requires permission ${access.permission}`);
    }
    return true;
  }
}
