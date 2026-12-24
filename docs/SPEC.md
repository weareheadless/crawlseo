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
when two jobs are one need: code removes the retired job, moves its queries and every
verdict that pointed at it to the successor in the same settled map, never restores
it, and reports each retirement (slug, successor, queries and verdicts moved, reason)
as `retirements` next to `retiredJobs`. The map grows only for new demand; a refresh
of an unchanged site keeps about the same number of jobs. Code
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
The named cap limits pages per cycle; an unchanged page keeps its verdict while its
path, title and job still exist, and a retitled page or a page whose job was retired
is re-judged. Every tranche page must be answered once with a known slug or `null`
plus a reason and, for `null`, a note; a failed contract re-proposes once with the
recorded reason. Verdicts, with their note, are stored as `pageJobs` on the job map.

Pages the page-job call leaves `no_job` go back once to the job map as
`pagesWithoutJob` (path, title, h1, description). The revision adds the jobs they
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
  `segments` are those jobs' segments in story order. Home and action pages come
  right after excluded and before utility and no_job: home gets basis `home` and
  action gets basis `action`, both serving every trusted segment, so a contact or
  booking page judged utility or no_job is still the conversion step for every
  segment. Role is `action` for action pages, else the target job's stage, else the
  verdict job's stage, else the page type (`product`/`category`/`service` → `offer`,
  `home`/`blog`/`other` → `entry`).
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

The plan is the story attribution put in order. Its **slots** are the pages with
segments, plus the new pages a hole calls for. A slot takes the highest-priority segment its page
serves (a card with no target page takes its job's highest-priority segment), and
its role. Slot order is computed, never hand-sorted:

1. segment priority (the brandscript's order);
2. role: action, offer, guide, entry;
3. demand: 28-day Search Console impressions of the slot's queries (its page's,
   or its job's for a new page); without them, the bundle's keyword volume,
   labelled an estimate;
4. urgency: click loss on the slot's page in the current window;
5. URL.

The owner changes the order by reordering segments in WAH Settings or by
dismissing items, and in no other way.

A **plan item** is work the owner accepted in a slot, kept across months and
measured by every review. Items come from two sources. Code finds holes in the map,
using the latest crawl's internal links (`AuditLink`) and Search Console:

| Hole | Found when |
| --- | --- |
| `no_offer` | a segment has no offer page |
| `no_path_to_action` | an offer page links to no action page of its segment |
| `dead_end` | an entry or guide page links to no page of its segment with a later role |
| `uncovered_demand` | a demand job (verdict `demand`, fit `serves`) has no page |
| `off_story` | an indexable page serves no segment |

The monthly review turns opportunities into proposals: an improvement to a slot's
page, or a new page for demand no page serves.

`PlanItem` (new Prisma model, per site) holds `key`, `segment`, `role`,
`targetUrl` or `newPage`, `jobSlug`, `source` (`hole` or `review`), `hole`,
`measure`, `baseline` (value and dated window), `doneWhen`, `status` (`proposed`,
`accepted`, `dismissed` or `done`), `decidedBy` and `decidedAt`. The owner accepts
or dismisses an item on the board; accepting an initiative accepts the item it
proposed. Code marks a hole item done when the hole is gone after a crawl or map
refresh. Changes to an accepted item go through `MonthlyWorkAdvice` with
`targetType: "plan_item"`, decided by the owner. `MonthlyInitiative.planItemId`
names the item; null means outside the plan.

**Work order**, used by the review and the board:

1. blockers: a technical issue that stops a mapped page being crawled or indexed
   (status 4xx or 5xx, `noindex`, robots block, canonical to another URL), or any
   technical card while `foundationsGate` holds;
2. slots in plan order;
3. "Outside the plan": pages that serve no segment, and work with no page or job
   in the map.

Traffic loss sets urgency inside that order, never importance. A page that is
losing traffic but serves no segment stays outside the plan.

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
- proposes 3 to 5 initiatives. Each names its plan item key, an item it proposes
  in the same review, or `outside_plan` with the reason. Code puts them in work
  order; the model does not rank;
- places every open card exactly once, as today.

### 5. The board

Work shows in work order: blockers, then each slot with its plan items and then its
cards, then "Outside the plan". A card sits in the slot of the page it targets; a
card with no target page takes its job's slot. This is computed when the board is
read and not stored. Inside a slot `opportunityOrder()` applies (evidence class,
score, age), and research's `comparePriority` applies only there. The four lanes
(Timely, Content & business, AEO/GEO, Technical) stay as filters. WAH shows the same
order.

A card names its target page or new asset, the action, its evidence with dates, the
expected outcome, effort and confidence, and for timely work `whyNow` and an expiry.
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
| Daily | knowledge refresh; one crawl per site, capped at 500 pages |
| Weekly | Search Console and GA4 refresh, opportunity refresh, research sweep, outcome measurement |
| Monthly | job map and story map refresh, one DataForSEO bundle per site, the monthly review on the 2nd |
| On events | new-site bootstrap, accepted-work follow-up, AEO re-ask after delivery |

One DataForSEO bundle per site per month, stored and reused; weekly work never
calls DataForSEO. Every paid call has a cap and a receipt; a failed or partial run
is recorded, not retried at full cost. Raw payloads, evidence, costs and receipts
are stored.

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
| 1 Story map | `jobs[].segments` under the hero rule (a job takes the segment whose hero makes the search; a research need a supplied page answers is that hero's research job; a job grounded in something the business sells gets `[]` only when its searchers want an outcome no segment's hero wants, never because no segment names that product, piece or form; buyers wanting a segment's outcome in another form take the nearest segment with a reason naming that outcome; research and content jobs take a segment only when its hero makes the search; `[]` only with a reason naming who the searchers are), `pageJobs` with the page-job call, its null-job note contract and the no_job revision pass, the whole-map story checks including the slug/topic-name format check whose format word must come from a supplied offer naming more than the section and which retires stored format jobs before the refresh (releasing their carried verdict queries back to the tranche, re-judging pages that pointed at them and reporting `retiredJobs`), the save gate (final map checks and successful calls; refused refresh keeps the stored map and completes the run from it), the deterministic story attribution (`lib/research/story-pages.ts`, home and action before utility and no_job) and `scripts/story-map.ts`, which exits 1 on a refusal; no stored `pages[]`; the drafter stops writing `searchStages` | On both sites the save gate would save; every indexable page has segments and a status, or is excluded or utility; every trusted segment is led by a non-brand job and every trusted story has a brand job; every page in an off_story/no_job basis (with its note as reason) has searchers who want what no segment wants; every page selling property carries a segment; no job is a blog, news or resources section without a real supplied offer naming it; Atelier's agenda pages (fr and en), /objets-deco, /, tapisserie posts, products and upholstery/how-to posts carry the same on-story answer in the GSC and no-SC runs; Susi's buying-process, risk, scam and vet posts and /desarrollos-irregulares lead pre-deposit-due-diligence, /about and /testimonials serve every segment, blog category pages are utility, and the hospitals guide, rentals and tourism posts stay off_story with a reason naming who searches; Atelier's lamp product pages lead with luminaires; Susi's city condo pages lead with budget-condo-buyers; both sites have 0 orphaned verdicts and carry job counts before/after follow-ups and carried return/restore counts. |
| 2 Plan | `PlanItem`, holes, measure and baseline, slot order, accept and dismiss on the board; segment reordering in WAH Settings | Every item has a source, a measure and a dated baseline; reordering segments in WAH reorders the plan; Susi's hospitals guide (a traffic loss on an entry page) no longer leads, her top segment's offer work does |
| 3 Review | The plan in the pack, item status, plan proposals, initiatives named by item, work order in code | A replay on each site reports on every accepted item; every initiative names an item or `outside_plan`; three runs give the same top three |
| 4 Board | Slots, "Outside the plan", the no-story prompt; WAH shows the same order | The board and WAH list work in the plan's order; a site without a trusted story shows the prompt |
| 5 Briefs | Segment, role, next page and trusted proof in every brief; the SB7 check on the draft | A brief for one of Susi's offer pages names its segment, role and next page and cites only trusted proof |

Every phase also leaves `npx tsc --noEmit` clean, the full suite green, and no
tenant name or branch in `lib/`, and keeps what already works: the weekly sweep
turns a real event into a sourced Timely card with `whyNow` and an expiry; the
bundle runs once a month and is reused; AEO cards come from measured observations;
accepting work gives a task with a brief, a target and a success measure; delivered
work is measured.

## What this replaces

Remove each as the phase that replaces it lands; never keep both.

- The analyst's loss-first ranking rule (`SYSTEM_PROMPT`, "Rank initiatives in this
  deterministic order") and the loss-first score in
  `orderMonthlyReviewDeterministically` → work order (phase 3).
- Story labels as "information only, never a gate": the `searchStages` phrase match
  in `matchCardStory` and the money/content page classification in
  `lib/brandscript/story.ts` → the story map (phases 1 and 4).
- "Segment" meaning page type in the review pack (`trends.segments`,
  `pages.inventory[].segment`) → `pageType`. "Segment" means a customer segment only
  (phase 3).
- The `BODY_END` mount and publishing before `seo-tags` in Wix delivery (phase 0).

Known gaps outside this plan are listed in [`STATE.md`](STATE.md#known-gaps). Fixing
one does not change this spec.
