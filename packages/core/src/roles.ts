/** Panel roles, from most to least powerful. Fixed in v1 (see docs/adr/0004). */
export const ROLES = ['owner', 'admin', 'moderator', 'analyst', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  'tenant:manage',
  'users:read',
  'users:manage',
  'audit:read',
  'targets:read',
  'targets:manage',
  'sources:read',
  'sources:manage',
  'content:read',
  'content:moderate',
  'places:manage',
  'takedowns:manage',
  'alerts:manage',
  'analytics:read',
  /** API keys and webhooks. */
  'integrations:manage',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const ALL: readonly Permission[] = PERMISSIONS;

export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  owner: ALL,
  admin: ALL.filter((p) => p !== 'tenant:manage'),
  moderator: ['targets:read', 'sources:read', 'content:read', 'content:moderate', 'places:manage', 'takedowns:manage'],
  analyst: ['targets:read', 'sources:read', 'content:read', 'analytics:read'],
  viewer: ['content:read'],
};

export function can(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}

/** Lower number = more powerful. */
export function roleRank(role: Role): number {
  return ROLES.indexOf(role);
}

/**
 * May `actor` create or change a user who has (or would get) role `subject`?
 * Only an owner may touch owners; an admin may manage every role below owner.
 */
export function canManageRole(actor: Role, subject: Role): boolean {
  if (!can(actor, 'users:manage')) return false;
  if (actor === 'owner') return true;
  return subject !== 'owner';
}

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

/** Who must use two-factor sign-in: nobody, owners and admins, or every user. */
export const TWO_FACTOR_RULES = ['none', 'admins', 'everyone'] as const;
export type TwoFactorRule = (typeof TWO_FACTOR_RULES)[number];

/** Does this rule oblige a user with this role to have two-factor switched on? */
export function twoFactorRequired(rule: TwoFactorRule | undefined, role: Role): boolean {
  if (rule === 'everyone') return true;
  if (rule === 'admins') return role === 'owner' || role === 'admin';
  return false;
}
