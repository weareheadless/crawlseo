# CrawlSEO spec

The one plan for CrawlSEO. [`STATE.md`](STATE.md) says what the code does today;
this page says what it must do and how we get there. When the two differ, the
code is not there yet or this page is out of date: fix one of them in the same
change. No other document in this repository sets direction.

## Goal

> "the monthly GSC GA4 review to find holes and problematics to resolve from a high
> level point of view and use opportunities to integrate to a long term plan… SB7 so
> SEO becomes based on the brand story / which also fits the long term plan and turn
> the system into a real marketing platform." — product direction, December 2026

The owner's accepted story says who the customers are, in priority order, and what
they need. CrawlSEO maps the site onto that story, turns the gaps into a long-term
plan the owner accepts, and every month measures the plan against Search Console
and GA4 and proposes what to do next.

## Rules that hold everywhere

1. **One app, many tenants.** A tenant is data: identity, isolation, and mappings an
   outside app issued for it. No code names, branches on or special-cases a tenant.
2. **The system proposes, a person accepts.** Only acceptance creates work. Nothing
   reaches a customer's site before a person confirms it.
3. **Facts come from their record**: the owner record in WAH, the catalog for
   listings, stored evidence for numbers. Nothing recomputes or invents a fact; an
   estimate says it is one.
4. **The model owns meaning, code owns facts and the contract** (`AGENTS.md`).
5. **CrawlSEO ships first** when a shared field changes; the platform publishes it
   after. CrawlSEO's knowledge schema is strict and refuses a whole write that
   carries a field it does not know.

## Who owns what

| What | Owner | Everyone else |
| --- | --- | --- |
| Business data: profile, services, owner statements, the story (brandscript) and the order of its segments | WAH: the owner edits and accepts it in Settings | CrawlSEO drafts the story and keeps the published copy (business-knowledge revisions). Every lane (CrawlSEO, editorial, Cicero, market research…) reads that one record |
| SEO decisions: story map, plan, order, monthly review, cards | CrawlSEO | WAH shows them in CrawlSEO's order and never re-ranks |
| Articles | Editorial, from a CrawlSEO brief | Candidates come from CrawlSEO's accepted work. Editorial's coverage check only guards (it may turn a new article into an update) and never picks topics |
| Website changes | The site's own repository (site-agent sites) or the Wix bridge | They carry out accepted work and do not set SEO priority |

## The spine

### 1. The story

The owner-accepted brandscript (knowledge field `brandscript`, read only through
`readBrandscriptStory` in `lib/brandscript/story.ts`): a one-liner and customer
segments **in priority order**. Each segment has one desire; an external, internal
and philosophical problem; empathy; trusted proof; a 3-step plan; a direct and a
transitional CTA; stakes; success.

Trusted means owner-written or owner-accepted (provenance `owner_input` or
`owner_confirmed`). An AI draft shows as "draft story, unconfirmed" and drives
nothing below. **No trusted story, no story map and no plan:** the board asks the
owner to accept the story in WAH Settings, and all work shows under "Outside the
plan".

### 2. The story map

The job map (`lib/research/job-map.ts`, stored in `SiteProfile.constraints.jobMap`)
carries `jobs[].segments`, the keys of the trusted story segments the job serves,
highest priority first. **Segments name the story's heroes, and a job takes the
segment whose hero makes the search.** The hero is defined by what they want: someone
who wants what a segment's desire is about, in any type, size, place or price the
business offers, is that segment's hero, even when the search names only the product
or the place, and a demand search for something the business sells to its heroes
never gets `[]` because the segment names a narrower form of it. A research need that
a supplied page answers for a segment's hero (a guide, an agenda of makers or events,
a comparison) is that segment's research job, served by that page, even when the
business sells nothing for that exact need. Most searches serve one segment; list
another only when another segment's hero makes the search just as much. A segment
defined by a specific risk or requirement is listed only when the search voices it.
A job grounded in something the business sells (a supplied offer or a catalog page
that sells it) gets `[]`, with a reason naming who the searchers are, only when they
want an outcome no segment's hero wants (to rent where every segment buys, to find a
hospital, to visit as a tourist); it never gets `[]` because no segment names that
product, piece or form. Buyers who want a segment's outcome in another form are that
segment's heroes: a finished piece instead of having their own made or repaired, a
product instead of a service, another type, size, place or price; the job takes the
segment whose desire is nearest, with a reason naming the outcome they share.
Research and content jobs take a segment only when its hero makes the search. Brand
searches (`topic.kind === "brand"`) voice every segment. A job is a need a searcher has, never a site section or content format
such as a blog, news or resources; a content page goes to the need its text answers.
A job is grounded in a supplied offer or a catalog page the site sells: when no
measured query in the cycle expresses it, its `queries` is empty, so a new site
without Search Console still has jobs for what it sells. Under a trusted story, the
brand job (`topic.kind === "brand"`) that voices every segment is grounded by the
story itself and needs no measured query, supplied offer or page; when no indexable
page answers it, its `page` is null. Every other job keeps the grounding rule, and
without a trusted story nothing changes. The job-map call also
decides `pageTypeRules` (home, service, category, product, blog, `listing` for a page
that only lists articles or posts such as a blog/news index or an article category,
tag, archive or author page while a product/service category stays category, other,
and `action` for contact, quote, booking and checkout pages where the call to action
completes) and `excludePaths`. A `listing` rule without `*` matches only its exact
path, never a prefix; config parsing normalizes a full URL to its path and adds a
missing leading `/`, dropping still-malformed rows into `rejected` warnings (a
config rejection alone does not re-propose, and first-pass config rejections stay in
`rejected`). It still receives the page inventory so each job can name its own
`page`; it no longer proposes `pages[]`, and a job's page claim on a listing page is
dropped with a warning while the job stays, with one final sweep over the settled
map also dropping any remaining listing claim from restored or stored jobs. One page
answers one job: no two non-brand jobs name the same page, and only the brand job
may share the home page `/`. A page still named by two jobs is a whole-map issue and
joins the one-correction contract. If it remains after the correction, code settles
it without another model call: the page stays with the job that already answered it
(the stored `pageJobs` verdict for that path, else the single stored job page claim,
else the first job in the merged list); the other job keeps its demand and gets
`page: null`. The model may retire a job into a successor in top-level
`retirements: [{ slug, successor, reason }]` on the first pass or in the correction
when two jobs are one need. **Two jobs are one need only when one page answers both:**
the same thing wanted, in the same place, at the same stage, where one only narrows
the other by wording, type, size or price and has no page of its own. A product,
service or place the site gives its own category, service or place page (not a single
listing, product record or article; another language version of a page is the same
page) is its own job and is never retired into a broader one. On a retirement, code
removes the retired job, moves its queries and every verdict that pointed at it to
the successor in the same settled map, never restores
it, and reports each retirement (slug, successor, queries and verdicts moved, reason)
as `retirements` next to `retiredJobs`. The saved job map persists retirement
history as `retirements: [{ slug, successor, retiredAt, reason }]`, kept across
cycles (each cycle's retirements, including the no_job revision's, are appended),
so a chain (A retired into B, later B into C) resolves to the job that exists now.
The map grows for new demand and for a product, service or place page with no job of
its own; a refresh of an unchanged site keeps about the same number of jobs. The number
of jobs has no limit, and no job is retired to make the map smaller. Code
checks that every trusted segment is
the first segment of at least one non-brand job, that a trusted story has a brand job
(topic.kind brand) voicing every segment, that no two non-brand jobs name the same
page (the brand job may share only `/`), and that no job is a blog, news or
resources section. The format check reads only the job's slug and topic name, never
the statement or who; a format word passes only when it comes from the name of the
supplied offer the job sells and that offer names something beyond the section
word. A stored job that fails the format check is retired before the refresh: it is not sent in `previous` and is not
required by the carried guard; every carried verdict that points at it (demand or
context) goes back into this cycle's tranche to be judged against the current jobs
(reported as `retiredJobs` with its slug and released queries), and page-job
verdicts that point at it are re-judged. A failed check joins the existing
one-re-proposal contract and is reported if it remains. Every follow-up call (the correction re-proposal and the
no_job revision) returns only the jobs it adds or changes; code merges them into the
current list by slug (a returned slug replaces that job, a new slug is added, an
omitted job stays; a carried job the correction still omits is restored only when
it is not retired, its stored definition has decided segments, a non-empty list or
`[]` with its reason, otherwise the run fails and the stored map stays), applies
named retirements before carrying verdicts, settles any remaining duplicate page
claim after the correction, and runs the whole-map checks on the merged list:
carried demand owned or moved to its retirement successor, every segment led by a
non-brand job, a brand job, no format job, one page per job, and no verdict pointing
at a job missing from the map.

Under a trusted story the job map is proposed by the story, not by the page
inventory: one call per segment, in story order, proposes that segment's jobs (the
needs its hero searches, every offer that hero buys, the research a page answers
for that hero), keeping, revising or retiring the stored jobs whose first segment
it is; then one site call proposes the brand job, the jobs no segment's hero makes
(`[]` with who searches) and the site config. Each call sees every offer, the
tranche, the whole inventory (path and title above 120 pages,
`JOB_MAP_COMPACT_PAGES_THRESHOLD`) and the other units' jobs by slug, statement,
page and segments, so it never duplicates them. An answer is bounded by one
segment's jobs, whatever the size of the site. There is no merge call: the units
together are the first pass, and the one correction, carried-job, listing and
page-claim rules above apply to it unchanged. A unit whose call fails on every
account is sent once more; if that fails too the run fails and the stored map
stays. Without a trusted story the map
is one call.

After the job map is settled, a separate page-job call (`pageJobsCall`) assigns every
indexable page in the cycle's tranche to the one job whose searches the page is
written to answer, or `null` with reason `utility` (legal, account, cart, search,
thank-you, or a page that only lists articles such as a blog index, category,
archive or tag page) or `no_job`. A `null` verdict also carries a `note`: for `no_job`
one sentence naming the page's topic and who searches it and why no supplied job or
story segment covers it; for `utility` what kind of utility page it is. Generic
rules only: judge each page by its title, h1 and meta description, never by its URL
folder or neighbouring pages; a catalog record does the buy job of what it sells; a
page about the business itself (about, team, reviews or testimonials) answers the
brand job; a job's own page (`jobs[].page`) is that job's page and is not re-judged;
listing pages are not sent to the page-job call at all.
The tranche holds every page that needs a verdict and goes to the call in batches,
so a whole-site crawl is judged in one refresh. An unchanged page keeps its verdict
while its path, title and job still exist, and a retitled page or a page whose job
was retired is re-judged. A job that hands a page to a job new in this map (the page was its own
page or judged to it) is split: every page judged to it is re-judged, so a
translation or a record of the new job's product, place or type follows the new job.
Every tranche page must be answered once with a known slug or `null`
plus a reason and, for `null`, a note; a failed contract re-proposes once with the
recorded reason. A batch whose call fails (an empty answer at the output limit, a
timeout) is sent once more as two halves, here and in the verdict batches; a half
that fails again is a failed call for the save gate. Verdicts, with their note, are
stored as `pageJobs` on the job map.

Pages the page-job call leaves `no_job` go back once to the job map as
`pagesWithoutJob` (path, title, h1, description), and with them, computed by code,
every category or service page (by `pageTypeRules`) judged to a job whose own page
is another page and is not a translation of a job's own page (locale prefix
removed), marked `foldedInto` that job: the product, service or place it lists is
its own job unless one of the two pages answers both needs, and a folded page the
revision gives no job keeps the job it was judged to. Its page inventory is only those
pages; the settled jobs arrive in `previous` with their own pages. The revision adds the jobs they
answer (zero-query allowed when grounded in the supplied offer or page), decides
their segments as for any job (`[]` only with a reason naming who the searchers
are), and is checked by the same job-map contract and one re-proposal. A page that was a job's own page (`jobs[].page`) before this revision and
loses that ownership when the revision retires the job or moves it to another page
keeps a page-job verdict in the same run, pointing to the job that owned it or, when
that job retired, its retirement successor, with a reason naming the owner and, when
retired, the successor and retirement reason (for example `<owner> retired into
<successor>: <retirement reason>`). Home, action and listing pages keep their own
attribution rule instead; no extra model call is made. Then only
those pages are re-judged against the revised jobs under the same note contract, and
searches landing on them are judged against the revised jobs in the same run (Search
Console only). A page still `no_job` stays `off_story` with basis `no_job`; an
`off_story` attribution with basis `no_job` reports that note as its reason (`no_job`
is only the fallback for a carried verdict from before notes existed), and any other
`off_story` page reports its job's reason. A page with neither a job nor a page-job
verdict (and not home, action, listing or excluded) is never reported `off_story`
with reason `no_job`: it is listed with its path in the run's issues (a non-blocking
warning, carried in the dry run's `pageJobsIssues` and `attributionIssues`) and,
when it has no evidence segment, attributed as `unjudged`.
Every verdict batch shows each query the page it lands on most (path and title) as
context for what the site offers under that name; the query's own words still
decide the verdict.

**Save gate.** A refresh saves the job map only when the final map — after the
correction and the no_job revision — passes the job contract checks over all jobs,
the whole-map story checks (segment leads, brand job, carried jobs owned directly or
through a reported retirement, orphaned verdicts, one page per job with only the
brand job allowed to share `/`, the format check over slug/topic name whose format
word must come from a
supplied offer naming more than the section) and a final map whose `pageTypeRules`
and `excludePaths` arrays exist, with at least one valid `pageTypeRules` rule when
the inventory has pages other than `/`, and when every
story-map call in the refresh succeeded (job map, verdicts, page jobs, the no_job
revision and re-judge, and the verdict refresh). Rejected rows, deferrals and
page-level page-job issues stay warnings. When the gate refuses and a stored map
exists, nothing is saved: the month's taxonomy and topic map are built from the
stored map, the run completes, and the result carries
`jobMapRefresh = { status: "refused", issues }`. Without a stored map a refusal
fails the run as a failed proposal does. `scripts/story-map.ts` in execute mode
exits 1 on a refusal; the site cycle reports the topic-map stage as failed with
`job map refresh refused (N issues); topic map built from the stored job map`, while
the completed run keeps the cycle from re-proposing for the rest of the month and
the bundle and monthly review still run. The dry run reports the gate's verdict.

Story attribution is computed, never stored (`lib/research/story-pages.ts`), from
the job map, the trusted story's segment keys, the latest crawl's indexable pages
and 90 days of Search Console query × page impressions:

- **Intent jobs:** the jobs whose `page` is this page plus its page-job verdict.
  `segments` are those jobs' segments in story order. Action pages come before
  excluded, utility and no_job: they get basis `action` and serve every trusted
  segment, so a contact or booking page judged utility or no_job, or matched by
  `excludePaths`, is still the conversion step for every segment. Home gets basis
  `home` and serves every trusted segment ahead of utility and no_job. Role is `action` for action pages, else the target job's stage, else the
  verdict job's stage, else the page type (`product`/`category`/`service` → `offer`,
  `home`/`blog`/`other` → `entry`).
- **One page identity:** a page's path is its declared canonical target when the
  crawl recorded one, then has query and fragment dropped, the path normalized,
  and a leading locale segment (any published locale code, `/es`, `/en`, `/pt-br`)
  folded to its source page. Query variants, canonical targets and translations
  therefore collapse to one attribution record and one plan slot; a translation
  is listed as a variant sub-row under the source slot. Locale folding is applied
  to job pages, page-job verdicts and traffic too, so a translation's impressions
  belong to its source page. Conflicting page-job verdicts for translations of
  one page fold conservatively: a verdict answering no story segment (a null job,
  or a job with no story segment) is decisive, so a rental verdict on a
  translation cannot become a sale page in the plan; otherwise the source path's
  verdict wins, then the lexicographically first path.
- **Evidence:** only impressions from judged non-brand queries whose verdict ties
  them to a job count (a `demand` verdict, or a `context` verdict with a job).
  Queries judged noise, `out_of_market`, job-less context or not yet judged do not
  enter the denominator; brand jobs are skipped entirely. A job without segments
  still counts in the denominator as no segment. Evidence starts at 10 of those
  job-tied impressions; a segment counts at 25% or more. Evidence segments, judged
  impressions and shares are reported beside intent, never merged into it. A page
  with no intent job takes its evidence segments (the searchers placed it), basis
  `evidence`. A listing page is `utility` with no segments unless its job-tied
  evidence reaches the threshold, when it takes its evidence segments.
- **Status:** `excluded` matches `excludePaths`; `utility` is a null page-job verdict
  with reason `utility` and no evidence; a null page-job verdict with reason `no_job`
  stays `off_story` with basis `no_job`, reason its note (or `no_job` for a carried
  verdict from before notes); `off_story` otherwise has no segment from intent or
  evidence while it has a job or evidence (a job that voices no segment, or traffic
  that voices none), reporting that job's reason; `unjudged` has neither a job nor a
  page-job verdict and no evidence segment, and its path is listed in the run's
  issues rather than invented as `off_story`;
  `not_ranking` has segments and no evidence; `ranking` has evidence segments
  overlapping the page's segments; `wrong_audience` has 10+ job-tied evidence
  impressions and none of their segment shares reaches 25% for the page's segments,
  so the job-tied searches that reach it voice only other segments. Noise,
  `out_of_market` and job-less context traffic cannot make a page `wrong_audience`.
  Nothing with segments is outside the plan.

`next` is no longer stored: an entry or guide page's `next` is its segment's main
offer page; an offer page's `next` is an action page.

The attribution rules are identical for every tenant and their constants live in
one place. `scripts/story-map.ts --dry-run` writes every page's attribution and
reports the page-job call's timing, tranche sizes and re-proposal reason;
`--no-search-console` drops Keyword rows from both the job-map input and evidence so
a new site is simulated.

### 3. The plan

Every page with segments is a slot in the plan, including a page that has no
impressions yet, because the plan's job is to make it rank for the segment it
was written for. Holes are what stands between a segment and a working path from
search to the offer to the call to action. The plan is the story attribution put
in order. Its **slots** are the pages with segments, plus the new pages a hole
calls for. A slot takes the highest-priority segment its page serves (a card with
no target page takes its job's highest-priority segment), and its role. A job's
segment is its highest-priority segment in the current story order; a page's
segment is the first of its segments in that order. Role order is entry, guide,
offer, action; a job's role is `jobStageRole(job.stage)`. Slot order is computed
when the plan is read, never stored or hand-sorted:

1. segment priority in the current story order (null last, shown as "Outside the
   plan", so `off_story` never leads);
2. role: action, offer, guide, entry;
3. demand, highest first: a job item takes its job's demand queries' 28-day
   Search Console impressions on any page. A job's demand queries are the union,
   deduplicated by normalized query, of its demand verdicts, its mapped `queries`,
   and every Search Console query landing on a page the job answers (its own
   `page` and its attributed pages, canonical and locale variants folded); a
   segment item takes the sum over the segment's buy-stage jobs; a page item takes
   the page's 28-day impressions; without Search Console data, the stored bundle's
   keyword volume for those mapped queries, labelled an estimate; no number at all
   sorts last;
4. urgency: click loss on the item's pages, previous 28 days minus current,
   floored at 0;
5. key.

The owner changes the order by reordering segments in WAH Settings or by
dismissing items, and in no other way. CrawlSEO only reads the order of the
trusted story's segments; the WAH half owns the editor.

No trusted story (`readBrandscriptStory` not trusted) or no stored story map
proposes no hole items and leaves existing open hole items alone; the plan read
returns an empty plan with that reason.

Stored queries are cleaned before they are measured or saved: a trailing
funnel-stage annotation such as `informacional - tofu`, `transaccional - bofu`,
`comercial - mofu`, `navegacional - mofu` or `(TOFU)` is removed at GSC
ingestion, evidence projection and job-map/topic-map read time, and a query that
is only a label is dropped. The buyer query, its words and their order are never
altered; only the pipeline annotation is stripped. This rule is generic for every
language and tenant (`lib/funnel/query-hygiene.ts`).

A **plan item** is work the owner accepted in a slot, kept across months and
measured by every review. Items come from two sources. Code finds holes in the
map, using the latest completed crawl's indexable pages, its internal followed
`AuditLink` rows and Search Console (Page and Keyword tables); it calls
`attributeStoryPages` and never recomputes attribution. A link target is resolved
through one redirect hop (`AuditPage.redirectUrl`). Plan comparison uses
`resolvePlanPathKey` (`lib/plan/identity.ts`): the page's crawl canonical target
when present, query and fragment dropped, path normalized, and a leading locale
segment folded to its source page, so query variants, canonical aliases and
translations are one plan page. Slots show the folded source page and carry its
translations as variant sub-rows. `pageIdentity` (`lib/opportunities/page-identity.ts`)
stays the monthly-evidence identity and keeps its query semantics.

| Hole | Target (one item each) | Segment | Role | Measure | Done when |
| --- | --- | --- | --- | --- | --- |
| `not_ranking` | `job:<slug>` for the job's `not_ranking` pages with the ranking measure (a page's job is its `job`; action and `product` pages are left out); a `not_ranking` page with no job: its url | the job's (page's) segment | the job's (page's) role | the group's `not_ranking` pages, action pages left out (count) | 0 |
| `unlinked_product` | `job:<slug>` for `product` pages with segments that are not indexable or not linked from the job's own hub page (`jobs[].page`, through one redirect hop); a page with no job: its url | the job's (page's) segment | the job's (page's) role | those product pages (count) | every product page is indexable and linked from its job hub |
| `wrong_audience` | the page url | the page's segment | the page's role | the highest share of the page's judged non-brand impressions among its own segments (90 days, as phase 1) | the page's status is `ranking` |
| `off_story` | the page url | null | the page's role | the page's 28-day Search Console clicks | the page's status is anything but `off_story`, or it is gone from the crawl |
| `missing_page` | `job:<slug>` for a `serves` job with at least one demand query in the job-demand union above (demand verdict, mapped query, or a query landing on its page) and one segment that no indexable page answers (no attribution has it in `intentJobs`) | the job's segment | the job's role | 28-day Search Console impressions of the job's demand queries, any page | an indexable page has the job in `intentJobs` |
| `missing_page` | `segment:<key>` when no indexable page with role `offer` serves the segment | the segment | offer | indexable offer pages serving the segment (count) | at least 1 |
| `no_next_step` | `job:<slug>` for the job's pages with segments and a role before action that link to no page sharing one of their segments with a later role; a page with no job: its url | the job's (page's) segment | the job's (page's) role | those pages (count) | 0 |

Product/item detail pages (`pageType === "product"`) are not measured on ranking:
they need to be indexable and linked from their job's own hub page, so they
produce no `not_ranking` hole even with no impressions; an indexable product page
its job hub does not link (or a crawled non-indexable product page owned by the
job) is an `unlinked_product` item. A product page whose attribution serves no
segment (off_story, utility, excluded or unjudged) is left out of
`unlinked_product`: its `off_story` item is the only plan item, and its folded
locale verdict follows the conflict rule above, so an off-story listing is never
also a planned product-to-hub item. Hubs, categories, services and content pages
keep the ranking measure; a service-only site with no product pages has no
`unlinked_product` item. Brand jobs (`topic.kind === "brand"`) get no
`not_ranking` or `missing_page` item: evidence skips brand searches by design.
Direct contact links — `tel:`, `mailto:`, `sms:`, `whatsapp:` and messaging
destinations such as `wa.me`, `t.me`, WhatsApp or Telegram hosts — are conversion
steps: the crawler stores them in `AuditLink` even when they are not http(s)
pages, the plan counts a page with one as having a next step for its segments,
and they are never page targets for the outside-crawl unknown check or for
`AuditPage.internalLinks` coverage. For `no_next_step`, a hole needs
evidence: a page's links are complete when the crawl stored as many distinct
internal targets for it as `AuditPage.internalLinks`. A page with a next step
among its stored links has one, even if its links are incomplete. Evidence
covers the targets too: each internal followed target resolves through one
redirect hop first. A page with complete links and no next step is a
`no_next_step` page, including a page with `internalLinks` 0, only when every
one of those targets is in the crawl; a next step found among crawled targets
still counts. If any target is outside the crawl, or its links are not stored,
the page is unknown: no item, and it never closes an item.
`AuditLink` records internal followed links and stored contact links; it does
not record whether a link sits in navigation, footer or content, so every
internal followed link counts and any direct contact link is a next step.
The plan read, the CLI and the board's Plan section show link coverage in one
line: pages with segments, complete, links not stored, links to pages outside
the crawl. Keys are stable and never contain a priority: `<hole>:<target>`,
where target is the url, `job:<slug>` or `segment:<key>`. An item stores the
pages it covers so the board can list them.

A **baseline** is `{ value, window: { start, end }, source }`, set when the item
is created and never changed. Search Console windows end on the latest date with
Search Console data for the site: 28 days (`BOARD_EVIDENCE_WINDOW_DAYS`), 90 for
`wrong_audience`; crawl measures are dated by the crawl (start = end = the
crawl's completion date, source names the crawl id).

**Refresh** is one function, run at the end of the crawl job, at the end of the
job-map refresh and by `scripts/plan.ts`: it upserts a proposed item for each
hole found; a dismissed item stays dismissed and is never re-proposed; an
accepted open item whose hole is gone becomes done, while a proposed item whose
hole is gone becomes `closed` (no longer detected), never done; a done or closed
item whose hole recurs reopens (a done item carrying its acceptance returns to
accepted, otherwise proposed); an open `no_next_step` item stays open when its
page's link evidence is unknown; open items get their current segment, role and
pages, never a new baseline. A legacy done row with no accepted decision whose
hole is gone becomes closed on the next refresh. An
`unjudged` page gets no plan item and never closes an item: its open items stay
open until the next cycle's page-job tranche judges the page, for every tenant
with no config or flag. On every
refresh, read from the saved job map rather than a same-process hook, an open
item keyed `<hole>:job:<retired slug>` follows the saved retirement history to
the job that exists now and moves to `<hole>:job:<successor>`, keeping status,
decision and baseline; the refresh never closes an item because its job retired.
When a retired job's open item and a row already at the successor key share the
same hole key, one row survives: a dismissed or done row at the successor key is
never reopened, a non-hole (review) row is never displaced, an accepted decision
beats a proposed item, and equal standing keeps the oldest baseline (earliest
`createdAt`, then the row already at the successor key); the survivor keeps its
status, decision and baseline and the other row is removed with its decision and
baseline discarded. The refresh result lists every collision (successor key,
kept row id and status, each discarded row id, old key, status, decidedBy and
decidedAt), and the CLI and worker log print it. `scripts/plan.ts --site
<id> [--dry-run] [--segment-order <key,…>] [--story-map-file <json>]
[--no-search-console]` refreshes and reads the plan for one site; `--dry-run`
writes the would-be items and ordered plan to JSON and never queries the
`PlanItem` table.

**Open Opportunity cards** are assessed on every plan read (`lib/plan/cards.ts`)
and returned as `cards` by the plan read and CLI dry run; the stored card status
is never changed by code:
- a card's target page and query come from its stored structured fields
  (`recommendationDecision.target`, canonical `targets`, a single
  `scoreInputs.worth.targetPages`, the `O1`/`O2`/`O10`/`O5` dedup identity, never
  its title or summary), resolved through the plan key; a card with several
  scored target pages has no single target page;
- a card whose stored query carries an old funnel-stage label is stale
  query-hygiene residue and is dropped from the plan (`state: dropped`);
- a card is attached to the job owning its target page when that page's
  attribution serves a segment (`state: attached`, `jobSlug`, `segment`); a
  target that is `off_story`, `utility`, `excluded` or `unjudged`, a no-segment
  job, or a card with no single target page and no job (decision `topicSlug`,
  then query verdict job) serving a segment is outside the plan
  (`placement: outside`);
- duplicates on the same job (or both outside), target page and action kind
  collapse to one survivor (`state: duplicate`, `duplicateOf`); action kind is
  the decision's `kind` or scored `intervention`, then the detector's own type
  (update-like rank, striking-distance, content-gap and fact cards share
  `update`); technical cards with the same action kind and an overlapping cited
  crawl defect type are one sitewide fix and collapse even across exemplar pages.
  A survivor prefers `in_progress`, then `accepted`, then `detected`, then the
  oldest card and id, and lists its collapsed ids;
- a technical card (`O7`/technical kind) whose cited `onpage_crawl` issue type is
  absent at its target in the latest crawl, or whose target page is not indexable
  in the latest crawl, is flagged `no longer reproduced`; a business-fact card
  (`O6`) whose `targetCheck.quote` is absent from the latest crawl copy at its
  target (or whose target page is absent/not indexable) is flagged the same way;
- a date-bound card whose `expiresAt` is past the read time is flagged
  `expired`. Flags never accept, dismiss or otherwise change a card.

The monthly review turns opportunities into proposals: an improvement to a slot's
page, or a new page for demand no page serves.

`PlanItem` (Prisma model, per site) holds `key`, `segment` (nullable only for
`off_story`), `role`, `targetUrl` or `newPage`, `jobSlug`, `pages`, `source`
(`hole` or `review`), `hole`, `measure`, `baseline`, `doneWhen`, `status`
(`proposed`, `accepted`, `dismissed`, `done` or `closed`), `decidedBy`, `decidedAt`,
`projectId`, `siteId`, `reviewId` (null for holes), `createdAt` and `updatedAt`,
unique on `(siteId, key)`. `done` means an accepted item whose check now passes;
`closed` means a proposed item whose hole is no longer detected. On the board a person accepts or dismisses an item:
`proposed → accepted` or `dismissed`, `accepted → dismissed`; done is set by code
only, and `decidedBy` is the signed-in user with `decidedAt` now. Accepting
records the decision only: it creates no task. Work reaches the site through the
monthly review's initiatives and their cards (phase 3). Accepting an initiative
accepts the item it proposed. Code marks a hole item done when the hole is gone
after a crawl or map refresh. Changes to an accepted item go through
`MonthlyWorkAdvice` with `targetType: "plan_item"`, decided by the owner.
`MonthlyInitiative.planItemId` names the item; null means outside the plan.

**Board order**:

1. blockers: a technical issue that stops a mapped page being crawled or indexed
   (status 4xx or 5xx, `noindex`, robots block, canonical to another URL), or any
   technical card while `foundationsGate` holds;
2. slots in plan order;
3. "Outside the plan": pages that serve no segment, and work with no page or job
   in the map.

Traffic loss sets urgency inside that order, never importance. A page that is
losing traffic but serves no segment stays outside the plan. The phase 2 board
shows the plan in this order (minimal; phase 4 folds it into slots): each item
with its segment, role, hole, target, measure, dated baseline, current value,
status and Accept / Dismiss on open items; off-story items collapse under
"Outside the plan" with a count and each page's attribution reason (the page-job
note for basis `no_job`, else the job's reason); estimates are labelled.

### 4. The monthly review

It runs on the 2nd for the whole previous month; only a review whose cutoff is on
or after the month's last day stands. One analyst call
(`lib/reports/monthly-review-analyst.ts`), with every cited number checked against
the pack; a failed review is stored as failed and never shown as current. The pack
carries the plan: every item with its measure, baseline and current value. The
analyst:

- gives every accepted plan item a status (`on_track`, `behind`, `done`, `blocked`
  or `not_started`) backed by a cited claim;
- reads the month's Search Console and GA4 trends from the top down for holes and
  problems, and turns opportunities into plan proposals: a new item, or stop, close
  or change on an existing one;
- proposes zero to five initiatives, ranked by business value in the owner's
  accepted story and goals: demand creation, capture and recovery weighed against
  current work, timing, confidence, effort and opportunity cost, with `priority`
  saying why each sits where it does. Offers without impressions are inspected.
  Zero is a stated hold naming the evidence needed. Each names its plan item key,
  an item it proposes in the same review, or `outside_plan` with the reason. Code
  checks facts and shape and never re-ranks;
- places every open card exactly once, as today.

A later valid run for the same month replaces the proposal: an undecided
initiative it no longer proposes loses its open cards and is deleted, or is set to
`withdrawn` (decided by `monthly-review`) while a closed card still names it; the
same key proposed again restores it. Only the latest valid review's initiatives
can be accepted, parked or rejected.

### 4.1 Market research

Market meaning is an AI job; code runs the tools, checks evidence, holds budgets
and keeps history. Two sources feed the monthly review, and nothing else
researches the market:

- **Weekly investigation** (wh-evidence, asked by WAH once per customer per ISO
  week). WAH derives a neutral scope (category, geography, language) from the
  accepted profile with its own AI call, so no business name, audience or service
  reaches the investigator, and pins the exact request so a lost response replays
  it. The investigator chooses its searches and reads; every claim quotes a
  document read in that run. It keeps a standing picture of the market (state,
  thesis, regulation, forces, segments, catalog) re-verified against the previous
  run, and reports this period's change apart. A refusing gateway account moves
  the call to the next one; only the account that answers is metered.
- **Monthly bundle** (CrawlSEO, DataForSEO, once per site): dated, comparable
  demand for the plan's queries with the same months last year.

The pack carries both (`market_evidence.demand_trends`, the weekly evidence as
attributed leads). The analyst compares them with Search Console, GA4, SERPs and
competing offers; keyword volumes are estimates, a rise from zero has no
percentage, and missing rows are not absence. New audiences are hypotheses for the
owner, joining the story only as a segment the owner adds in WAH.

### 5. The board

The site's board is CrawlSEO's plan in order: one card per job (plus segment-level
items such as `missing_page:segment` and a page with no job), in the plan's order
(story segment priority, then the plan's own item order). The board shows
CrawlSEO's order and never re-ranks. Each card shows only the first unfinished step
of the fixed ladder — findable (indexable/linked), exists (page for the job), right
audience, leads to the offer/next step, ranks — with later steps collapsed under
the card. Code maps each hole onto the ladder (`unlinked_product` → findable,
`missing_page` → exists, `wrong_audience` → right audience, `no_next_step` → leads
to the offer, `not_ranking` → ranks). Each step names a fixed action type and the
done check code runs (the item's measure and `doneWhen`), in plain words for the
owner and as structured fields for an agent. Owner-facing text uses plain words
only (card title, step, what to do, done when, now vs baseline, pages, an
opportunity card's title and plain state "new", "accepted", "no longer seen in
the latest crawl", "expired"); machine strings (plan keys, action type and
opportunity type codes, crawl ids, role labels) sit behind one collapsed "Details
for agents" per card.

Open Opportunity cards show under the job card they attach to; duplicates fold
under their keeper; `no longer reproduced` and `expired` show as such. Outside-
placement cards and `off_story` items sit in "Outside the plan", folded. "This
month" shows the 3–5 jobs to work now: until the monthly review's pick (phase 3)
lands, the first 3–5 jobs in board order that have an open step, and the code marks
where phase 3 plugs in. Everything else is folded. The agent queue exposes only
accepted cards, in board order, with action type, target and done check (the MCP
tool `seo_get_plan_queue`). A site without a trusted story shows the no-story
prompt asking the owner to accept the story in WAH Settings.

A card names its target page or new asset, the action, its evidence with dates, the
expected outcome, effort and confidence, and for timely work `whyNow` and an expiry.
The plan read carries the same open-card placement and flags (`cards`), and the
Plan section lists job-attached cards and puts unowned or off-story cards under
"Outside the plan".
An article idea also names its target query, the measured volume or "unmeasured",
what existing pages already cover, the angle, and whether it is a new article, an
update or a hub. An investigation is a card state for a question only the owner or
an expert can answer once the evidence is read; it is not a separate pipeline.

### 6. Briefs

A brief for a mapped page (agent task, Wix page or article) carries the slot's
segment and role, the `next` page and the link to it, the segment's story (desire,
problems, plan, CTAs, stakes, success) and trusted proof only. The draft is checked
against the SB7 checklist (`SB7_ELEMENTS`) for its role. An answer-first AEO page
takes the story lightly: the answer first, one CTA, trusted proof. A page outside
the map gets a brief without a story.

## From acceptance to outcome

`proposed → accepted → task → prepared by an agent → confirmed by a person →
delivered → measured`

Only acceptance creates a task, and agent preparation never publishes. Once a
person confirms delivery, the agent does the mechanical steps without asking again.
A new Wix page is the one manual step: Wix has no page-creation API, so the person
creates the blank page at the route the task names. Page edits are measured on
Search Console 28 days later, and the result feeds the next review.

Wix delivery follows the bridge's `docs/PAGE_DELIVERY.md`: packets in HEAD only and
no `BODY_END` mount, then `seo-tags`, then `publish-site --apply` after every write,
then a check of the live page. See [`wix-delivery.md`](wix-delivery.md).

## Cadence and cost

| When | Runs |
| --- | --- |
| Daily | knowledge refresh; one whole-site crawl per site; the crawl-history prune |
| Weekly | Search Console and GA4 refresh, opportunity refresh, research sweep, outcome measurement, read-only marketing assessment of every exact platform mapping |
| Monthly | job map and story map refresh, one DataForSEO bundle per site, the monthly review on the 2nd |
| On events | new-site bootstrap, accepted-work follow-up, AEO re-ask after delivery |

One DataForSEO bundle per site per month, stored and reused; weekly work never
calls DataForSEO. Every paid call has a cap and a receipt; a failed or partial run
is recorded, not retried at full cost. Raw payloads, evidence, costs and receipts
are stored.

**The crawl covers the whole site**, in every language, the same way for every
site. It queues the pages Search Console shows traffic for, every sitemap URL, every
hreflang alternate and every internal link it may follow. It obeys robots.txt and
never follows a `nofollow` link, a link on a page whose robots meta says `nofollow`,
or the CDN's reserved `/cdn-cgi/` path. The engine's 2,000-page ceiling only stops an
endless URL space; a crawl that reaches it counts as capped, and the monthly review
says so.

**Crawl history** keeps what the monthly review reads, which compares consecutive
crawls. Every crawl of the current and the previous calendar month keeps its pages,
links and issues; in an older month only the first and the last crawl keep them. Any
other crawl keeps its summary row (dates, page and issue counts, health score) and
loses its page, link and issue rows.

Never: a quota of ideas, an invented opportunity, a keyword-volume gate, a news
summary with no business action, an article idea that rewords an old
recommendation, or question coverage shown as AEO visibility (that comes from
measured observations only).

## Build

Each phase ships on its own, CrawlSEO first, and is proven on Susi MacDonald and
Atelier Harmonie (both with an accepted story) before it counts as done. A release
or lane change is proven on a disposable tenant, never on a customer.

| Phase | Builds | Done when |
| --- | --- | --- |
| 0 Align | This spec; contradicting docs removed; Wix delivery HEAD-only: no code creates a `BODY_END` entry, and `publishDeliveredPages` and `finalizeDeliveredPage` write `seo-tags` before they publish | No other doc sets direction; no writer of a `BODY_END` entry is left in `lib/`; a test asserts writes → `seo-tags` → publish → live check |
| 1 Story map | `jobs[].segments` under the hero rule (a job takes the segment whose hero makes the search; a research need a supplied page answers is that hero's research job; a job grounded in something the business sells gets `[]` only when its searchers want an outcome no segment's hero wants, never because no segment names that product, piece or form; buyers wanting a segment's outcome in another form take the nearest segment with a reason naming that outcome; research and content jobs take a segment only when its hero makes the search; `[]` only with a reason naming who the searchers are), `pageJobs` with the page-job call in batches (a failed page-job or verdict batch sent once more as two halves), its null-job note contract and the no_job revision pass, retirement history saved on the map (`retirements`: slug, successor, retiredAt) and kept across cycles so a chain resolves to the job that exists now, the whole-map story checks including the slug/topic-name format check whose format word must come from a supplied offer naming more than the section and which retires stored format jobs before the refresh (releasing their carried verdict queries back to the tranche, re-judging pages that pointed at them and reporting `retiredJobs`), the save gate (final map checks and successful calls; refused refresh keeps the stored map and completes the run from it), the deterministic story attribution (`lib/research/story-pages.ts`, home and action before utility and no_job) and `scripts/story-map.ts`, which exits 1 on a refusal; no stored `pages[]`; the drafter stops writing `searchStages` | On both sites the save gate would save; every indexable page has segments and a status, or is excluded or utility; every trusted segment is led by a non-brand job and every trusted story has a brand job; every page in an off_story/no_job basis (with its note as reason) has searchers who want what no segment wants; every page selling property carries a segment; no job is a blog, news or resources section without a real supplied offer naming it; Atelier's agenda pages (fr and en), /objets-deco, /, tapisserie posts, products and upholstery/how-to posts carry the same on-story answer in the GSC and no-SC runs; Susi's buying-process, risk, scam and vet posts and /desarrollos-irregulares lead pre-deposit-due-diligence, /about and /testimonials serve every segment, blog category pages are utility, and the hospitals guide, rentals and tourism posts stay off_story with a reason naming who searches; Atelier's lamp product pages lead with luminaires; Susi's city condo pages lead with budget-condo-buyers; every category, service or place page answers a job of its own, and no job is retired to shrink the map (Susi's Akumal, Bacalar and Puerto Aventuras pages each answer their own job); both sites have 0 orphaned verdicts and carry job counts before/after follow-ups and carried return/restore counts. |
| 2 Plan | `PlanItem`, holes, measure and dated baseline, slot order, accept and dismiss on the board; retired-job items move to their successor's key on any refresh; segment reordering in WAH Settings | Every item has a source, a measure and a dated baseline; reordering segments in WAH reorders the plan; accepting records the decision only; an open retired-job item moves to its successor keeping status, decision and baseline and a collision keeps one row by the stated rule; Susi's hospitals guide (a traffic loss on an entry page) no longer leads, her top segment's offer work does; Atelier's restoration offer page, lamp product pages and seat/decor catalog pages are in the plan under a segment |
| 2.1 Whole-site crawl | The crawl and crawl history as in Cadence and cost: no 500-page cap, every sitemap URL and hreflang alternate queued, no `nofollow` or `/cdn-cgi/` link followed, the daily prune; the page-job tranche without a cap | Susi's crawl holds both languages and stops below the ceiling, her first map refresh on it leaves no page unjudged, and her English type pages (`/akumal-house-sale`, `/cozumel-penthouse-sale` and the four others) answer their own jobs; no crawl holds a `/cdn-cgi/` URL or follows a link from a `nofollow` page; every site's daily crawl still finishes the same day; after the first prune only kept crawls have page, link and issue rows, and the previous month's review pack gives the same site-changes section before and after it |
| 3 Review | The plan in the pack, item status, plan proposals, initiatives named by item and ranked by the analyst, withdrawal on re-run | A replay on each site reports on every accepted item; every initiative names an item or `outside_plan` and says why it sits where it does; a re-run that drops an initiative withdraws it |
| 4 Board | Job cards in plan order with the first unfinished ladder step, the fixed action type and done check, Open Opportunity cards under their job, duplicate folding and flags, "This month" (3–5 jobs, phase 3 plug-in marked), "Outside the plan", the no-story prompt, accepted-only agent queue (`seo_get_plan_queue`), done/closed semantics in the refresh; WAH shows the same order | The board and WAH list work in the plan's order; a test proves board order equals plan order; a site without a trusted story shows the prompt; the refresh closes an unaccepted gone hole as no longer detected and reopens a recurring one |
| 4.1 Market research | Weekly adaptive investigation with neutral scope, pinned request, standing picture and account fallback; dated trends and weekly evidence in the monthly pack | Blind expert judging of the monthly recommendations on Atelier, Susi, Inmersion and three businesses unseen during development: mean ≥ 80/100, better than the current pipeline on the same evidence, no invented data or capability, offers without impressions investigated, within budget. Nothing reaches production before this passes |
| 5 Briefs | Segment, role, next page and trusted proof in every brief; the SB7 check on the draft | A brief for one of Susi's offer pages names its segment, role and next page and cites only trusted proof |

Every phase also leaves `npx tsc --noEmit` clean, the full suite green, and no
tenant name or branch in `lib/`, and keeps what already works: the weekly sweep
turns a real event into a sourced Timely card with `whyNow` and an expiry; the
bundle runs once a month and is reused; AEO cards come from measured observations;
accepting work gives a task with a brief, a target and a success measure; delivered
work is measured.

## What this replaces

Remove each as the phase that replaces it lands; never keep both.

- The analyst's loss-first ranking rule, the loss-first score in
  `orderMonthlyReviewDeterministically` and the 3-initiative minimum → the
  analyst's own ranking (phase 3; removed on `refactor/market-research`).
- The legacy fixed-flow synthesis for market runs in wh-evidence, the gateway
  fetch tool as read evidence and CrawlSEO's `fallbackSeeds` → the weekly
  investigation (4.1).
- Story labels as "information only, never a gate": the `searchStages` phrase match
  in `matchCardStory` and the money/content page classification in
  `lib/brandscript/story.ts` → the story map (phases 1 and 4).
- "Segment" meaning page type in the review pack (`trends.segments`,
  `pages.inventory[].segment`) → `pageType`. "Segment" means a customer segment only
  (phase 3).
- The `BODY_END` mount and publishing before `seo-tags` in Wix delivery (phase 0).
- The daily crawl's 500-page cap (`lib/jobs/site-cycle.ts`), the crawler's first-100
  sitemap URLs and the page-job tranche cap (`PAGE_JOB_SAMPLE_LIMIT`) → the whole-site
  crawl (phase 2.1).

Known gaps outside this plan are listed in [`STATE.md`](STATE.md#known-gaps). Fixing
one does not change this spec.
