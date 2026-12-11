# ADR 0015: M11, the place catalogue grows from collected pages

Status: accepted. M10 showed that ten places are the limit on real data: most real pages had nothing to link to, and some linked to the wrong city. Nothing here costs money.

## Proposed places

A site target can be marked "each page describes one place, of type …" (`watch_targets.places_type`): a site's attractions or cities section, followed through its sitemap. Each page collected from it is proposed as a place (`place_proposals`: the page's title, the type, the town the page was linked to, the page's address).

- **A person decides.** A proposal is not used for linking and is not shown to websites. On the Places screen it is accepted (it becomes a place; short name, names and type can be edited first), merged ("it is a place we already have": its name becomes another spelling of that place) or rejected.
- **One proposal per page, ever.** A rejected page is not proposed again. A page whose title is already the name of a place is not proposed at all.
- **No extra fetching.** Proposals come from pages the pipeline collects anyway. Marking a target that has already run proposes from what it brought in (`content_items.target_id`, new).
- **After a decision** the page the proposal came from is linked to the place (method `page`, confidence 1), and items still waiting for review are linked again.

Considered and not done: creating places automatically. A wrong place is worse than a missing one: it is public through the content API and it attracts wrong links.

## Linking again

`POST /admin/places/relink` (button "Re-check links") and every accept or merge run place linking again over items that are still being processed or wait for review. Published and rejected items are not touched.

Only the title, the stored excerpt and the hashtags are left to read, because a fetched page is deleted once summarised. So linking again only adds a link, or replaces an automatic one with a surer one. It never removes a link, and never changes a moderator's choice or a place's own page.

To make this possible, place linking moved from the worker to `@hub/core` (`place-linking.ts`), which both the worker and the API use.

## Linking rules changed

- **Names of several words take Albanian endings too.** "Liqeni i Shkodrës" is also found as "Liqenit të Shkodrës" and "Liqenin e Shkodrës"; "Kalaja e Beratit" as "Kalasë së Beratit". Regular nouns only.
- **A city inside the name of a body is not a mention of the city.** "Aeroporti Ndërkombëtar i Tiranës", "University of Tirana", an embassy: skipped when such a word stands within four words before, or two after, the name.
- **A place hierarchy was not added.** A place already carries its town as text (`city`), and linking already prefers the specific place over the town. A parent link between places would be a second source of the same fact; it can be added when a website needs "everything in Shkodër" by something stronger than the town's name.

## Checked on real pages

The two akt.gov.al targets from M10 were collected again (25 requests), with the attractions section marked as place pages:

- 10 proposals, one per attraction page, with correct Albanian names; three carry a town (Shkodër twice, Tiranë once).
- The four news items that M10 linked to Tirana because of its airport are now unlinked, and the Elbasan castle no longer links to Durrës.
- 3 of 20 items link to a place, all three checked by hand: two right (Shkodër), one doubtful ("Kisha e Shpërfytyrimit" to Tirana, from its text, at the lowest confidence). The other attraction pages link once their proposals are accepted.

The ten proposals are left undecided in the local database: accepting them is the owner's call.

## Known limits

- A town in brackets in a title ("Kisha e Shna Ndout (Laç)") is not read as the town.
- The endings cover regular nouns; irregular ones need the form added as another spelling.
- A proposal's type is the same for a whole section; a section that mixes beaches and churches needs the type corrected when accepting.
- The body-name rule knows airports, universities and embassies, in Albanian, English, Italian and German.
