import { CATEGORIES, CONTENT_TYPES, SUMMARY_LANGUAGES } from '@hub/core';
import { Controller, Get, Header, Param, Query, Req, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { Public } from '../auth/decorators.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { ApiKeyGuard, type KeyedRequest } from './api-key.guard.js';
import { openApiDocument } from './openapi.js';
import { V1Service } from './v1.service.js';

/** The public content API is read-only, so answers may be cached at the edge for five minutes. The key is part of the cache key. */
/**
 * "private": the caller may keep an answer for five minutes, a shared cache in between may
 * not. Answers differ per key, and a shared cache that ignored "Vary" would hand one
 * tenant's content to another.
 */
const CACHE = 'private, max-age=300, stale-while-revalidate=300';

const Paging = { limit: z.coerce.number().int().min(1).max(100).default(20), offset: z.coerce.number().int().min(0).max(10_000).default(0) };
const Lang = z.enum(SUMMARY_LANGUAGES).default('en');

const PlacesQuery = z
  .object({
    city: z.string().trim().min(1).max(100).optional(),
    type: z.string().trim().min(1).max(50).optional(),
    // near=lat,lon[,radiusKm]  e.g. near=39.78,19.80,10
    near: z
      .string()
      .regex(/^-?\d+(\.\d+)?,-?\d+(\.\d+)?(,\d+(\.\d+)?)?$/, 'near must be lat,lon or lat,lon,radiusKm')
      .optional(),
    ...Paging,
  })
  .strict();
const ContentQuery = z
  .object({
    type: z.enum(CONTENT_TYPES).optional(),
    lang: Lang,
    sort: z.enum(['recent', 'quality']).default('recent'),
    ...Paging,
  })
  .strict();
const FeedQuery = z
  .object({
    category: z.enum(CATEGORIES).optional(),
    city: z.string().trim().min(1).max(100).optional(),
    type: z.enum(CONTENT_TYPES).optional(),
    sort: z.enum(['recent', 'trending', 'quality']).default('recent'),
    lang: Lang,
    ...Paging,
  })
  .strict();
const TrendsQuery = z.object({ city: z.string().trim().min(1).max(100).optional(), period: z.enum(['1d', '7d', '30d']).default('7d') }).strict();
const SearchQuery = z.object({ q: z.string().trim().min(2).max(200), mode: z.enum(['text', 'semantic']).default('text'), minScore: z.coerce.number().min(0).max(1).default(0), lang: Lang, ...Paging }).strict();
const SimilarQuery = z.object({ lang: Lang, limit: z.coerce.number().int().min(1).max(50).default(10) }).strict();

/** The description of this API. No key needed, so tools can read it. */
@Public()
@Controller('v1')
export class V1DocsController {
  @Get('openapi.json')
  @Header('Cache-Control', CACHE)
  openapi() {
    return openApiDocument;
  }
}

@Public()
@UseGuards(ApiKeyGuard)
@Controller('v1')
export class V1Controller {
  constructor(private readonly v1: V1Service) {}

  @Get('places')
  @Header('Cache-Control', CACHE)
  @Header('Vary', 'X-API-Key, Authorization')
  places(@Req() req: KeyedRequest, @Query(new ZodPipe(PlacesQuery)) q: z.infer<typeof PlacesQuery>) {
    const [lat, lon, radius] = q.near?.split(',').map(Number) ?? [];
    const near = lat !== undefined && lon !== undefined && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon, radiusKm: Math.min(radius ?? 10, 200) } : undefined;
    return this.v1.places(tenant(req), { city: q.city, type: q.type, near, limit: q.limit, offset: q.offset });
  }

  @Get('places/:id/content')
  @Header('Cache-Control', CACHE)
  @Header('Vary', 'X-API-Key, Authorization')
  placeContent(@Req() req: KeyedRequest, @Param('id', new ZodPipe(z.string().trim().min(1).max(120))) id: string, @Query(new ZodPipe(ContentQuery)) q: z.infer<typeof ContentQuery>) {
    return this.v1.placeContent(tenant(req), id, { type: q.type, lang: q.lang, sort: q.sort, limit: q.limit, offset: q.offset });
  }

  @Get('content')
  @Header('Cache-Control', CACHE)
  @Header('Vary', 'X-API-Key, Authorization')
  content(@Req() req: KeyedRequest, @Query(new ZodPipe(FeedQuery)) q: z.infer<typeof FeedQuery>) {
    return this.v1.feed(tenant(req), q);
  }

  @Get('content/:id')
  @Header('Cache-Control', CACHE)
  @Header('Vary', 'X-API-Key, Authorization')
  contentOne(@Req() req: KeyedRequest, @Param('id', new ZodPipe(z.uuid())) id: string, @Query('lang', new ZodPipe(Lang)) lang: z.infer<typeof Lang>) {
    return this.v1.one(tenant(req), id, lang);
  }

  @Get('trends')
  @Header('Cache-Control', CACHE)
  @Header('Vary', 'X-API-Key, Authorization')
  trends(@Req() req: KeyedRequest, @Query(new ZodPipe(TrendsQuery)) q: z.infer<typeof TrendsQuery>) {
    return this.v1.trends(tenant(req), { city: q.city, days: Number.parseInt(q.period, 10) });
  }

  @Get('content/:id/similar')
  @Header('Cache-Control', CACHE)
  @Header('Vary', 'X-API-Key, Authorization')
  similar(@Req() req: KeyedRequest, @Param('id', new ZodPipe(z.uuid())) id: string, @Query(new ZodPipe(SimilarQuery)) q: z.infer<typeof SimilarQuery>) {
    return this.v1.similar(tenant(req), id, { lang: q.lang, limit: q.limit });
  }

  @Get('search')
  @Header('Cache-Control', CACHE)
  @Header('Vary', 'X-API-Key, Authorization')
  search(@Req() req: KeyedRequest, @Query(new ZodPipe(SearchQuery)) q: z.infer<typeof SearchQuery>) {
    if (q.mode === 'semantic') return this.v1.semanticSearch(tenant(req), { text: q.q, lang: q.lang, limit: q.limit, offset: q.offset, minScore: q.minScore });
    return this.v1.search(tenant(req), { text: q.q, lang: q.lang, limit: q.limit, offset: q.offset });
  }
}

function tenant(req: KeyedRequest): string {
  if (!req.apiClient) throw new Error('ApiKeyGuard did not run');
  return req.apiClient.tenantId;
}
