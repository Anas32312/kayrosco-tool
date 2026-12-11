/**
 * Yearly check of stored Google place IDs. Google lets us keep a place ID for good, but
 * IDs can change, and recommends confirming any that is more than 12 months old (see the
 * connector's README, "Place IDs change"). This job asks about IDs entered or confirmed
 * more than 11 months ago, a few at a time.
 *
 * It only runs when the Google Places connector exists, which needs
 * PAID_SERVICES_ENABLED, GOOGLE_PLACES_ENABLED and a key. The call itself is free, but
 * Google stays untouched until the operator switches it on.
 */
import { ConnectorError, toConnectorError, type PlaceIdRefresh } from '@hub/connectors';
import { and, asc, auditLog, eq, isNotNull, isNull, lt, or, places, withTenant, type Db } from '@hub/db';
import { tenantIds } from './scheduler.js';

export const PLACE_ID_MAX_AGE_MS = 335 * 24 * 3_600_000;

export interface PlaceIdRefresher {
  refreshPlaceId(placeId: string): Promise<PlaceIdRefresh>;
}

export interface PlaceIdDeps {
  db: Db;
  /** The Google Places connector. Undefined while Google is switched off: the job does nothing. */
  refresher: PlaceIdRefresher | undefined;
  now: () => number;
  /** Places asked about per tenant per run. */
  batchLimit?: number;
  maxAgeMs?: number;
  onlyTenants?: readonly string[];
}

export interface PlaceIdResult {
  /** Why nothing was done, when nothing was. */
  skipped?: 'google_off';
  checked: number;
  changed: number;
  /** IDs Google no longer knows: cleared, for a person to look up again. */
  obsolete: number;
  failed: number;
  /** Set when the run stopped early (bad key, paid services off, Google pushing back). */
  stopped?: string;
}

export async function runPlaceIdRefreshTick(deps: PlaceIdDeps): Promise<PlaceIdResult> {
  const total: PlaceIdResult = { checked: 0, changed: 0, obsolete: 0, failed: 0 };
  if (!deps.refresher) return { ...total, skipped: 'google_off' };
  const now = new Date(deps.now());
  const due = new Date(now.getTime() - (deps.maxAgeMs ?? PLACE_ID_MAX_AGE_MS));

  for (const tenantId of deps.onlyTenants ?? (await tenantIds(deps.db))) {
    const rows = await withTenant(deps.db, tenantId, (tx) =>
      tx
        .select({ id: places.id, slug: places.slug, googlePlaceId: places.googlePlaceId })
        .from(places)
        // A missing date means the ID's age is unknown: check it.
        .where(and(isNotNull(places.googlePlaceId), or(isNull(places.googlePlaceIdCheckedAt), lt(places.googlePlaceIdCheckedAt, due))))
        .orderBy(asc(places.googlePlaceIdCheckedAt), asc(places.id))
        .limit(deps.batchLimit ?? 50),
    );
    for (const row of rows) {
      let answer: PlaceIdRefresh;
      try {
        answer = await deps.refresher.refreshPlaceId(row.googlePlaceId!);
      } catch (err) {
        const error = err instanceof ConnectorError ? err : toConnectorError(err);
        // These will not get better by trying the next place: stop and try again tomorrow.
        if (['paid_disabled', 'auth', 'forbidden', 'rate_limited', 'quota_exhausted'].includes(error.kind)) return { ...total, stopped: error.kind };
        total.failed++;
        continue;
      }
      total.checked++;
      await withTenant(deps.db, tenantId, async (tx) => {
        if (answer.status === 'current') {
          await tx.update(places).set({ googlePlaceIdCheckedAt: now }).where(eq(places.id, row.id));
          return;
        }
        const next = answer.status === 'changed' ? answer.id : null;
        await tx.update(places).set({ googlePlaceId: next, googlePlaceIdCheckedAt: next ? now : null }).where(eq(places.id, row.id));
        // Nobody pressed a button, so there is no user: the audit log still says what changed and why.
        await tx.insert(auditLog).values({
          tenantId,
          action: answer.status === 'changed' ? 'place.google_id_changed' : 'place.google_id_obsolete',
          entity: 'place',
          entityId: row.id,
          before: { googlePlaceId: row.googlePlaceId },
          after: { googlePlaceId: next, by: 'yearly check with Google', slug: row.slug },
        });
      });
      if (answer.status === 'changed') total.changed++;
      else if (answer.status === 'obsolete') total.obsolete++;
    }
  }
  return total;
}
