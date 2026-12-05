import { describe, expect, it } from 'vitest';
import { PERMISSIONS, ROLES, can, canManageRole, isRole } from '../src/index.js';

describe('role permissions', () => {
  it('owner has every permission', () => {
    for (const p of PERMISSIONS) expect(can('owner', p)).toBe(true);
  });

  it('admin has everything except tenant management', () => {
    expect(can('admin', 'tenant:manage')).toBe(false);
    expect(can('admin', 'users:manage')).toBe(true);
    expect(can('admin', 'audit:read')).toBe(true);
  });

  it('moderator can moderate but not manage users, sources or read the audit log', () => {
    expect(can('moderator', 'content:moderate')).toBe(true);
    expect(can('moderator', 'takedowns:manage')).toBe(true);
    expect(can('moderator', 'users:manage')).toBe(false);
    expect(can('moderator', 'sources:manage')).toBe(false);
    expect(can('moderator', 'audit:read')).toBe(false);
  });

  it('analyst and viewer are read-only', () => {
    for (const role of ['analyst', 'viewer'] as const) {
      for (const p of PERMISSIONS) {
        if (can(role, p)) expect(p.endsWith(':read')).toBe(true);
      }
    }
    expect(can('viewer', 'content:read')).toBe(true);
    expect(can('viewer', 'targets:read')).toBe(false);
  });
});

describe('canManageRole', () => {
  it('owner manages every role', () => {
    for (const r of ROLES) expect(canManageRole('owner', r)).toBe(true);
  });

  it('admin manages every role except owner', () => {
    expect(canManageRole('admin', 'owner')).toBe(false);
    expect(canManageRole('admin', 'admin')).toBe(true);
    expect(canManageRole('admin', 'viewer')).toBe(true);
  });

  it('other roles manage nobody', () => {
    for (const actor of ['moderator', 'analyst', 'viewer'] as const) {
      for (const r of ROLES) expect(canManageRole(actor, r)).toBe(false);
    }
  });
});

describe('isRole', () => {
  it('accepts known roles only', () => {
    expect(isRole('admin')).toBe(true);
    expect(isRole('root')).toBe(false);
    expect(isRole(undefined)).toBe(false);
  });
});
