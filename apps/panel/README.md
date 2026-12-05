# @hub/panel

The control panel: Next.js (App Router), React, Tailwind. Four screens in this milestone.

| Screen | What it does | Needs permission |
|---|---|---|
| Dashboard | Collected today, waiting for review, published, cost this month against budget, failing connectors, items per day | Any signed-in user. Cost and connectors: `sources:read` |
| Review queue | Card with the platform's own player or thumbnail, category, summary in four languages, place and how sure the link is. Approve, reject, edit, change place, merge, unpublish | Read: `content:read`. Decide: `content:moderate` |
| Watch targets | Add, pause, delete, filter; import from CSV; Run now | Read: `targets:read`. Change: `targets:manage` |
| Sources | Per connector: on/off, budgets, rate limit, score, spend, last runs, Run now. Frequency per data type and the total budget | Read: `sources:read`. Change: `sources:manage` |

Hiding a button is a courtesy. The API checks the role on every call.

## Run

```sh
pnpm build
pnpm --filter @hub/api start      # the panel talks only to the API
pnpm --filter @hub/panel start    # http://127.0.0.1:3000
```

Sign in with `SEED_OWNER_EMAIL` / `SEED_OWNER_PASSWORD` from `.env` (after `pnpm db:seed`).
`pnpm --filter @hub/panel dev` runs it with reload. "Run now" also needs Redis and, to
see results, the worker.

| Variable | Meaning |
|---|---|
| `API_URL` | Where the panel's server finds the API. Default `http://127.0.0.1:<API_PORT>` |
| `PANEL_COOKIE_SECURE` | `false` only when serving over plain HTTP on purpose. Default: secure in production |

## How it talks to the API

The browser never holds the API token.

1. `POST /api/session` sends the e-mail and password to the API and puts the returned
   token in a cookie that is `httpOnly` and `SameSite=Strict`.
2. Every data call goes to `/api/hub/<path>`, which forwards it to `<API>/admin/<path>`
   with the token added on the server. Changes are accepted only from the panel's own
   origin.
3. Each page load asks the API who the user is. No valid session: the login page.

## Review queue shortcuts

| Key | Action |
|---|---|
| `A` | Approve and publish |
| `R` | Reject |
| `E` | Edit title, category, summaries |
| `P` | Change place |
| `M` | Merge into a duplicate |
| `J` / `K` or arrows | Next / previous item |
| `O` | Open the original in a new tab |
| `?` | Show the list |

Shortcuts pause while you type in a field and while a dialog is open.

## CSV import

First row names the columns: `kind, source, value, city, place, schedule`. Only `kind`
and `source` are always needed; `place` is a place slug. `,` or `;` as separator. Up to
1,000 rows. Good rows are imported; refused rows are listed with their line number.

```csv
kind,source,value,city,place,schedule
hashtag,youtube,ksamil,Ksamil,ksamil,
keyword,youtube,"Berat, old town",Berat,berat,1d
site,web,https://example.al/blog,,,
```

## Third-party content

The panel shows the platform's own embed player (YouTube only, for now) or a link to
the platform's thumbnail. Nothing is copied or re-hosted. Links from collected content
are used only when they are `http(s)`; only known player addresses go in an iframe.

## Tests

- `pnpm --filter @hub/panel test`: display helpers, link safety, shortcut rules.
- `pnpm --filter @hub/panel e2e`: a browser walk through every screen against a local
  stack (API on :4000, panel on :3000, seeded owner, demo items). Run by hand, not in
  CI. First time: `npx playwright install chromium`.
- The endpoints behind the screens are tested in `apps/api/test/panel.e2e.test.ts`.

Next.js usage reporting is switched off in every script (`scripts/next.mjs`).
