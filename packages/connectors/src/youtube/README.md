# youtube.api

YouTube Data API v3 with an API key. Tier 1 (official). Public videos only.

Docs checked on 5 Dec 2026. Fixtures in `test/fixtures/youtube` are synthetic (written
from these pages, not captured), so the items marked **unconfirmed** below still need one
live call to settle.

## What it calls

| Capability | Calls | Quota |
|---|---|---|
| `search_keyword`, `search_hashtag` | `search.list`, then `videos.list` for the ids found, per page of 50 | 1 search call + 1 unit per page |
| `account_feed` | `channels.list` once, then `playlistItems.list` + `videos.list` per page of 50 | 1 + 2 units per page |
| `health()` | `videos.list?part=id` | 1 unit (not metered through the router) |

The payload yielded for each item is the full `video` resource from `videos.list`, unchanged.

## Checked against the reference

| Used | Source page | Result |
|---|---|---|
| `GET https://youtube.googleapis.com/youtube/v3/search`, params `part=snippet`, `q`, `order=date`, `publishedAfter` (RFC 3339), `pageToken`, `regionCode`, `relevanceLanguage` | docs/search/list | Confirmed |
| `type=video` on search.list | docs/search/list | **Unconfirmed**: the page lists `type` but not its allowed values |
| `maxResults=50` on search.list | docs/search/list | **Unconfirmed**: the page gives no range. 1 to 50 is documented for videos.list, channels.list and playlistItems.list |
| Search response: `items[].id.videoId`, `nextPageToken` | docs/search | Confirmed |
| `GET .../videos`, `part` values `snippet,contentDetails,statistics,recordingDetails,status`, `id` up to 50 per call, API key is enough | docs/videos/list | Confirmed |
| Video fields: `snippet.publishedAt`, `snippet.title`, `description`, `tags`, `channelId`, `channelTitle`, `thumbnails`; `statistics.viewCount`, `likeCount`, `commentCount` (**strings**, not numbers); `status.privacyStatus`, `embeddable`, `madeForKids`; `contentDetails.duration` (ISO 8601) | docs/videos | Confirmed |
| `recordingDetails.location`, `locationDescription` | docs/videos | Present, but reported as deprecated. Do not rely on them for place linking |
| `GET .../channels` with exactly one of `id` or `forHandle` (may start with `@`); uploads playlist at `contentDetails.relatedPlaylists.uploads` | docs/channels/list | Confirmed |
| `GET .../playlistItems` with `playlistId`, `maxResults` up to 50; `contentDetails.videoId`, `contentDetails.videoPublishedAt` | docs/playlistItems/list | Confirmed. Ordering is not documented, so the connector stops only when a whole page has nothing new |
| Error reasons `quotaExceeded` (403), `rateLimitExceeded` (403), `forbidden` (403), `badRequest` (400), `backendError` (503) | docs/errors | Confirmed |
| Error JSON envelope `error.errors[].reason` | docs/errors | **Unconfirmed**: the page shows no JSON example. The connector reads it defensively and falls back to the HTTP status |
| API key as the `key` query parameter | getting-started | Used. Because the key is in the URL, error messages never include the URL |

## Quota: differs from the architecture document

The architecture document says "10,000 quota units a day; a search costs 100". The quota
page now describes it differently, with the same practical limit:

- `search.list` has **its own bucket of 100 calls a day**, each call costing 1.
- All other endpoints share **10,000 units a day**; the reads used here cost 1 each.
- Each extra page is another call. Quotas reset at midnight Pacific Time.

So the connector declares two buckets, `search` (100) and `units` (10,000), and the
router skips it when a job would not fit. At 100 searches a day, a 6-hourly schedule
supports about 25 hashtag or keyword targets on YouTube; more needs a quota extension
from Google or a paid provider as fallback.

## Storage and display rules (Developer Policies, section III.E.4)

- Stored API data, **including statistics such as view counts**, must be refreshed or
  deleted within **30 calendar days**. The connector's retention rule says so; the
  engagement refresh job (M3) is what keeps data inside that window.
- Do not derive new metrics from API data or replace them with our own; a metric of ours
  shown next to YouTube's needs a clear disclosure. This affects the "trending" score.
- Show YouTube as the source and do not hide the player's attribution. Embed, never re-host.
- Before embedding, look up `status.madeForKids`; for such videos tracking must be off.
- A user's deletion request must be honoured within 7 days (our takedown target is 72 hours).

## Configuration

`YOUTUBE_API_KEY` in the environment. `searchCallsPerDay` and `unitsPerDay` override the
default allowance if Google has granted more.
