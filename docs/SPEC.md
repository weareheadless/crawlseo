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
carries `jobs[].segments`: the keys of the trusted story segments whose desire or
external problem the job's searches put into words, highest priority first. Most
searches voice one segment; list another only when the queries voice its desire or
problem too, never because that segment's people might also make the search. Brand
searches (`topic.kind === "brand"`) voice every segment. Use `[]`, with a reason,
when the searches voice none. A job is a need a searcher has, never a site section
or content format such as a blog, news or resources; a content page goes to the need
its text answers. A job is grounded in a supplied offer or a catalog page the site
sells: when no measured query in the cycle expresses it, its `queries` is empty, so
a new site without Search Console still has jobs for what it sells. The job-map call
also decides `pageTypeRules` (home, service, category, product, blog, other, and
`action` for contact, quote, booking and checkout pages where the call to action
completes) and `excludePaths`. It still receives the page inventory so each job can
name its own `page`; it no longer proposes `pages[]`. Code checks that every trusted
segment is the first segment of at least one non-brand job and that a trusted story
has a brand job (topic.kind brand) voicing every segment; a failed check joins the
existing one-re-proposal contract and is reported if it remains. Every follow-up
call (the correction re-proposal and the no_job revision) returns only the jobs it
adds or changes; code merges them into the current list by slug (a returned slug
replaces that job, a new slug is added, an omitted job stays; a carried job the
correction still omits is restored only when its stored definition has decided
segments, a non-empty list or `[]` with its reason, otherwise the run fails and the
stored map stays) and runs the whole-map checks on the merged list: carried demand
owned, every segment led by a non-brand job, a brand job, and no verdict pointing at
a job missing from the map.

After the job map is settled, a separate page-job call (`pageJobsCall`) assigns every
indexable page in the cycle's tranche to the one job whose searches the page is
written to answer, or `null` with reason `utility` (legal, account, cart, search,
thank-you, or a page that only lists articles such as a blog index, category,
archive or tag page) or `no_job`. Generic rules only: judge each page by its title,
h1 and meta description, never by its URL folder or neighbouring pages; a catalog
record does the buy job of what it sells; a page about the business itself (about,
team, reviews or testimonials) answers the brand job; a job's own page
(`jobs[].page`) is that job's page and is not re-judged. The named cap limits pages
per cycle; an unchanged page keeps its verdict while its path, title and job still
exist, and a retitled page or a page whose job was retired is re-judged. Every
tranche page must be answered once with a known slug or `null` plus a reason; a
failed contract re-proposes once with the recorded reason. Verdicts are stored as
`pageJobs` on the job map.

Pages the page-job call leaves `no_job` go back once to the job map as
`pagesWithoutJob` (path, title, h1, description). The revision adds the jobs they
answer (zero-query allowed when grounded in the supplied offer or page), decides
their segments as for any job (`[]` only with a reason), and is checked by the same
job-map contract and one re-proposal. Then only those pages are re-judged against
the revised jobs, and searches landing on them are judged against the revised jobs
in the same run (Search Console only). A page still `no_job` stays `off_story` with
basis `no_job`; every `off_story` attribution reports its job's reason, or `no_job`.
Every verdict batch shows each query the page it lands on most (path and title) as
context for what the site offers under that name; the query's own words still
decide the verdict.

Story attribution is computed, never stored (`lib/research/story-pages.ts`), from
the job map, the trusted story's segment keys, the latest crawl's indexable pages
and 90 days of Search Console query × page impressions:

- **Intent jobs:** the jobs whose `page` is this page plus its page-job verdict.
  `segments` are those jobs' segments in story order; home and action pages serve
  every segment. Role is `action` for action pages, else the target job's stage,
  else the verdict job's stage, else the page type (`product`/`category`/`service`
  → `offer`, `home`/`blog`/`other` → `entry`).
- **Evidence:** only impressions from judged non-brand queries whose verdict ties
  them to a job count (a `demand` verdict, or a `context` verdict with a job).
  Queries judged noise, `out_of_market`, job-less context or not yet judged do not
  enter the denominator; brand jobs are skipped entirely. A job without segments
  still counts in the denominator as no segment. Evidence starts at 10 of those
  job-tied impressions; a segment counts at 25% or more. Evidence segments, judged
  impressions and shares are reported beside intent, never merged into it. A page
  with no intent job takes its evidence segments (the searchers placed it), basis
  `evidence`.
- **Status:** `excluded` matches `excludePaths`; `utility` is a null page-job verdict
  with reason `utility` and no evidence; a null page-job verdict with reason `no_job`
  stays `off_story` with basis `no_job` (reason `no_job`); `off_story` otherwise has
  no segment from intent or evidence while it has a job or evidence (a job that
  voices no segment, or traffic that voices none), reporting that job's reason;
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
| 1 Story map | `jobs[].segments`, `pageJobs` with the page-job call and its contract, the no_job revision pass, the two job-map story checks, the deterministic story attribution (`lib/research/story-pages.ts`) and `scripts/story-map.ts`; no stored `pages[]`; the drafter stops writing `searchStages` | On both sites every indexable page has segments and a status, or is excluded or utility; every trusted segment is led by a non-brand job and every trusted story has a brand job; no page still no_job is on-story (it is off_story with basis no_job and reason); no off_story page's text answers a segment's desire or external problem; Atelier's upholstery and how-to posts carry restoration or DIY segments; Susi's buying-process and risk posts, /desarrollos-irregulares and the vet-developers post lead pre-deposit-due-diligence, /about and /testimonials serve every segment, blog category pages are utility, and the hospitals guide, rentals and tourism posts stay off_story with their reason; Atelier's lamp product pages lead with luminaires, including those with no impressions; Susi's city condo pages lead with budget-condo-buyers; Atelier no-SC against GSC leaves no page off_story in one run and on-story in the other. |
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
