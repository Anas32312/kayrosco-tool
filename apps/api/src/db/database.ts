import { createDb, withTenant, type Db, type DbHandle, type Tx } from '@hub/db';
import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config.js';

/** The app-role connection pool. Tenant data is only reachable through withTenant(). */
@Injectable()
export class Database implements OnModuleDestroy {
  private readonly handle: DbHandle;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.handle = createDb(config.databaseUrl);
  }

  /** Unscoped handle: row-level security hides every tenant row. Use for login lookup and health only. */
  get unscoped(): Db {
    return this.handle.db;
  }

  withTenant<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.handle.db, tenantId, fn);
  }

  async onModuleDestroy(): Promise<void> {
    await this.handle.close();
  }
}
