import type { ConnectorTier, Source } from '@hub/core';
import { TIER3_FORBIDDEN_SOURCES } from '@hub/core';

/**
 * Which methods the legal approach allows per source (architecture: "Sources and legal
 * approach"). This is code, not configuration: nobody can switch on browser scraping of
 * YouTube, Google, Meta or TikTok from the panel.
 */
const ALLOWED_TIERS: Record<Source, readonly ConnectorTier[]> = {
  youtube: [1, 2],
  // "Allowed fallback: none (official only)".
  google_places: [1],
  tiktok: [1, 2],
  instagram: [1, 2],
  facebook: [1, 2],
  x: [1, 2],
  web: [1, 2, 3],
  open_data: [1],
};

export function isTierAllowed(source: Source, tier: ConnectorTier): boolean {
  if (tier === 3 && TIER3_FORBIDDEN_SOURCES.includes(source)) return false;
  return ALLOWED_TIERS[source].includes(tier);
}
