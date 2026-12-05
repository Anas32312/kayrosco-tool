/**
 * Enrich job, the second half of the pipeline, for one stored item:
 *
 *   embedding -> AI enrichment (category, sentiment, summaries, quality) -> review queue
 *
 * The item ends in status "in_review". Nothing is published here: a person approves it.
 */
import { and, eq, contentItems, enrichments, places, withTenant, type Db } from '@hub/db';
import type { EnrichPayload } from '../queue.js';
import type { Embedder } from './embeddings.js';
import type { EnrichmentProvider } from './enrichment.js';
import { normalise } from './normalise.js';
import type { RawStore } from './raw-store.js';

export interface EnrichDeps {
  db: Db;
  raw: RawStore;
  provider: EnrichmentProvider;
  /** Undefined when embeddings are switched off. */
  embedder?: Embedder | undefined;
  now: () => number;
}

export type EnrichOutcome =
  | { status: 'enriched'; contentItemId: string; model: string; quality: number; embedded: boolean; rawDeleted: boolean }
  | { status: 'skipped'; reason: 'item_gone' | 'not_processing' };

/** Enrichment reads at most this much text. */
const MAX_INPUT_CHARS = 12_000;

export async function processEnrichJob(deps: EnrichDeps, job: EnrichPayload): Promise<EnrichOutcome> {
  const loaded = await withTenant(deps.db, job.tenantId, async (tx) => {
    const [row] = await tx
      .select({ item: contentItems, placeNames: places.names })
      .from(contentItems)
      .leftJoin(places, eq(places.id, contentItems.placeId))
      .where(eq(contentItems.id, job.contentItemId));
    return row;
  });
  if (!loaded) return { status: 'skipped', reason: 'item_gone' };
  const { item } = loaded;
  // Rejected, unpublished and taken-down items are left alone; reviewed items keep their state.
  if (!['processing', 'in_review'].includes(item.status)) return { status: 'skipped', reason: 'not_processing' };

  // Websites: the stored text is only an excerpt. The article is read from the raw
  // payload for this step and is not kept afterwards.
  let text = [item.title, item.text].filter(Boolean).join('\n');
  if (item.rawKey) {
    const payload = await deps.raw.get(item.rawKey);
    const full = payload === undefined ? undefined : normalise(item.source, payload);
    if (full?.ok && full.item.fullText) text = full.item.fullText;
  }
  text = text.slice(0, MAX_INPUT_CHARS);

  const placeName = loaded.placeNames ? (loaded.placeNames.en ?? loaded.placeNames.sq ?? Object.values(loaded.placeNames)[0]) : undefined;
  const result = await deps.provider.enrich({
    source: item.source,
    url: item.url,
    text,
    hashtags: item.hashtags,
    ...(item.title && { title: item.title }),
    ...(item.language && { language: item.language }),
    ...(placeName && { placeName }),
  });

  // The vector describes what a visitor would search for: title, summary, place.
  let embedding: number[] | undefined;
  if (deps.embedder) {
    const [vector] = await deps.embedder.embed([[item.title, result.summaries.en, placeName].filter(Boolean).join('. ') || text], 'passage');
    embedding = vector;
  }

  const now = new Date(deps.now());
  const retention = item.metadata.retention;
  // "Summary and link, not a full copy": once summarised, the fetched page is deleted.
  const dropRaw = retention === 'summary_and_link' && Boolean(item.rawKey);

  await withTenant(deps.db, job.tenantId, async (tx) => {
    const values = {
      category: result.category,
      sentiment: result.sentiment,
      summaries: result.summaries,
      quality: result.quality,
      language: result.language,
      topics: result.topics,
      embedding: embedding ?? null,
      embeddingModel: embedding ? deps.embedder!.model : null,
    };
    await tx
      .insert(enrichments)
      .values({ tenantId: job.tenantId, contentItemId: item.id, model: deps.provider.model, version: deps.provider.version, ...values })
      .onConflictDoUpdate({ target: [enrichments.contentItemId, enrichments.model, enrichments.version], set: values });
    await tx
      .update(contentItems)
      .set({
        quality: result.quality,
        language: item.language ?? (result.language === 'und' ? null : result.language),
        metadata: { ...item.metadata, relevant: result.relevant },
        updatedAt: now,
        ...(dropRaw && { rawKey: null }),
      })
      .where(eq(contentItems.id, item.id));
    // Into the review queue, unless a reviewer or a takedown got there first.
    await tx.update(contentItems).set({ status: 'in_review' }).where(and(eq(contentItems.id, item.id), eq(contentItems.status, 'processing')));
  });

  if (dropRaw && item.rawKey) await deps.raw.delete(item.rawKey);
  return { status: 'enriched', contentItemId: item.id, model: deps.provider.model, quality: result.quality, embedded: Boolean(embedding), rawDeleted: dropRaw };
}
