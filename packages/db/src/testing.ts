/** Helpers for integration tests in this and other packages. Not used at runtime. */
import { randomUUID } from 'node:crypto';
import type { Role } from '@hub/core';
import { eq } from 'drizzle-orm';
import { createDb, type DbHandle } from './client.js';
import { hashPassword } from './password.js';
import { tenants, users } from './schema.js';

/**
 * Database tests run when both URLs are set. With REQUIRE_DB=1 (CI) a missing URL is an
 * error instead of a silent skip.
 */
export function dbTestsEnabled(): boolean {
  const ok = Boolean(process.env.DATABASE_URL && process.env.DATABASE_ADMIN_URL);
  if (!ok && process.env.REQUIRE_DB === '1') {
    throw new Error('REQUIRE_DB=1 but DATABASE_URL / DATABASE_ADMIN_URL are not set');
  }
  return ok;
}

export interface TestTenant {
  id: string;
  slug: string;
}

export interface TestUser {
  id: string;
  email: string;
  password: string;
  role: Role;
}

/** Owner-role handle that creates throwaway tenants and removes them afterwards. */
export class TestFixtures {
  readonly admin: DbHandle;
  private readonly created: string[] = [];

  constructor(adminUrl: string = process.env.DATABASE_ADMIN_URL ?? '') {
    this.admin = createDb(adminUrl, { max: 2 });
  }

  async tenant(label = 'test'): Promise<TestTenant> {
    const slug = `${label}-${randomUUID()}`;
    const [row] = await this.admin.db.insert(tenants).values({ name: slug, slug }).returning({ id: tenants.id });
    if (!row) throw new Error('tenant insert returned no row');
    this.created.push(row.id);
    return { id: row.id, slug };
  }

  async user(tenantId: string, role: Role, overrides: { active?: boolean } = {}): Promise<TestUser> {
    const email = `${role}-${randomUUID()}@test.local`;
    const password = `pw-${randomUUID()}`;
    const [row] = await this.admin.db
      .insert(users)
      .values({
        tenantId,
        email,
        displayName: `Test ${role}`,
        passwordHash: await hashPassword(password),
        role,
        active: overrides.active ?? true,
      })
      .returning({ id: users.id });
    if (!row) throw new Error('user insert returned no row');
    return { id: row.id, email, password, role };
  }

  /** Deleting a tenant cascades to everything it owns. */
  async cleanup(): Promise<void> {
    for (const id of this.created) await this.admin.db.delete(tenants).where(eq(tenants.id, id));
    await this.admin.close();
  }
}
