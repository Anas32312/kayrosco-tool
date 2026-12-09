/**
 * Raw payload purge. A takedown wipes the item's fields in the database at once, but the
 * stored raw provider payload (the replay copy) lives in object storage, which the API does
 * not reach. This sweep deletes those objects and clears the key.
 */
import { and, contentItems, eq, isNotNull, withTenant, type Db } from '@hub/db';
import type { RawStore } from './pipeline/raw-store.js';
import { tenantIds } from './scheduler.js';

export interface PurgeDeps {
  db: Db;
  raw: RawStore;
  batchLimit?: number;
  onlyTenants?: readonly string[];
}

export async function runPurgeTick(deps: PurgeDeps): Promise<{ purged: number; failed: number }> {
  const total = { purged: 0, failed: 0 };
  for (const tenantId of deps.onlyTenants ?? (await tenantIds(deps.db))) {
    const rows = await withTenant(deps.db, tenantId, (tx) =>
      tx.select({ id: contentItems.id, rawKey: contentItems.rawKey }).from(contentItems).where(and(eq(contentItems.status, 'taken_down'), isNotNull(contentItems.rawKey))).limit(deps.batchLimit ?? 200),
    );
    for (const row of rows) {
      try {
        await deps.raw.delete(row.rawKey!);
        await withTenant(deps.db, tenantId, (tx) => tx.update(contentItems).set({ rawKey: null }).where(eq(contentItems.id, row.id)));
        total.purged++;
      } catch {
        // Try again at the next sweep.
        total.failed++;
      }
    }
  }
  return total;
}
