/**
 * The connectors that exist in the code, for the panel. Whether one can actually run is
 * decided by the worker (credentials, flags, PAID_SERVICES_ENABLED), not by this list.
 */
import type { ConnectorTier, Source } from './domain.js';

export interface ConnectorInfo {
  /** Connector id, the same as `connectors.key` in the database. */
  id: string;
  source: Source;
  tier: ConnectorTier;
  /** "paid" connectors spend money per call and stay off while PAID_SERVICES_ENABLED is false. */
  billing: 'free' | 'paid';
  name: string;
  /** What the worker needs in its environment before it can run this connector. */
  needs: string;
}

export const CONNECTOR_CATALOGUE: readonly ConnectorInfo[] = [
  { id: 'youtube.api', source: 'youtube', tier: 1, billing: 'free', name: 'YouTube Data API', needs: 'YOUTUBE_API_KEY' },
  { id: 'google_places.api', source: 'google_places', tier: 1, billing: 'paid', name: 'Google Places API', needs: 'PAID_SERVICES_ENABLED, GOOGLE_PLACES_ENABLED, GOOGLE_PLACES_API_KEY' },
  { id: 'tiktok.apify', source: 'tiktok', tier: 2, billing: 'paid', name: 'TikTok via Apify', needs: 'PAID_SERVICES_ENABLED, APIFY_ENABLED, APIFY_TOKEN' },
  { id: 'web.http', source: 'web', tier: 3, billing: 'free', name: 'Websites (plain HTTP)', needs: 'CRAWLER_USER_AGENT' },
  { id: 'web.playwright', source: 'web', tier: 3, billing: 'free', name: 'Websites (browser rendering)', needs: 'CRAWLER_USER_AGENT, WEB_BROWSER_ENABLED' },
];

export function connectorInfo(id: string): ConnectorInfo | undefined {
  return CONNECTOR_CATALOGUE.find((c) => c.id === id);
}
