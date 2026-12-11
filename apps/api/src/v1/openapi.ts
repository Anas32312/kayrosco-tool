import { CATEGORIES, CONTENT_TYPES, SUMMARY_LANGUAGES } from '@hub/core';

const limit = { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 } };
const offset = { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, default: 0 } };
const lang = { name: 'lang', in: 'query', description: 'Language of the summary. Falls back to English, then Albanian.', schema: { type: 'string', enum: [...SUMMARY_LANGUAGES], default: 'en' } };
const city = { name: 'city', in: 'query', description: 'Accent and case insensitive.', schema: { type: 'string' } };
const ok = (ref: string) => ({ '200': { description: 'OK', content: { 'application/json': { schema: { $ref: `#/components/schemas/${ref}` } } } }, '401': { description: 'Missing, unknown or revoked API key' }, '429': { description: 'Rate limit of the key exceeded; see Retry-After' } });

/** Hand-written description of /v1. A test checks that every documented path answers. */
export const openApiDocument = {
  openapi: '3.0.3',
  info: {
    title: 'Albania Content Hub API',
    version: '1.0.0',
    description:
      'Reviewed tourism content about Albanian places. Only content a person approved is served. Items link to the original and may embed it with the platform\'s own player; media is never re-hosted. Responses may be cached for five minutes.',
  },
  servers: [{ url: '/' }],
  security: [{ ApiKey: [] }],
  paths: {
    '/v1/places': {
      get: {
        summary: 'List places',
        parameters: [city, { name: 'type', in: 'query', schema: { type: 'string' } }, { name: 'near', in: 'query', description: 'lat,lon[,radiusKm] — nearest first', schema: { type: 'string', example: '39.78,19.80,10' } }, limit, offset],
        responses: ok('PlaceList'),
      },
    },
    '/v1/places/{id}/content': {
      get: {
        summary: 'Approved content about one place (id or slug)',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, { name: 'type', in: 'query', schema: { type: 'string', enum: [...CONTENT_TYPES] } }, lang, { name: 'sort', in: 'query', schema: { type: 'string', enum: ['recent', 'quality'], default: 'recent' } }, limit, offset],
        responses: { ...ok('ContentList'), '404': { description: 'No such place' } },
      },
    },
    '/v1/content': {
      get: {
        summary: 'Content feed across places',
        parameters: [{ name: 'category', in: 'query', schema: { type: 'string', enum: [...CATEGORIES] } }, city, { name: 'type', in: 'query', schema: { type: 'string', enum: [...CONTENT_TYPES] } }, { name: 'sort', in: 'query', description: 'trending ranks by engagement against age', schema: { type: 'string', enum: ['recent', 'trending', 'quality'], default: 'recent' } }, lang, limit, offset],
        responses: ok('ContentList'),
      },
    },
    '/v1/content/{id}': {
      get: {
        summary: 'One approved item (what a webhook points at)',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }, lang],
        responses: { ...ok('Content'), '404': { description: 'Not found, or no longer published' } },
      },
    },
    '/v1/trends': {
      get: {
        summary: 'What is rising: hashtags, places and topics against the previous period',
        parameters: [city, { name: 'period', in: 'query', schema: { type: 'string', enum: ['1d', '7d', '30d'], default: '7d' } }],
        responses: ok('Trends'),
      },
    },
    '/v1/search': {
      get: {
        summary: 'Search approved content: by words (mode=text, accent insensitive) or by meaning (mode=semantic)',
        description:
          'mode=semantic orders items by closeness of meaning to the phrase, in any of the supported languages, and adds a "score" (0 to 1, higher is closer) to each item. Use minScore to cut weak matches. It answers 503 when the embedding worker is not running; mode=text always works.',
        parameters: [
          { name: 'q', in: 'query', required: true, schema: { type: 'string', minLength: 2, maxLength: 200 } },
          { name: 'mode', in: 'query', schema: { type: 'string', enum: ['text', 'semantic'], default: 'text' } },
          { name: 'minScore', in: 'query', description: 'mode=semantic only', schema: { type: 'number', minimum: 0, maximum: 1, default: 0 } },
          lang,
          limit,
          offset,
        ],
        responses: { ...ok('SearchResult'), 503: { description: 'mode=semantic only: the embedding worker did not answer, or embeddings are switched off' } },
      },
    },
    '/v1/content/{id}/similar': {
      get: {
        summary: 'Approved items closest in meaning to one item, each with a "score"',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }, lang, { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 50, default: 10 } }],
        responses: ok('SimilarResult'),
      },
    },
  },
  components: {
    securitySchemes: { ApiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key', description: 'Also accepted as Authorization: Bearer <key>' } },
    schemas: {
      PlaceList: { type: 'object', properties: { items: { type: 'array', items: { $ref: '#/components/schemas/Place' } }, total: { type: 'integer' }, limit: { type: 'integer' }, offset: { type: 'integer' } } },
      Place: {
        type: 'object',
        properties: { id: { type: 'string', format: 'uuid' }, slug: { type: 'string' }, name: { type: 'object', additionalProperties: { type: 'string' } }, type: { type: 'string' }, city: { type: 'string', nullable: true }, region: { type: 'string', nullable: true }, location: { type: 'object', nullable: true, properties: { lat: { type: 'number' }, lon: { type: 'number' } } }, distanceKm: { type: 'number', nullable: true }, rating: { type: 'number', nullable: true }, reviewCount: { type: 'integer' }, contentCount: { type: 'integer' } },
      },
      ContentList: { type: 'object', properties: { items: { type: 'array', items: { $ref: '#/components/schemas/Content' } }, total: { type: 'integer' }, limit: { type: 'integer' }, offset: { type: 'integer' } } },
      Content: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          type: { type: 'string', enum: [...CONTENT_TYPES] },
          title: { type: 'string', nullable: true },
          summary: { type: 'string', nullable: true },
          summaryLanguage: { type: 'string', nullable: true },
          category: { type: 'string', nullable: true },
          language: { type: 'string', nullable: true },
          publishedAt: { type: 'string', format: 'date-time', nullable: true },
          url: { type: 'string', description: 'The original. Always link to it.' },
          embedUrl: { type: 'string', nullable: true, description: 'The platform\'s own player, if it allows embedding' },
          thumbnailUrl: { type: 'string', nullable: true },
          source: { type: 'string' },
          sources: { type: 'array', items: { type: 'object', properties: { source: { type: 'string' }, url: { type: 'string' } } } },
          author: { type: 'object', nullable: true, properties: { name: { type: 'string', nullable: true }, handle: { type: 'string', nullable: true }, profileUrl: { type: 'string', nullable: true } } },
          place: { type: 'object', nullable: true, properties: { id: { type: 'string' }, slug: { type: 'string' }, name: { type: 'object', additionalProperties: { type: 'string' } } } },
          engagement: { type: 'object', nullable: true, properties: { views: { type: 'integer', nullable: true }, likes: { type: 'integer', nullable: true }, comments: { type: 'integer', nullable: true }, shares: { type: 'integer', nullable: true }, at: { type: 'string', format: 'date-time' } } },
          hashtags: { type: 'array', items: { type: 'string' } },
        },
      },
      Trends: { type: 'object', properties: { period: { type: 'string' }, city: { type: 'string', nullable: true }, hashtags: { type: 'array', items: { $ref: '#/components/schemas/TrendEntry' } }, places: { type: 'array', items: { $ref: '#/components/schemas/TrendEntry' } }, topics: { type: 'array', items: { $ref: '#/components/schemas/TrendEntry' } } } },
      TrendEntry: { type: 'object', properties: { name: { type: 'string' }, count: { type: 'integer' }, previous: { type: 'integer' }, change: { type: 'integer' } } },
      SearchResult: {
        allOf: [
          { $ref: '#/components/schemas/ContentList' },
          { type: 'object', properties: { query: { type: 'string' }, mode: { type: 'string', enum: ['text', 'semantic'] }, model: { type: 'string', description: 'mode=semantic: the embedding model used' }, items: { type: 'array', items: { $ref: '#/components/schemas/ScoredContent' } } } },
        ],
      },
      ScoredContent: { allOf: [{ $ref: '#/components/schemas/Content' }, { type: 'object', properties: { score: { type: 'number', description: 'Closeness of meaning, 0 to 1. Present in mode=semantic and in /similar.' } } }] },
      SimilarResult: { type: 'object', properties: { id: { type: 'string', format: 'uuid' }, model: { type: 'string', nullable: true }, items: { type: 'array', items: { $ref: '#/components/schemas/ScoredContent' } }, total: { type: 'integer' }, limit: { type: 'integer' } } },
    },
  },
  'x-webhooks': {
    'content.published': 'Sent when an item becomes visible in this API (approved, or edited while published).',
    'content.unpublished': 'Sent when an item stops being visible (unpublished or taken down). Header X-Hub-Signature: sha256=HMAC of the raw body with the webhook secret.',
  },
} as const;
