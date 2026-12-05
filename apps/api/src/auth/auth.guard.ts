import { can, isRole } from '@hub/core';
import { users } from '@hub/db';
import { ForbiddenException, Injectable, UnauthorizedException, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { eq } from 'drizzle-orm';
import { Database } from '../db/database.js';
import { ACCESS_KEY, type Access, type AuthedRequest } from './decorators.js';

export interface TokenPayload {
  sub: string;
  tid: string;
}

/**
 * Global guard: a role check on every endpoint. Deny by default: a handler without
 * @Public, @Authenticated or @RequirePermission is refused, so a forgotten decorator
 * fails closed. The user is re-read on every request, so deactivating someone or
 * changing their role takes effect at once, not when their token expires.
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
        })
        .from(users)
        .where(eq(users.id, payload.sub)),
    );
    if (!user || !user.active || !isRole(user.role)) throw new UnauthorizedException('Account is not active');
    req.user = { id: user.id, tenantId: user.tenantId, email: user.email, displayName: user.displayName, role: user.role };

    if (!access) throw new ForbiddenException('This endpoint declares no access rule');
    if (access.kind === 'permission' && !can(user.role, access.permission)) {
      throw new ForbiddenException(`Requires permission ${access.permission}`);
    }
    return true;
  }
}
