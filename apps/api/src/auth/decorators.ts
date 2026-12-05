import type { Permission, Role } from '@hub/core';
import { SetMetadata, createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';

export interface AuthUser {
  id: string;
  tenantId: string;
  email: string;
  displayName: string;
  role: Role;
}

export type AuthedRequest = Request & { user?: AuthUser };

export const ACCESS_KEY = 'hub:access';
/** What an endpoint demands. Endpoints that declare nothing are refused by AuthGuard. */
export type Access = { kind: 'public' } | { kind: 'authenticated' } | { kind: 'permission'; permission: Permission };

/** No login needed (health, login itself). */
export const Public = () => SetMetadata<string, Access>(ACCESS_KEY, { kind: 'public' });
/** Any active user, whatever the role. */
export const Authenticated = () => SetMetadata<string, Access>(ACCESS_KEY, { kind: 'authenticated' });
/** An active user whose role grants this permission. */
export const RequirePermission = (permission: Permission) =>
  SetMetadata<string, Access>(ACCESS_KEY, { kind: 'permission', permission });

export const CurrentUser = createParamDecorator((_data: unknown, ctx: ExecutionContext): AuthUser => {
  const user = ctx.switchToHttp().getRequest<AuthedRequest>().user;
  if (!user) throw new Error('CurrentUser used on an endpoint without authentication');
  return user;
});

export const ClientIp = createParamDecorator((_data: unknown, ctx: ExecutionContext): string | undefined => {
  return ctx.switchToHttp().getRequest<Request>().ip;
});
