/**
 * Live Google place facts and reviews for display. Nothing here is written to the
 * database or object storage: results live in a small in-memory cache for a few minutes
 * and are then fetched again.
 */
import { asArray, asString, isRecord } from '../http.js';
import type { Money } from '../types.js';
import { FACT_AND_REVIEW_FIELDS, FACT_FIELDS, type GooglePlacesApiConnector } from './google-places-api.connector.js';

/** Credit for a review or photo author. Google requires it to be shown with the content. */
export interface AuthorCredit {
  displayName: string;
  /** Link to the author's Google Maps profile. */
  uri?: string;
  /** Avatar. The minimum credit when space is tight. */
  photoUri?: string;
}

export interface LiveReview {
  rating?: number;
  text?: string;
  textLanguage?: string;
  /** Untranslated text, when the API translated `text`. */
  originalText?: string;
  /** e.g. "3 months ago". Google recommends showing it. */
  relativePublishTimeDescription?: string;
  publishTime?: string;
  author: AuthorCredit;
  /** Link to this review on Google Maps. */
  googleMapsUri?: string;
  /** Link where a user can report the review. */
  flagContentUri?: string;
}

export interface LivePlace {
  placeId: string;
  name?: string;
  address?: string;
  location?: { latitude: number; longitude: number };
  types: string[];
  rating?: number;
  userRatingCount?: number;
  /** One line per weekday, in the requested language. */
  openingHours: string[];
  phone?: string;
  website?: string;
  /** Users must be able to open the source on Google Maps. */
  googleMapsUri?: string;
  /** In Google's order (relevance). Do not reorder without saying so. At most 5. */
  reviews: LiveReview[];
  attribution: {
    /** Show the Google Maps logo, or this text when space is limited. */
    provider: 'Google Maps';
    reviewOrder: 'relevance';
  };
  fetchedAt: string;
}

export interface GooglePlacesLiveOptions {
  connector: GooglePlacesApiConnector;
  /** How long a result is reused. Default 5 minutes. Keep it short: this is not storage. */
  ttlMs?: number;
  maxEntries?: number;
  /** Report cost to the router's budget and quota trackers. */
  onUsage?: (cost: Money) => void;
  now?: () => number;
}

export class GooglePlacesLive {
  private readonly cache = new Map<string, { expiresAt: number; place: LivePlace }>();
  private readonly inFlight = new Map<string, Promise<LivePlace>>();
  private readonly connector: GooglePlacesApiConnector;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly onUsage: ((cost: Money) => void) | undefined;
  private readonly now: () => number;

  constructor(options: GooglePlacesLiveOptions) {
    this.connector = options.connector;
    this.ttlMs = options.ttlMs ?? 5 * 60_000;
    this.maxEntries = options.maxEntries ?? 500;
    this.onUsage = options.onUsage;
    this.now = options.now ?? Date.now;
  }

  async getPlace(placeId: string, options: { languageCode?: string; withReviews?: boolean } = {}): Promise<LivePlace> {
    const withReviews = options.withReviews ?? false;
    const key = `${placeId}|${options.languageCode ?? ''}|${withReviews ? 'r' : 'f'}`;
    const hit = this.cache.get(key);
    if (hit && hit.expiresAt > this.now()) return hit.place;

    // Concurrent page views for the same place share one billed call.
    const pending = this.inFlight.get(key);
    if (pending) return pending;
    const request = (async () => {
      const raw = await this.connector.placeDetails(
        placeId,
        withReviews ? FACT_AND_REVIEW_FIELDS : FACT_FIELDS,
        { languageCode: options.languageCode },
        this.onUsage ? { onUsage: this.onUsage } : undefined,
      );
      const place = toLivePlace(placeId, raw, new Date(this.now()).toISOString());
      this.cache.delete(key);
      this.cache.set(key, { expiresAt: this.now() + this.ttlMs, place });
      while (this.cache.size > this.maxEntries) {
        const oldest = this.cache.keys().next().value;
        if (oldest === undefined) break;
        this.cache.delete(oldest);
      }
      return place;
    })().finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, request);
    return request;
  }

  /** Takedown or tests: drop everything held for a place. */
  forget(placeId: string): void {
    for (const key of this.cache.keys()) if (key.startsWith(`${placeId}|`)) this.cache.delete(key);
  }
}

const num = (v: unknown) => (typeof v === 'number' ? v : undefined);
const localized = (v: unknown) => (isRecord(v) ? { text: asString(v.text), languageCode: asString(v.languageCode) } : undefined);
/** Drop undefined values so optional fields are absent rather than present-but-undefined. */
function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

export function toLivePlace(placeId: string, raw: Record<string, unknown>, fetchedAt: string): LivePlace {
  const location = isRecord(raw.location) ? { latitude: num(raw.location.latitude), longitude: num(raw.location.longitude) } : undefined;
  const hours = isRecord(raw.regularOpeningHours) ? asArray(raw.regularOpeningHours.weekdayDescriptions) : [];

  const reviews: LiveReview[] = [];
  for (const r of asArray(raw.reviews)) {
    if (!isRecord(r)) continue;
    const author = isRecord(r.authorAttribution) ? r.authorAttribution : undefined;
    const displayName = asString(author?.displayName);
    // A review that cannot be credited cannot be shown.
    if (!displayName) continue;
    const text = localized(r.text);
    reviews.push(
      compact({
        rating: num(r.rating),
        text: text?.text,
        textLanguage: text?.languageCode,
        originalText: localized(r.originalText)?.text,
        relativePublishTimeDescription: asString(r.relativePublishTimeDescription),
        publishTime: asString(r.publishTime),
        author: compact({ displayName, uri: asString(author?.uri), photoUri: asString(author?.photoUri) }),
        googleMapsUri: asString(r.googleMapsUri),
        flagContentUri: asString(r.flagContentUri),
      }) as LiveReview,
    );
  }

  return compact({
    placeId: asString(raw.id) ?? placeId,
    name: localized(raw.displayName)?.text,
    address: asString(raw.formattedAddress),
    location:
      location?.latitude !== undefined && location.longitude !== undefined
        ? { latitude: location.latitude, longitude: location.longitude }
        : undefined,
    types: asArray(raw.types).filter((t): t is string => typeof t === 'string'),
    rating: num(raw.rating),
    userRatingCount: num(raw.userRatingCount),
    openingHours: hours.filter((h): h is string => typeof h === 'string'),
    phone: asString(raw.internationalPhoneNumber),
    website: asString(raw.websiteUri),
    googleMapsUri: asString(raw.googleMapsUri),
    reviews,
    attribution: { provider: 'Google Maps' as const, reviewOrder: 'relevance' as const },
    fetchedAt,
  }) as LivePlace;
}
