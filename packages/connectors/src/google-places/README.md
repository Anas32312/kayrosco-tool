# google_places.api

Places API (New). Tier 1, and the only method allowed for Google: no paid provider, no
scraping.

Docs checked on 5 Dec 2026. Fixtures in `test/fixtures/google-places` are synthetic
(written from these pages, not captured).

## The storage rule shapes everything

Places API policies: the **place ID** is exempt from caching restrictions and may be
stored indefinitely. Everything else (names, addresses, reviews) must not be pre-fetched,
indexed or stored. So:

- The connector's retention rule is `id_only`. Through the pipeline, only place IDs are kept.
- Place facts and reviews for the website go through `GooglePlacesLive`: fetched when a
  page needs them, held in memory for 5 minutes, never written to the database or object
  storage.
- Latitude and longitude may be cached for up to 30 days, then must be deleted. The seeded
  coordinates in `places.geom` are our own, not Google's; do not overwrite them from this
  API without adding that 30-day timer.

**For the legal review:** the policy page states no caching allowance for reviews or
facts. The 5-minute in-memory reuse is our reading of "fetch live with short cache" from
the architecture document. Set `ttlMs: 0` if the lawyer says no.

## What it calls

| Capability | Call | Field mask | Billed as |
|---|---|---|---|
| `search_keyword` | `POST /v1/places:searchText` | `places.id,nextPageToken` | Text Search Essentials (IDs Only): free, unlimited |
| `place_details` | `GET /v1/places/{id}` | id, displayName, formattedAddress, location, googleMapsUri, types, primaryType, businessStatus, rating, userRatingCount, regularOpeningHours, internationalPhoneNumber, websiteUri | Place Details Enterprise |
| `reviews` | same | the above plus `reviews` | Place Details Enterprise + Atmosphere |
| `health()` | `places:searchText`, 1 result | `places.id` | free |

Finding places costs nothing because the search asks for IDs only. Money is spent only
when facts or reviews are displayed.

## Checked against the reference

| Used | Source page | Result |
|---|---|---|
| `GET https://places.googleapis.com/v1/places/PLACE_ID`; headers `X-Goog-Api-Key`, `X-Goog-FieldMask`; query `languageCode`, `regionCode` | place-details | Confirmed |
| Field mask is mandatory, comma-separated, no spaces | place-details, text-search | Confirmed |
| `POST https://places.googleapis.com/v1/places:searchText`; body `textQuery`, `languageCode`, `regionCode`, `pageSize` (1 to 20), `pageToken` | text-search | Confirmed |
| Paging: all parameters except `pageSize` and `pageToken` must match the first request; at most 60 results in total | text-search | Confirmed |
| Response `places[]`, top-level `nextPageToken` | text-search | Confirmed from the examples |
| Place fields: `id`, `displayName {text, languageCode}`, `formattedAddress`, `location {latitude, longitude}`, `rating`, `userRatingCount`, `googleMapsUri`, `websiteUri`, `internationalPhoneNumber`, `types`, `primaryType`, `businessStatus` | reference/rest/v1/places | Confirmed |
| `regularOpeningHours.weekdayDescriptions[]` | reference/rest/v1/places | Confirmed from a summary of the page, not the verbatim table |
| `reviews[]` (at most 5, sorted by relevance): `rating`, `text {text, languageCode}`, `originalText`, `relativePublishTimeDescription`, `publishTime`, `authorAttribution {displayName, uri, photoUri}`, `googleMapsUri`, `flagContentUri` | reference/rest/v1/places | Limit and ordering confirmed verbatim; the field list from a summary plus the page's example |
| Which SKU each field triggers; billed at the highest SKU in the mask | data-fields, place-details | Confirmed |
| Error JSON envelope (`error.status` such as `RESOURCE_EXHAUSTED`) | usage-and-billing | **Unconfirmed**: not documented on the pages read. The connector reads it defensively and falls back to the HTTP status |

## Prices used (USD per 1,000 calls, first tier, before the free monthly cap)

| SKU | Price | Free calls a month |
|---|---|---|
| Place Details Essentials (IDs Only) | none | unlimited |
| Place Details Essentials | 5 | 10,000 |
| Place Details Pro | 17 | 5,000 |
| Place Details Enterprise | 20 | 1,000 |
| Place Details Enterprise + Atmosphere | 25 | 1,000 |
| Text Search Essentials (IDs Only) | none | unlimited |
| Text Search Pro / Enterprise / Enterprise + Atmosphere | 32 / 35 / 40 | 5,000 / 1,000 / 1,000 |

Source: Google Maps Platform pricing page. `estimateCost` ignores the free monthly cap,
so it overstates spend for the first 1,000 calls of a month. Override with the `pricing`
option when Google changes prices.

## Spend control

This connector is tier 1, and the router keeps tier 1 running when a money budget is
exhausted (architecture: "at 100% only tier 1 runs"). Its spend is bounded instead by
`billedCallsPerDay` (default 1,000, about 20 to 25 USD a day at most), which the router
enforces as a quota. Free ID-only calls do not count against it.

## Display rules (policies page)

`GooglePlacesLive` returns what the website needs to comply; the website must use it:

- Always credit the author of a review: name, profile link and photo. Reviews with no
  author are dropped by the mapper. With little space, the avatar is the minimum.
- Users must be able to open the source on Google Maps (`googleMapsUri`).
- Show the Google Maps logo, or the text "Google Maps" when space is tight.
- Reviews arrive ordered by relevance; say so, and say so if we reorder or filter.
- Recommended: show `relativePublishTimeDescription`; offer `flagContentUri` to report.
- In France the visit month and year must be shown (`visitDate`, not requested yet).

## Place IDs change

Re-checked on 12 Dec 2026 against the "Place IDs" page:

- "Google recommends refreshing place IDs if they are more than 12 months old."
- How: "by making a Place Details request, specifying only the place ID field". The page's
  example for the new API is `GET /v1/places/PLACE_ID?fields=id`; we send the same mask in
  the `X-Goog-FieldMask: id` header, as every other call here does.
- Cost: "You can refresh Place IDs at no charge". The call is billed as "Place Details
  Essentials (IDs Only)", priced at zero in the table above (`detailsCost(['id'])` is zero).
- "The `NOT_FOUND` status code indicates that the specified place ID is obsolete."
- The page says the API "may return a different place ID in the response" for some kinds
  of place. It does **not** say outright that an obsolete ID answers with its replacement,
  so the code handles both: a different `id` in the answer is stored as the new one, and
  `NOT_FOUND` clears the stored ID for a person to look up again.
- **Unconfirmed:** the HTTP status that carries `NOT_FOUND` is not on the page. The code
  takes HTTP 404 (the usual mapping).

`refreshPlaceId()` does this; the worker's daily job (`apps/worker/src/place-ids.ts`)
calls it for IDs entered or confirmed more than 11 months ago. Like every call to this
API it is refused while `PAID_SERVICES_ENABLED` is false, free or not: Google stays off
until the operator switches it on.

## Configuration

`GOOGLE_PLACES_API_KEY` in the environment; sent as a header, never in the URL.
