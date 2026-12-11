# ADR 0014: M10, first real data

Status: accepted. Until now every test ran on made-up pages. On 2026-12-11 the free web connector read a real site for the first time, and the pipeline was corrected for what real pages look like. Nothing here costs money. YouTube is still not run live: `YOUTUBE_API_KEY` is not set.

## What was run

- **Site:** akt.gov.al, the National Tourism Agency (albania.al redirects to it). Its robots.txt allows everything and names a sitemap; no terms against automated reading were found. Six other candidates were checked and left out: one forbids data mining in its terms, one asks automated clients for a signing scheme (Web Bot Auth) we do not have, one has no robots.txt or sitemap, one is closed, one no longer resolves, and one (invest-in-albania.org) qualifies but was not chosen for this run.
- **Who we said we were:** `AlbaniaContentHubBot/1.0` with the public repository address as contact, on every request. It is set in `.env` (`CRAWLER_USER_AGENT`), not in the repository.
- **How much:** two watch targets, the site's news feed and its attractions sitemap, 10 pages each. A run is 12 or 13 requests over about two minutes (at most 6 a minute). Over the day, including repeats to confirm fixes, the site received 72 requests. Every response was 200.
- **How:** `pnpm --filter @hub/worker live:web -- <address> [pages]`. It uses the worker's own fetcher (robots.txt, rate limit, no private addresses) and adds a hard cap on requests per run. `--list` shows what a run would read without fetching any article.

## What real pages showed, and what changed

| Seen on the real site | Effect | Change |
|---|---|---|
| No `<article>` or `<main>`: the body sits in a page-builder widget, followed by a "related posts" list that is the same on every article | 4 of 10 different articles were merged as near-duplicates; menu text opened every summary | `htmlToText` looks for the article body by the markers publishing systems use (`itemprop=articleBody`, `entry-content`, `post-content`, …), then `<article>`/`<main>`, then the page's paragraphs of running text, and only then the whole page |
| `<html lang="en-US">` on an Albanian site | Every page stored as English | Clear text wins over the declared language (`pageLanguage`); the declaration decides only when the text is unclear. "Clear" counts only words that belong to one language's list, because "e" and "për" are everyday words in Albanian and Italian alike |
| Page titles end with the site's name | "… - Faqja Zyrtare e Turizmit" on every title | The site name (`og:site_name`) is cut from the end; the feed's own title is preferred when the page title merely extends it |
| The feed carries only news and vacancy notices; destination pages are in section sitemaps | A run on the home page never reaches a place page | A watch target may be a sitemap address: only that section is read |
| A sitemap lists the section's index page next to its pages | The index (a list of links) was stored as an article | A page that has other listed pages beneath it, and the home page, are left out |
| Place pages carry no `article:published_time` | 10 of 10 without a date | The date is read from the page's structured data (`datePublished`); a feed's date is used when the page gives none. A sitemap's date is "last changed" and is not used as a publication date |
| Albanian puts "the" and "of" on the end of a name: Shkodër, Shkodra, Shkodrës | "Liqeni i Shkodrës" did not link to Shkodër | `albanianForms` adds the regular endings of one-word names to what place linking looks for |
| A castle in Elbasan mentions Durrës once, far down the page | Linked to Durrës | The text counts for a place only when it names it in the first 300 characters or more than once |
| Inflected words (`turizmit`, `destinacioneve`), and pages that never say "Albania" | Real tourism articles scored as off topic | The free rule set knows the common Albanian forms, and treats a page on a `.al` site as being about Albania |
| Vacancy and procurement notices in the news feed | Would have scored as tourism content | Recognised by their standing phrases and marked not relevant (low quality score); they still reach review, where they can be rejected |
| The article's first sentence starts with its title | Summaries began mid-sentence ("… . u ndërtua në …") | A title is dropped from the body only when it stands on its own line; when the first sentence opens with it, the summary starts with that sentence |
| Pages that become no item (a copy under another address, a page fetched again) | Their fetched HTML stayed in object storage, against "summary and link, not a full copy" | Ingest deletes it, except while the item still waits for its summary |

Each row has a test built on the shape of the real page, with made-up text.

## Result after the fixes

20 pages fetched, 20 items stored and waiting for review: all with title, date, language `sq`, and a 1024-dimension vector from the local model. 16 of the 20 have an image link. 8 linked to a place before the passing-mention rule; the catalogue has only ten places, so most attraction pages (Elbasan, Pustec, Laç) rightly link to nothing.

Running again without changes: 3 requests (robots.txt, the page, the feed), nothing fetched, nothing stored.

Search by meaning on these items, with the local multilingual model: "old mosque" ranks *Xhamia Mbret* first; "a beach on a lake" and the Italian "spiaggia sul lago" both rank *Plazhi i Rallnikut* first; "flights between Albania and Armenia" ranks the air-routes article first. Scores sit in a narrow band (about 0.70 to 0.84), so a useful `minScore` is around 0.75, not 0.5.

## Known limits, accepted

- **Summaries are not translated.** The free rule set repeats the opening of the article in its own language under every language key. Translation needs the paid provider, which stays off.
- **Categories and relevance are keyword rules.** They were widened for what this site uses; another site will show other gaps.
- **Place linking still errs.** An airport named after Tirana in the second sentence links a diplomatic news item to Tirana at the lowest confidence. Reviewers see the method and confidence and can change it.
- **The place catalogue is the bottleneck.** With ten places, most real pages have nothing to link to. The site's own city and attraction sections could seed it; that is a product decision, not taken here.
- **One site.** The extraction markers cover the common publishing systems but were confirmed on one real site only.
- **The local demo database** holds the 20 real items as stored before the last linking refinement; one of them (the Elbasan castle) still shows the Durrës link.
