# ADR 0009: Control panel

Status: accepted (milestone 5)

## Decisions

**The panel reaches the API through its own server.** The API token lives in an
`httpOnly`, `SameSite=Strict` cookie set by the panel's server; a small proxy route adds
it to each call. Page scripts cannot read the token, and the API needs no CORS. The
proxy accepts changes only from its own origin. Roles are still checked by the API on
every call; the panel only hides what a role cannot use.

**UI parts are written by hand in the shadcn/ui manner.** shadcn/ui is a set of
components copied into a repo, not a library. The few parts needed here (button, card,
badge, fields, switch, dialog on the browser's own `<dialog>`) are small and plain
Tailwind, so they were written directly and no component dependencies were added. Real
shadcn components can replace them one by one later.

**One connector list.** `CONNECTOR_CATALOGUE` in `@hub/core` names every connector with
its source, tier and whether it is free or paid. The API creates a row per tenant from
it (off by default) and a worker test fails if the list and the real connectors differ.

**Zero spend holds in the panel too.** While `PAID_SERVICES_ENABLED` is false the API
refuses to switch a paid connector on or to run it, with a clear message, and the
panel shows those switches locked. This is on top of the worker's own refusals.

**Run now.** The API adds the job to the worker's queue with the same id rule, options
and priority the worker uses; both read them from `@hub/core`. The API connects to
Redis on first use, so every other screen works without Redis.

**Rate limit from the panel is a ceiling.** It can only slow a connector down; the
adaptive rate still halves on 429/403 and recovers up to the ceiling. Limiters are
shared by all tenants in the worker process, so with several tenants the last one's
setting applies. Acceptable for one tenant; per-tenant limiters come with multi-tenant
work.

**Moderator edits are their own enrichment row** (`model = 'moderator'`). The machine's
output is kept untouched beside it, and the panel shows the edit laid over it.

**Merge.** The duplicate's source links move to the kept item and the duplicate is
rejected with `metadata.mergedInto`. If the same post is collected again it is
recognised as the kept item. The status list has no "merged" value and none was added.

**Categories.** One list for worker, API and panel: the architecture's seven (beach,
hiking, food, nightlife, history, hotel, event) plus `other` for items that fit none.
Milestone 4 had used a different, longer list inside the worker; that was a mistake
found while looking at the review screen, and is corrected.

**Money is shown without a currency sign.** Costs are stored in cents as the provider
reports them (US dollars for the current providers). Nothing in the data model names a
currency yet.

## Not in this milestone

Content library, places, alerts, users and roles, audit log and takedown screens (the
API for users and the audit log exists since M1). Auto-publish rules. Containers for
the API, worker and panel, so `docker compose up` does not yet start the panel: that
is part of the deploy work in M6.
