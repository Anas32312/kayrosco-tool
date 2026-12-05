import { PAID_ON } from '@hub/connectors/testing';
import { CONNECTOR_CATALOGUE, connectorInfo } from '@hub/core';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { buildRegistry } from '../src/registry.js';

/** The panel lists connectors from the catalogue in @hub/core; it must describe the real ones. */
describe('connector catalogue', () => {
  const everything = loadConfig({
    DATABASE_URL: 'postgres://x',
    REDIS_URL: 'redis://x',
    S3_ACCESS_KEY: 'k',
    S3_SECRET_KEY: 's',
    PAID_SERVICES_ENABLED: 'true',
    APIFY_ENABLED: 'true',
    GOOGLE_PLACES_ENABLED: 'true',
    YOUTUBE_API_KEY: 'k',
    GOOGLE_PLACES_API_KEY: 'k',
    APIFY_TOKEN: 't',
    CRAWLER_USER_AGENT: 'TestBot/1.0 (+https://example.al/bot; bot@example.al)',
  });

  it('matches every connector the worker can build: id, source, tier and billing', () => {
    // The browser connector needs a renderer; a stand-in is enough to build it.
    const renderer = { render: async () => ({ status: 200, html: '', finalUrl: '' }), close: async () => undefined };
    const registry = buildRegistry(everything, { spend: PAID_ON, renderer: renderer as never });
    const built = registry.connectors.map((c) => ({ id: c.id, source: c.source, tier: c.tier, billing: c.billing })).sort((a, b) => a.id.localeCompare(b.id));
    const listed = CONNECTOR_CATALOGUE.map(({ id, source, tier, billing }) => ({ id, source, tier, billing })).sort((a, b) => a.id.localeCompare(b.id));
    expect(built).toEqual(listed);
  });

  it('looks a connector up by id', () => {
    expect(connectorInfo('youtube.api')).toMatchObject({ billing: 'free', tier: 1 });
    expect(connectorInfo('nope')).toBeUndefined();
  });
});
