/**
 * Proposed places and re-linking, as plain functions over a tenant transaction, so the
 * places screen and the watch-target screen can both use them.
 */
import { linkPlace, localityOf, placeNamed, type PlaceRef } from '@hub/core';
import { and, contentItems, eq, inArray, isNotNull, isNull, ne, or, placeProposals, places, type Tx } from '@hub/db';

/** How the pipeline links by itself. A moderator's choice and a place's own page are never overwritten. */
const AUTOMATIC_METHODS = ['hashtag', 'title', 'text'];
/** The page a place was proposed from is about that place, whatever its words say. */
export const PAGE_METHOD = 'page';
const RELINK_LIMIT = 5_000;

export async function activePlaces(tx: Tx): Promise<(PlaceRef & { names: Record<string, string> })[]> {
  return tx.select({ id: places.id, slug: places.slug, names: places.names, aliases: places.aliases, type: places.type, city: places.city }).from(places).where(eq(places.active, true));
}

/**
 * Propose a place for every page already collected from a watch target, as the pipeline
 * does for pages collected from now on. Pages the catalogue already names, and pages
 * proposed before (accepted, merged or rejected), are left alone. Returns how many were added.
 */
export async function proposeFromTarget(tx: Tx, tenantId: string, targetId: string, type: string): Promise<number> {
  const catalogue = await activePlaces(tx);
  const items = await tx
    .select({ title: contentItems.title, url: contentItems.url, placeId: contentItems.placeId })
    .from(contentItems)
    .where(and(eq(contentItems.targetId, targetId), isNotNull(contentItems.title), ne(contentItems.status, 'taken_down')));
  let added = 0;
  for (const item of items) {
    if (!item.title || placeNamed(item.title, catalogue)) continue;
    const near = item.placeId ? catalogue.find((p) => p.id === item.placeId) : undefined;
    const rows = await tx.insert(placeProposals).values({ tenantId, name: item.title.slice(0, 200), type, city: localityOf(near), sourceUrl: item.url }).onConflictDoNothing().returning({ id: placeProposals.id });
    added += rows.length;
  }
  return added;
}

/** The page a proposal came from now belongs to its place. */
export async function linkSourcePage(tx: Tx, sourceUrl: string, placeId: string): Promise<void> {
  await tx
    .update(contentItems)
    .set({ placeId, placeConfidence: 1, placeMethod: PAGE_METHOD, updatedAt: new Date() })
    .where(and(eq(contentItems.url, sourceUrl), ne(contentItems.status, 'taken_down'), or(isNull(contentItems.placeMethod), ne(contentItems.placeMethod, 'moderator'))));
}

export interface RelinkResult {
  checked: number;
  /** Items that had no place and now have one. */
  linked: number;
  /** Items moved to a place that fits better. */
  changed: number;
}

/**
 * Link again what still waits for review, after the catalogue changed. Only the title,
 * the stored excerpt and the hashtags are left to read (a fetched page is deleted once
 * summarised), so this only ever adds a link or replaces one with a surer one; it never
 * removes a link the full text once supported.
 */
export async function relink(tx: Tx): Promise<RelinkResult> {
  const catalogue = await activePlaces(tx);
  const items = await tx
    .select({ id: contentItems.id, title: contentItems.title, text: contentItems.text, hashtags: contentItems.hashtags, placeId: contentItems.placeId, confidence: contentItems.placeConfidence })
    .from(contentItems)
    .where(and(inArray(contentItems.status, ['processing', 'in_review']), or(isNull(contentItems.placeId), inArray(contentItems.placeMethod, AUTOMATIC_METHODS))))
    .limit(RELINK_LIMIT);
  const result: RelinkResult = { checked: items.length, linked: 0, changed: 0 };
  for (const item of items) {
    const link = linkPlace({ ...(item.title && { title: item.title }), ...(item.text && { text: item.text }), hashtags: item.hashtags }, catalogue);
    if (!link || link.placeId === item.placeId) continue;
    if (item.placeId && link.confidence <= (item.confidence ?? 0)) continue;
    await tx.update(contentItems).set({ placeId: link.placeId, placeConfidence: link.confidence, placeMethod: link.method, updatedAt: new Date() }).where(eq(contentItems.id, item.id));
    if (item.placeId) result.changed++;
    else result.linked++;
  }
  return result;
}
