import { SUMMARY_LANGUAGES, type SummaryLanguage } from '@hub/core';
import { authors, contentItems, contentSources, engagementSnapshots, enrichments, places, and, asc, desc, eq, inArray, sql, type SQL, type Tx } from '@hub/db';
import { Injectable, NotFoundException } from '@nestjs/common';
import { Database } from '../db/database.js';
import { QueryEmbedder } from './query-embedder.js';
import { effectiveEnrichment, type EnrichmentView } from '../review/review.service.js';

export type Lang = SummaryLanguage;
export type Sort = 'recent' | 'trending' | 'quality';

export interface ContentFilter {
  placeId?: string | undefined;
  type?: string | undefined;
  category?: string | undefined;
  city?: string | undefined;
  sort: Sort;
  lang: Lang;
  limit: number;
  offset: number;
}

type ItemRow = typeof contentItems.$inferSelect;

/** Same city whatever the accents or case: "Sarande" finds "Sarandë". */
const cityMatches = (city: string): SQL => sql`unaccent(lower(${places.city})) = unaccent(lower(${city}))`;

/** The category a person set, else the machine's. */
const categoryOf = sql`(select e.category from enrichments e where e.content_item_id = ${contentItems.id} and e.category is not null order by (e.model = 'moderator') desc, e.created_at desc limit 1)`;

/** Views, likes and comments from the latest count, weighted: a like says more than a view. */
const engagementScore = sql`(select coalesce(e.views, 0) + 20 * coalesce(e.likes, 0) + 50 * coalesce(e.comments, 0) from engagement_snapshots e where e.content_item_id = ${contentItems.id} order by e.at desc limit 1)`;

/** Age in days from when it was published (or collected). */
const ageDays = sql`greatest(extract(epoch from (now() - coalesce(${contentItems.publishedAt}, ${contentItems.createdAt}))) / 86400, 0)`;

/** A stored link as the API hands it out: http(s) only, whatever was collected before links were checked on the way in. */
const link = (value: string | null): string | null => (value !== null && /^https?:\/\//i.test(value) ? value : null);

/** Only what the website may show: published items. The status filter is in every query. */
const live = eq(contentItems.status, 'published');

export interface Period {
  days: number;
}

@Injectable()
export class V1Service {
  constructor(
    private readonly database: Database,
    private readonly embedder: QueryEmbedder,
  ) {}

  // ------------------------------------------------------------------ places

  async places(tenantId: string, q: { city?: string | undefined; type?: string | undefined; near?: { lat: number; lon: number; radiusKm: number } | undefined; limit: number; offset: number }) {
    return this.database.withTenant(tenantId, async (tx) => {
      const where: SQL[] = [eq(places.active, true)];
      if (q.city) where.push(sql`(${cityMatches(q.city)} or unaccent(lower(${places.names}->>'en')) = unaccent(lower(${q.city})))`);
      if (q.type) where.push(eq(places.type, q.type));
      const point = q.near ? sql`ST_SetSRID(ST_MakePoint(${q.near.lon}, ${q.near.lat}), 4326)::geography` : undefined;
      if (q.near && point) where.push(sql`${places.geom} is not null and ST_DWithin(${places.geom}::geography, ${point}, ${q.near.radiusKm * 1000})`);
      const distance = point ? sql<number>`ST_Distance(${places.geom}::geography, ${point})` : sql<number | null>`null`;

      const rows = await tx
        .select({
          id: places.id,
          slug: places.slug,
          names: places.names,
          type: places.type,
          city: places.city,
          region: places.region,
          lat: sql<number | null>`ST_Y(${places.geom})`,
          lon: sql<number | null>`ST_X(${places.geom})`,
          distanceMeters: distance,
          contentCount: sql<number>`(select count(*)::int from content_items c where c.place_id = ${places.id} and c.status = 'published')`,
          // Only reviews from sources whose terms let us store them are ever in this table.
          rating: sql<number | null>`(select round(avg(r.rating)::numeric, 1)::float from reviews r where r.place_id = ${places.id} and r.rating is not null)`,
          reviewCount: sql<number>`(select count(*)::int from reviews r where r.place_id = ${places.id})`,
        })
        .from(places)
        .where(and(...where))
        .orderBy(...(q.near ? [asc(distance)] : [asc(places.slug)]))
        .limit(q.limit)
        .offset(q.offset);
      const [count] = await tx.select({ total: sql<number>`count(*)::int` }).from(places).where(and(...where));
      return {
        items: rows.map((r) => ({
          id: r.id,
          slug: r.slug,
          name: r.names,
          type: r.type,
          city: r.city,
          region: r.region,
          location: r.lat === null || r.lon === null ? null : { lat: r.lat, lon: r.lon },
          ...(q.near && { distanceKm: r.distanceMeters === null ? null : Math.round((Number(r.distanceMeters) / 1000) * 10) / 10 }),
          rating: r.rating,
          reviewCount: r.reviewCount,
          contentCount: r.contentCount,
        })),
        total: count?.total ?? 0,
        limit: q.limit,
        offset: q.offset,
      };
    });
  }

  /** A place by id or slug; undefined when there is none. */
  async resolvePlace(tx: Tx, idOrSlug: string): Promise<{ id: string } | undefined> {
    const isId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSlug);
    const [row] = await tx.select({ id: places.id }).from(places).where(and(eq(places.active, true), isId ? eq(places.id, idOrSlug) : eq(places.slug, idOrSlug.toLowerCase())));
    return row;
  }

  // ------------------------------------------------------------------ content

  async placeContent(tenantId: string, idOrSlug: string, filter: Omit<ContentFilter, 'placeId' | 'city'>) {
    return this.database.withTenant(tenantId, async (tx) => {
      const place = await this.resolvePlace(tx, idOrSlug);
      if (!place) throw new NotFoundException('Place not found');
      return this.content(tx, { ...filter, placeId: place.id });
    });
  }

  async feed(tenantId: string, filter: Omit<ContentFilter, 'placeId'>) {
    return this.database.withTenant(tenantId, (tx) => this.content(tx, filter));
  }

  /** One published item, as a webhook receiver fetches it. 404 when it is not (or no longer) published. */
  async one(tenantId: string, id: string, lang: Lang) {
    return this.database.withTenant(tenantId, async (tx) => {
      const [row] = await tx.select().from(contentItems).where(and(live, eq(contentItems.id, id)));
      if (!row) throw new NotFoundException('Content not found');
      return (await this.present(tx, [row], lang))[0]!;
    });
  }

  private async content(tx: Tx, f: ContentFilter) {
    const where: SQL[] = [live];
    if (f.placeId) where.push(eq(contentItems.placeId, f.placeId));
    if (f.type) where.push(eq(contentItems.type, f.type as ItemRow['type']));
    if (f.category) where.push(sql`${categoryOf} = ${f.category}`);
    if (f.city) where.push(sql`${contentItems.placeId} in (select ${places.id} from ${places} where ${cityMatches(f.city)})`);

    const order =
      f.sort === 'trending'
        ? [sql`(coalesce(${engagementScore}, 0) + 1) / power(${ageDays} + 2, 1.5) desc`, desc(contentItems.id)]
        : f.sort === 'quality'
          ? [sql`${contentItems.quality} desc nulls last`, desc(contentItems.publishedAt), desc(contentItems.id)]
          : [sql`${contentItems.publishedAt} desc nulls last`, desc(contentItems.createdAt), desc(contentItems.id)];
    const rows = await tx.select().from(contentItems).where(and(...where)).orderBy(...order).limit(f.limit).offset(f.offset);
    const [count] = await tx.select({ total: sql<number>`count(*)::int` }).from(contentItems).where(and(...where));
    return { items: await this.present(tx, rows, f.lang), total: count?.total ?? 0, limit: f.limit, offset: f.offset };
  }

  /** The public shape of an item: enough to show, link and credit it, and nothing internal. */
  async present(tx: Tx, rows: ItemRow[], lang: Lang) {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const placeIds = [...new Set(rows.map((r) => r.placeId).filter((v): v is string => v !== null))];
    const authorIds = [...new Set(rows.map((r) => r.authorId).filter((v): v is string => v !== null))];
    const placeRows = placeIds.length ? await tx.select({ id: places.id, slug: places.slug, names: places.names }).from(places).where(inArray(places.id, placeIds)) : [];
    const authorRows = authorIds.length ? await tx.select({ id: authors.id, handle: authors.handle, displayName: authors.displayName, profileUrl: authors.profileUrl }).from(authors).where(inArray(authors.id, authorIds)) : [];
    const enrichmentRows: EnrichmentView[] = await tx
      .select({ contentItemId: enrichments.contentItemId, model: enrichments.model, category: enrichments.category, sentiment: enrichments.sentiment, summaries: enrichments.summaries, language: enrichments.language, topics: enrichments.topics, createdAt: enrichments.createdAt })
      .from(enrichments)
      .where(inArray(enrichments.contentItemId, ids));
    const sourceRows = await tx.select({ contentItemId: contentSources.contentItemId, source: contentSources.source, url: contentSources.url }).from(contentSources).where(inArray(contentSources.contentItemId, ids)).orderBy(asc(contentSources.createdAt));
    const engagementRows = await tx
      .selectDistinctOn([engagementSnapshots.contentItemId], { contentItemId: engagementSnapshots.contentItemId, at: engagementSnapshots.at, views: engagementSnapshots.views, likes: engagementSnapshots.likes, comments: engagementSnapshots.comments, shares: engagementSnapshots.shares })
      .from(engagementSnapshots)
      .where(inArray(engagementSnapshots.contentItemId, ids))
      .orderBy(engagementSnapshots.contentItemId, desc(engagementSnapshots.at));
    const placeBy = new Map(placeRows.map((p) => [p.id, p]));
    const authorBy = new Map(authorRows.map((a) => [a.id, a]));
    const engagementBy = new Map(engagementRows.map((e) => [e.contentItemId, e]));

    return rows.map((r) => {
      const place = r.placeId ? placeBy.get(r.placeId) : undefined;
      const author = r.authorId ? authorBy.get(r.authorId) : undefined;
      const enrichment = effectiveEnrichment(enrichmentRows.filter((e) => e.contentItemId === r.id));
      const engagement = engagementBy.get(r.id);
      const summaries = enrichment?.summaries ?? {};
      // The reader's language first, then English, Albanian, then whatever exists.
      const summaryLanguage = [lang, 'en', 'sq', ...SUMMARY_LANGUAGES].find((l) => summaries[l as Lang]) as Lang | undefined;
      const summary = summaryLanguage ? (summaries[summaryLanguage] ?? null) : null;
      return {
        id: r.id,
        type: r.type,
        title: r.title,
        summary,
        summaryLanguage: summary === null ? null : (summaryLanguage ?? null),
        category: enrichment?.category ?? null,
        language: r.language,
        publishedAt: r.publishedAt,
        // Where it lives: always link back, and embed only with the platform's own player.
        url: link(r.url) ?? '',
        embedUrl: link(r.embedUrl),
        thumbnailUrl: link(r.thumbnailUrl),
        source: r.source,
        sources: sourceRows.filter((s) => s.contentItemId === r.id).flatMap((s) => (link(s.url) ? [{ source: s.source, url: s.url }] : [])),
        // Credit to the creator, as the platforms' terms and the creators expect.
        author: author ? { name: author.displayName ?? author.handle, handle: author.handle, profileUrl: link(author.profileUrl) } : null,
        place: place ? { id: place.id, slug: place.slug, name: place.names } : null,
        engagement: engagement ? { views: engagement.views, likes: engagement.likes, comments: engagement.comments, shares: engagement.shares, at: engagement.at } : null,
        hashtags: r.hashtags,
      };
    });
  }

  // ------------------------------------------------------------------ trends

  /**
   * What is rising: hashtags, places and topics of published items in the last `days`,
   * against the same length of time before. Ordered by how much they grew.
   */
  async trends(tenantId: string, q: { city?: string | undefined; days: number }) {
    return this.database.withTenant(tenantId, async (tx) => {
      const cityFilter = q.city ? sql`and c.place_id in (select p.id from places p where unaccent(lower(p.city)) = unaccent(lower(${q.city})))` : sql``;
      // Items count by when they were published (or collected, if the date is unknown).
      const base = sql`from content_items c where c.status = 'published' ${cityFilter} and coalesce(c.published_at, c.created_at) >= now() - make_interval(days => ${q.days * 2})`;
      const inWindow = sql`coalesce(c.published_at, c.created_at) >= now() - make_interval(days => ${q.days})`;

      const hashtags = await tx.execute<{ name: string; count: number; previous: number }>(sql`
        select tag as name, (count(*) filter (where ${inWindow}))::int as count, (count(*) filter (where not ${inWindow}))::int as previous
        from (select c.*, jsonb_array_elements_text(c.hashtags) as tag ${base}) c
        group by tag having count(*) filter (where ${inWindow}) > 0
        order by (count(*) filter (where ${inWindow})) - (count(*) filter (where not ${inWindow})) desc, count desc, tag
        limit 10`);
      const placeRows = await tx.execute<{ id: string; slug: string; names: Record<string, string>; count: number; previous: number }>(sql`
        select p.id, p.slug, p.names, (count(*) filter (where ${inWindow}))::int as count, (count(*) filter (where not ${inWindow}))::int as previous
        from (select c.* ${base}) c join places p on p.id = c.place_id
        group by p.id having count(*) filter (where ${inWindow}) > 0
        order by (count(*) filter (where ${inWindow})) - (count(*) filter (where not ${inWindow})) desc, count desc, p.slug
        limit 10`);
      const topicRows = await tx.execute<{ name: string; count: number; previous: number }>(sql`
        select t.topic as name, (count(*) filter (where ${inWindow}))::int as count, (count(*) filter (where not ${inWindow}))::int as previous
        from (
          select c.id, c.published_at, c.created_at, jsonb_array_elements_text(e.topics) as topic
          from content_items c join enrichments e on e.content_item_id = c.id and e.topics is not null and e.model <> 'moderator'
          where c.status = 'published' ${cityFilter} and coalesce(c.published_at, c.created_at) >= now() - make_interval(days => ${q.days * 2})
        ) t join content_items c on c.id = t.id
        group by t.topic having count(*) filter (where ${inWindow}) > 0
        order by (count(*) filter (where ${inWindow})) - (count(*) filter (where not ${inWindow})) desc, count desc, t.topic
        limit 10`);

      const shape = <T extends { count: number; previous: number }>(rows: T[]) => rows.map((r) => ({ ...r, change: r.count - r.previous }));
      return {
        period: `${q.days}d`,
        city: q.city ?? null,
        hashtags: shape(hashtags.rows),
        places: shape(placeRows.rows).map((p) => ({ id: p.id, slug: p.slug, name: p.names, count: p.count, previous: p.previous, change: p.change })),
        topics: shape(topicRows.rows),
      };
    });
  }

  // ------------------------------------------------------------------ search

  /**
   * Full-text search over title and text of published items, accent-insensitive.
   * For search by meaning see semanticSearch below.
   */
  async search(tenantId: string, q: { text: string; lang: Lang; limit: number; offset: number }) {
    return this.database.withTenant(tenantId, async (tx) => {
      const document = sql`to_tsvector('simple', unaccent(coalesce(${contentItems.title}, '') || ' ' || coalesce(${contentItems.text}, '') || ' ' || coalesce(${contentItems.hashtags}::text, '')))`;
      const query = sql`websearch_to_tsquery('simple', unaccent(${q.text}))`;
      const match = sql`${document} @@ ${query}`;
      const rank = sql<number>`ts_rank(${document}, ${query})`;
      const rows = await tx
        .select()
        .from(contentItems)
        .where(and(live, match))
        .orderBy(desc(rank), desc(contentItems.publishedAt), desc(contentItems.id))
        .limit(q.limit)
        .offset(q.offset);
      const [count] = await tx.select({ total: sql<number>`count(*)::int` }).from(contentItems).where(and(live, match));
      return { query: q.text, mode: 'text' as const, items: await this.present(tx, rows, q.lang), total: count?.total ?? 0, limit: q.limit, offset: q.offset };
    });
  }

  /**
   * Search by meaning: "where can I swim with small children" finds a video titled "Calm
   * shallow beach in Ksamil". The phrase becomes a vector (computed by our own worker, see
   * query-embedder.ts) and published items are ordered by how close their vector is.
   *
   * Every published item is compared (an exact scan), which is right for tens of thousands
   * of items. Beyond that, add an approximate index; see docs/adr/0013.
   */
  async semanticSearch(tenantId: string, q: { text: string; lang: Lang; limit: number; offset: number; minScore: number }) {
    const { model, vector } = await this.embedder.embed(q.text);
    const found = await this.nearest(tenantId, { model, vector: sql`${JSON.stringify(vector)}::vector`, lang: q.lang, limit: q.limit, offset: q.offset, minScore: q.minScore });
    return { query: q.text, mode: 'semantic' as const, model, ...found, limit: q.limit, offset: q.offset };
  }

  /** Published items closest in meaning to one published item. No model is needed: both vectors are already stored. */
  async similar(tenantId: string, id: string, q: { lang: Lang; limit: number }) {
    const source = await this.database.withTenant(tenantId, (tx) =>
      tx.execute<{ embedding_model: string }>(sql`
        select e.embedding_model from enrichments e join content_items c on c.id = e.content_item_id
        where c.id = ${id} and c.status = 'published' and e.embedding is not null and e.embedding_model is not null
        order by e.created_at desc limit 1`),
    );
    const model = source.rows[0]?.embedding_model;
    if (!model) {
      const [exists] = await this.database.withTenant(tenantId, (tx) => tx.select({ id: contentItems.id }).from(contentItems).where(and(live, eq(contentItems.id, id))));
      if (!exists) throw new NotFoundException('Content not found');
      return { id, model: null, items: [], total: 0, limit: q.limit };
    }
    const vector = sql`(select e.embedding from enrichments e where e.content_item_id = ${id} and e.embedding_model = ${model} and e.embedding is not null order by e.created_at desc limit 1)`;
    const found = await this.nearest(tenantId, { model, vector, lang: q.lang, limit: q.limit, offset: 0, minScore: 0, except: id });
    return { id, model, ...found, limit: q.limit };
  }

  /** Published items by closeness (cosine) to a vector, among items embedded with the same model. */
  private async nearest(tenantId: string, q: { model: string; vector: SQL; lang: Lang; limit: number; offset: number; minScore: number; except?: string }) {
    return this.database.withTenant(tenantId, async (tx) => {
      const scored = sql`
        select c.id, max(1 - (e.embedding <=> ${q.vector})) as score
        from content_items c join enrichments e on e.content_item_id = c.id
        where c.status = 'published' and e.embedding is not null and e.embedding_model = ${q.model}
          ${q.except ? sql`and c.id <> ${q.except}` : sql``}
        group by c.id`;
      const hits = await tx.execute<{ id: string; score: number; total: number }>(sql`
        select id, score::float8 as score, (count(*) over ())::int as total
        from (${scored}) s where score >= ${q.minScore}
        order by score desc, id limit ${q.limit} offset ${q.offset}`);
      const ids = hits.rows.map((h) => h.id);
      let total = hits.rows[0]?.total ?? 0;
      if (ids.length === 0 && q.offset > 0) {
        const count = await tx.execute<{ total: number }>(sql`select count(*)::int as total from (${scored}) s where score >= ${q.minScore}`);
        total = count.rows[0]?.total ?? 0;
      }
      const rows = ids.length ? await tx.select().from(contentItems).where(and(live, inArray(contentItems.id, ids))) : [];
      const byId = new Map((await this.present(tx, rows, q.lang)).map((item) => [item.id, item]));
      // Three decimals: the number orders results, it is not a probability.
      const items = hits.rows.flatMap((h) => (byId.has(h.id) ? [{ ...byId.get(h.id)!, score: Math.round(h.score * 1000) / 1000 }] : []));
      return { items, total };
    });
  }
}
