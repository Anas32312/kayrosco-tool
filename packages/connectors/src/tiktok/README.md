# tiktok.apify

Public TikTok videos through an Apify actor. Tier 2 (paid provider). We never open
TikTok ourselves: no browser, no login, no direct requests to tiktok.com.

Docs checked on 5 Dec 2026. Fixtures in `test/fixtures/tiktok` are synthetic (written
from these pages, not captured), so the items marked **unconfirmed** still need one live
run to settle. No live run has been made: there is no `APIFY_TOKEN` yet.

The provider is still an open decision in the architecture document. This connector uses
`clockworks/tiktok-scraper` because it is the actor whose pages were checked. Another
actor can be set with `APIFY_TIKTOK_ACTOR`, but its input and output must match the
tables below.

## What it calls

| Step | Call |
|---|---|
| Start a run | `POST /v2/actors/{owner~name}/runs?maxItems=&maxTotalChargeUsd=&waitForFinish=60`, actor input as the JSON body |
| Wait | `GET /v2/actor-runs/{runId}?waitForFinish=60`, repeated until the run is no longer in progress or 10 minutes have passed |
| Read results | `GET /v2/datasets/{datasetId}/items?clean=true&offset=&limit=200` |
| Give up | `POST /v2/actor-runs/{runId}/abort` when the 10 minutes run out or the job is cancelled |
| `health()` | `GET /v2/actors/{owner~name}` |

Actor input per capability:

| Capability | Input |
|---|---|
| `search_hashtag` | `hashtags: [tag]` (leading `#` removed) |
| `search_keyword` | `searchQueries: [text]` |
| `account_feed` | `profiles: [name]` (leading `@` removed), `excludePinnedPosts: true` |
| always | `resultsPerPage`, and `shouldDownloadVideos`, `shouldDownloadCovers`, `shouldDownloadSlideshowImages`, `shouldDownloadAvatars`, `shouldDownloadMusicCovers` all `false` |

The payload yielded for each item is the actor's dataset row, unchanged.

## Checked against the docs

| Used | Source page | Result |
|---|---|---|
| `Authorization: Bearer <token>` | docs.apify.com/api/v2 | Confirmed. The `?token=` form is documented as less secure and is not used |
| Run actor URL, `owner~name` form of the actor id, input as body | api/v2/act-runs-post | Confirmed |
| `maxItems` caps the items charged; "does NOT guarantee that the Actor will return only this many items" | api/v2/act-runs-post | Confirmed. The connector stops yielding at `job.maxItems` itself |
| `maxTotalChargeUsd` caps the cost of the run | api/v2/act-runs-post | Confirmed. Set to 1.5 times the estimate, at least $0.10 |
| `waitForFinish`: default 0, maximum 60 seconds | api/v2/act-runs-post, api/v2/actor-run-get | Confirmed |
| Response `data.id`, `data.status`, `data.defaultDatasetId`, `data.usageTotalUsd` | api/v2/act-runs-post | Confirmed |
| Status values `READY`, `RUNNING`, `SUCCEEDED`, `FAILED`, `TIMING-OUT`, `TIMED-OUT`, `ABORTING`, `ABORTED` | api/v2/actor-run-get | Confirmed |
| Which statuses are final | api/v2/actor-run-get | **Unconfirmed**: not listed. The connector treats `READY`, `RUNNING`, `TIMING-OUT`, `ABORTING` as "in progress", only `SUCCEEDED` as success, and anything else as a failed run |
| Dataset items URL, `offset`, `limit`, `clean` | api/v2/dataset-items-get | Confirmed |
| Abort URL | api/v2/actor-run-abort-post | Confirmed |
| HTTP 429 with `error.type = rate-limit-exceeded`; error body `{ error: { type, message } }`; 401, 402 (`actor-memory-limit-exceeded`), 403 | docs.apify.com/api/v2 | Confirmed |
| `GET /v2/actors/{id}` for `health()` | none | **Unconfirmed**: this page was not read. If it is wrong, only the health check fails |
| Input fields `hashtags`, `searchQueries`, `profiles`, `resultsPerPage`, `excludePinnedPosts`, the five `shouldDownload*` flags | apify.com/clockworks/tiktok-scraper (input schema section) | Confirmed. Defaults are not stated on the page, which is why every download flag is sent as `false` explicitly |
| Output fields `id`, `text`, `createTimeISO`, `webVideoUrl`, `authorMeta.name`, `authorMeta.privateAccount`, `playCount`, `diggCount`, `commentCount`, `shareCount`, `hashtags[].name` | same page, README examples | Confirmed as example keys. The examples are excerpts, not a schema |
| Error rows `{ url, input, error, errorCode }`, e.g. `PROFILE_PRIVATE` | same page | Confirmed. Skipped, never stored |
| `data.usageTotalUsd` equals what we are charged | api/v2/act-runs-post, actor page | **Unconfirmed**. The actor is "paid per event" and "not charged for the Apify platform usage", so this field may not include the event charges. The run page also says costs can be preliminary for about 10 seconds after a run ends. Compare one real run with the invoice before trusting the recorded cost |

## Price: differs from the architecture document

The architecture document estimates $0.20 to $0.50 per 1,000 TikTok posts. The actor's
page says **"from $1.70 / 1,000 results"**, paid per event, with plan discounts. The
per-event price table was not readable, so $1.70 is the only checked number. It is the
default for estimates and can be changed with `APIFY_TIKTOK_USD_PER_1000`.

At $1.70, a run of 50 items is estimated at 8.5 cents. A hashtag checked every 3 hours
in high season costs about 68 cents a day if every run is full. Budgets in the router
are what keep this bounded; set a daily budget for this connector before switching it on.

`clockworks/tiktok-hashtag-scraper` is listed at "from $1.00 / 1,000 videos", but its
page contradicts itself ($5 per 1,000 in the FAQ), and it only does hashtags.

## Rules this connector keeps

- Only an official API or a paid provider may touch TikTok. The router's policy refuses
  any tier 3 connector for TikTok even if someone writes one.
- All download options are off. We store metadata and the link, show the video with
  TikTok's own embed, and credit the creator. Videos and covers are never re-hosted.
- Rows from private accounts are dropped, as are the actor's error rows.
- The token is read from `APIFY_TOKEN`, sent as a header, and never appears in a URL, an
  error message or a log line.
- Cursor: the actor has no "since" input that is free of charge (`oldestPostDateUnified`
  is a charged filter), so the connector asks for the newest results and drops what the
  cursor has already seen. Items already seen are still paid for.
