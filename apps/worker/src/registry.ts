import {
  GooglePlacesApiConnector,
  PoliteFetcher,
  TikTokApifyConnector,
  WebHttpConnector,
  WebPlaywrightConnector,
  YouTubeApiConnector,
  type Connector,
  type PageRenderer,
  type QuotaTracker,
} from '@hub/connectors';
import { ZERO_SPEND, type SpendPolicy } from '@hub/core';
import type { WorkerConfig } from './config.js';

export interface Registry {
  connectors: Connector[];
  /** Why a connector is absent, for the startup log. Never contains a secret. */
  missing: { id: string; reason: string }[];
}

export interface RegistryDeps {
  renderer?: PageRenderer;
  /** Default: refuse. Paid connectors are not even constructed while paid services are off. */
  spend?: SpendPolicy;
  /** Shared daily quota counter. With it, YouTube reserves quota before every call. */
  quotas?: QuotaTracker;
}

/**
 * The connectors this process can run. A connector that is not built cannot be routed
 * to, whatever the database says.
 *
 * - Free sources (YouTube, web): built when their credential or User-Agent is set.
 * - Paid sources (Apify, Google Places): built only when PAID_SERVICES_ENABLED is true
 *   AND the connector's own flag is true AND its credential is set.
 */
export function buildRegistry(config: WorkerConfig, deps: RegistryDeps = {}): Registry {
  const connectors: Connector[] = [];
  const missing: Registry['missing'] = [];
  const spend = deps.spend ?? ZERO_SPEND;

  if (config.YOUTUBE_API_KEY) {
    const quotas = deps.quotas;
    const youtube = new YouTubeApiConnector({
      apiKey: config.YOUTUBE_API_KEY,
      searchCallsPerDay: config.YOUTUBE_DAILY_SEARCH_CALLS,
      unitsPerDay: config.YOUTUBE_DAILY_UNITS,
      ...(quotas && {
        quotaGate: {
          // Check and count in one synchronous step, so parallel jobs cannot both pass.
          tryReserve: (cost) => {
            if (!quotas.canAfford('youtube.api', [cost])) return false;
            quotas.consume('youtube.api', [cost]);
            return true;
          },
        },
      }),
    });
    quotas?.setLimits(youtube.id, youtube.quotaLimits);
    connectors.push(youtube);
  } else missing.push({ id: 'youtube.api', reason: 'YOUTUBE_API_KEY is not set' });

  const paid = (id: string, enabled: boolean, flagName: string, credential: string | undefined, credentialName: string, build: () => Connector) => {
    if (!spend.paidServicesEnabled) missing.push({ id, reason: 'paid service: PAID_SERVICES_ENABLED is false' });
    else if (!enabled) missing.push({ id, reason: `paid service: ${flagName} is false` });
    else if (!credential) missing.push({ id, reason: `${credentialName} is not set` });
    else connectors.push(build());
  };

  paid('google_places.api', config.GOOGLE_PLACES_ENABLED, 'GOOGLE_PLACES_ENABLED', config.GOOGLE_PLACES_API_KEY, 'GOOGLE_PLACES_API_KEY', () => new GooglePlacesApiConnector({ apiKey: config.GOOGLE_PLACES_API_KEY!, spend }));
  paid(
    'tiktok.apify',
    config.APIFY_ENABLED,
    'APIFY_ENABLED',
    config.APIFY_TOKEN,
    'APIFY_TOKEN',
    () =>
      new TikTokApifyConnector({
        token: config.APIFY_TOKEN!,
        spend,
        ...(config.APIFY_TIKTOK_ACTOR && { actorId: config.APIFY_TIKTOK_ACTOR }),
        ...(config.APIFY_TIKTOK_USD_PER_1000 && { usdPerThousandResults: config.APIFY_TIKTOK_USD_PER_1000 }),
      }),
  );

  if (config.CRAWLER_USER_AGENT) {
    // One fetcher for both web connectors, so they share robots.txt and per-domain limits.
    const fetcher = new PoliteFetcher({ userAgent: config.CRAWLER_USER_AGENT });
    connectors.push(new WebHttpConnector(fetcher));
    if (deps.renderer) connectors.push(new WebPlaywrightConnector({ fetcher, renderer: deps.renderer }));
    else missing.push({ id: 'web.playwright', reason: 'WEB_BROWSER_ENABLED is not true' });
  } else {
    missing.push({ id: 'web.http', reason: 'CRAWLER_USER_AGENT is not set' });
    missing.push({ id: 'web.playwright', reason: 'CRAWLER_USER_AGENT is not set' });
  }
  return { connectors, missing };
}
