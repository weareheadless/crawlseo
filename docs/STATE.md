# CrawlSEO — current state

What the code does today. What it must do, and the build order, is
[`SPEC.md`](SPEC.md). When this page and the code disagree, the code wins: fix this
page.

## What it does

CrawlSEO is the SEO service behind WeAreHeadless (WAH). The current
implementation uses one monthly analyst. It has competitor rankings, a
leaderboard and page comparisons for existing opportunities. The market
planner gets the site's declared competitors. Independent investigation of
customer alternatives and changes in competing offers ([#311](https://github.com/weareheadless/crawlseo/issues/311)),
continuous opportunity development and strategic review are planned in
[SPEC.md](SPEC.md). For connected sites the service:

1. collects Search Console, GA4 and crawl evidence, and stores Core Web Vitals
   separately in `VitalsReport`;
2. runs research providers and a capped monthly DataForSEO bundle (rankings,
   SERPs, volumes, competitors, AI surfaces);
3. turns evidence into scored **opportunities** (`O1`–`O14`, `OpportunityType` in
   `prisma/schema.prisma`) on a board;
4. once a month, has one analyst model write a **monthly site review** with
   initiatives the owner accepts or parks;
5. hands accepted work to delivery (an agent task in the site's repository, a Wix
   page, an editorial article) and measures the outcome.

It is multi-tenant: a tenant is a `Workspace` → `Project` → `Site` row with its own
credentials and mappings.

## Processes

| Process | What | How it runs |
| --- | --- | --- |
| `crawlseo` (web) | Next.js 16, base path `/crawlseo`, port 3001, clustered by `scripts/cluster-server.cjs` | PM2, launcher `/SEO/scripts/start-production.sh`, slot `/SEO/.releases/web/current` |
| `crawlseo-mcp` | Streamable-HTTP MCP (`mcp/http-server.ts` → `mcp/project-tools.ts`, 26 tools), `127.0.0.1:3006` | PM2, launcher `/SEO/scripts/start-mcp-production.sh`, worker slot |
| worker | `scripts/job-worker.ts`: claims `Job` rows, runs the site cycle | **systemd**: `crawlseo-worker.timer` (00:00, 03:35), `crawlseo-worker-wake.timer` (every 5 min, drain only), `crawlseo-worker-drain.timer` (every 10 min); slot `/SEO/.releases/worker/current` |
| cron | `sync-all-sites.ts` 03:30, `measure-delivery-outcomes.ts` 06:00, `sync-aeo-evaluation.ts` Mon 05:30, `reap-release-dirs.sh` hourly | user crontab, **from the `/SEO` checkout**, not a slot |
| stdio MCP | `mcp/server.ts`, 11 site tools | local agents only |

## Subsystems (`lib/`)

| Area | Where | Notes |
| --- | --- | --- |
| Auth | `local-auth.ts`, `session-helper.ts`, `auth/` | Local sessions and a Google OAuth handler at `app/api/auth/[...nextauth]` (the name is historical; next-auth is not used). Service principals authenticate platform and connector calls |
| First-party data | `google/`, `workers/gsc-sync.ts`, `analytics/`, `crawler/`, `integrations/google/` | GSC, GA4, PageSpeed, crawler (every page's links in `AuditLink`) |
| Market data | `dataforseo/` | Paid calls reserve against `ResearchBudgetReservation` |
| Research | `research/` | Runs, providers, findings, job map and taxonomy, monthly bundle, weekly refresh |
| Board | `funnel/`, `opportunities/`, `seo-opportunities.ts` | Evidence registry, detectors, scoring, lifecycle, outcomes |
| Plan | `plan/` | `PlanItem` holes from the story map, attribution, crawl links and Search Console; slot order is computed on read; accept/dismiss records the decision only |
| Monthly review | `reports/` | Pack, analyst, store, interventions, work advice, schedule |
| Story | `brandscript/` | `story.ts` (the one reader, SB7 checklist), `draft.ts` (the drafter) |
| Business knowledge | `projects/business-knowledge*.ts`, `site/context.ts`, `site/brief.ts` | See below |
| AEO | `aeo/` | Question sets and runs against AI answer engines |
| Delivery | `agent-tasks/`, `delivery/`, `bridge/`, `site-delivery/`, `editorial-service/`, `editorial/` | Agent tasks, Wix pages through the wix-site-bridge, editorial articles |
| Platform | `platform/`, `connectors/`, `tenants/`, `projects/provision-project.ts` | WAH and site-agent integration, provisioning |
| Jobs | `jobs/queue.ts`, `jobs/site-cycle.ts`, `jobs/research-pipeline-job.ts` | Queue and the one scheduler |
| Social | `social/`, `editorial-service/social.ts` | Dormant: nothing runs it |

## Jobs and the site cycle

| `JobKind` | Runs |
| --- | --- |
| `GSC_SYNC`, `GA4_SYNC`, `VITALS_SYNC` | First-party syncs |
| `CRAWL` | Whole-site crawl, then evidence backfill |
| `SEO_RESEARCH`, `ARTICLE_KEYWORD_RESEARCH` | DataForSEO keyword and SERP research |
| `RESEARCH_RUN` | One research run with a policy and ownership check at dispatch. Legacy `pipeline: "monthly"` jobs can only reuse a receipt. |
| `BUNDLE` | Monthly acquisition, mapping and detector refresh (`research/pipeline.ts`) |
| `MONTHLY_REVIEW` | Monthly review (`reports/monthly-review-run.ts`) |
| `AGENT_TASK`, `WIX_DELIVERY`, `EDITORIAL_ARTICLE` | Delivery lanes |

The **site cycle** (`lib/jobs/site-cycle.ts`) is the cadence scheduler; the worker
ticks it every `MONTHLY_CYCLE_INTERVAL_MS` (6 h). It selects active sites and
keys work by site and period. The queue worker claims and executes jobs; retries
are not a second scheduler:

- daily: knowledge, crawl, crawl history;
- weekly: Search Console, GA4 for sites with an eligible Google Analytics grant,
  weekly sweep and outcomes;
- per research policy: market research;
- monthly: topic map / paid bundle pipeline, and a monthly review independently
  from the second local day for the previous month (first review month
  2026-12).

Fresh research plans can inspect stored evidence before choosing questions.
The investigator gets 40 last-known URLs and 20 unresolved leads, with totals,
and can request up to four more reads, including page text, source excerpts,
competitor observations, dated GSC and GA4 rows, owner decisions, accepted
tasks and measured outcomes. `work` records task status and the plan target
separately from opportunity status. It excludes task or opportunity versions
edited after the cutoff and saves the fields shown in the receipt.
GSC investigation reads check both report date and stored version time.
Repeated imports of identical values preserve that time. Untouched legacy
rows remain visible with `recordedAt: null` (availability unknown). Corrections
after the cutoff leave gaps unless a prior receipt retained the old values.
GA4 also checks capture time and both period bounds. Investigation
receipts retain the analytics rows and excerpt text actually shown. A visible
open question can retrieve its cited observations via `priorAnalytics` even
after a sync replaces them. Older receipts without snapshots stay unknown. Unseen
versions come first, then least recently presented URLs. The run records
presentations separately from inspections, omissions, model attempts and
reported usage. Failed planning attempts retain usage separately and cannot
advance coverage or resolve leads. A resolution needs a visible lead and inspected evidence.
History replays completed and partial receipts in batches of 64. The current
URL inventory and open questions still occupy memory. Daily investigation
uses a daily research policy and the ordinary task allowance; there is no
additional background model call for sites on other cadences.

For private evaluation, `scripts/opportunity-evidence.ts <new-directory>`
captures a read-only repeatable snapshot outside the checkout for every active
site with a completed crawl: business brief, latest two distinct completed crawl times where available, 56 complete
UTC days of GSC query rows and stored GA4 periods. New captures include exact
query/page totals with observed days, impression-weighted position and links
to every contributing row. Version 2 includes stored organic, local and AI
observations, dedicated competitive snapshots where available, research
sources, site-attributable opportunities (including detected and parked),
recorded task targets and dated outcomes. Legacy ownership conflicts are
withheld and counted per project. Treat these files as customer
data. `scripts/opportunity-review.ts <directory> check` checks Luna submissions
against each site's source IDs. `corrections` validates one separate submission
after a reference defect. After independent Sol review, `report` verifies
unchanged inputs and collects selected original proposals. Append `astra`
to each stage for strategic discovery, or `astra-next` for a repeat on the
same evidence with the first Astra submission and review visible.
A citation check establishes identity only.

`scripts/opportunity-cycle.ts <private-directory> start` captures one fleet per
UTC day or resumes unfinished work. Run `check astra` on the dated directory
after discovery. After independent review, `finish` on the parent records all
decisions, including holds and declined proposals. Missing reviews leave a
failure receipt and can be retried. Later captures carry prior reviews by
project and site. For a separate private Gateway ledger, `run` combines
capture, independent Luna investigations (competition, market, analytics,
search, website, brand/SB7, copywriting and social media), Astra discovery,
Sol review and validation. This Gateway
command still requires the separate reviewer. The current signed-in tests
use Luna investigators and one Astra synthesis, reserving independent review
for comparisons. The Gateway command records
attempts, reported usage and optional evidence reads (12 per session,
12,000 UTF-16 units per read with remaining counts). Analysts can request
selected fields plus the original ID after a literal search across full records.
An optional list of exact IDs retrieves originals together. The receipt lists
IDs missing from that collection separately from records excluded by search.
Large inventories can still exceed one session. Failed sites leave
the cycle open. `opportunityChain` pins each role across Gateway accounts.
These commands do not register a schedule, write to the application or
establish owner approval. Existing monthly jobs are unchanged.

`marketing-cycle.ts` is a separate private evaluation path. `reviewCycle`
checks a director decision for every active recommendation, preserves the
previous proposal and records holds. `reconsider` persists an owner event
before invoking inference and restricts the result to affected recommendations.
Competing local reviewers can both incur inference costs; only one can commit
against a version. `commercialObservation` checks supplied approval, receipt
and measurement records. It trusts their source and cannot establish causality.
No production worker, authenticated WAH endpoint or delivery is connected here.

`node --import tsx scripts/marketing-runtime.ts ROOT MAPPING` takes one JSON
operation on stdin. Use a private directory and a separately trusted scope
file outside the checkout (0700 and 0600). `initialize` seeds the current
plan revision and recommendation references. `run` takes a stable key and
private v2 capture directory. `request` records an explicit dependency;
`reply` stores an event and reviews affected items. Both `run` and `reply`
can incur Gateway costs. Retry a failed reply with the original key and
payload. `read` exposes dated current proposals, holds, questions, review
state, accepted plan records and observations. Pending and failed reviews
hide affected proposals. A projected plan marks its current item `accepted`
and other items from the previous plan revision `stale`. Neither is offered
for fresh acceptance. An open question follows a changed recommendation
only if its immediate successor explicitly retains the same fact dependency.
`evidence` takes `opportunity`, `revision` and
`capture`. It returns the historical decision, proposal and cited originals
only if the full capture matches the stored digest. Preserve the original
capture outside the repository; a later crawl cannot substitute for it.
Use the item's `objective` for a plan: a partial review can differ from
the last full strategy. `plan` checks the supplied scope, objective,
proposal index and revisions. `measure` requires an accepted plan with a
matching metric and unit. The caller authenticates WAH and supplies the
effective permission and delivery records. No operation creates a Job.
Keep stdout and attempt logs private.

Specialists start from the same pre-cycle history. Each can bookmark a
current page; the next session resumes by URL even if crawl IDs rotate.
Bookmarks record a starting point only. The local history contains whole
versions and is intended for disposable evaluation, with no production
retention or concurrent inference cost controls.

For the synthetic [#315 exchange](https://github.com/weareheadless/platform/issues/41#issuecomment-8208425588)
run from CrawlSEO with the platform checkout beside it:

```sh
node ../coord-owner-question-42/scripts/marketing-question.mjs < docs/fixtures/marketing-question-v1.json | node --import tsx scripts/marketing-question.ts
```

This compares serialized event checkpoints. Passing the adapter path as
the verifier's first argument instead takes raw fixture bytes on stdin,
submits the two requests, reads the resulting answers and sends pending
references back in reverse order, including retries. Neither mode issues
an approval or invokes a model.

Both [two-way runners](https://github.com/weareheadless/platform/issues/41#issuecomment-8208557902)
passed locally at CrawlSEO `cc4e86a` and platform `fed1a3c8`:

```sh
node --import tsx scripts/marketing-question.ts ../coord-owner-question-42/scripts/marketing-question-adapter.mjs < docs/fixtures/marketing-question-v1.json
node --import tsx ../coord-owner-question-42/scripts/marketing-question-roundtrip.mjs
```

WAH began empty, stored one question for two roles, and recorded two pending
review references. Serialized SQLite writes do not test concurrent WAH writers.
The separate synthetic observation test exercises a verified receipt, repeated
measurement, conflict refusal and feedback to eight specialists and the
director. The next evidence cutoff must include the observation window.

The [signed-in capacity replay](https://github.com/weareheadless/crawlseo/issues/315#issuecomment-8208723898)
used synthetic owner facts and local storage separately from the WAH adapter.
The director continued the invitation, then held it after an unsolicited
update. A late answer did not reopen it. Reviews reject inputs dated beyond
their cutoff. When two partial reviews concern different work, the next
brief includes the matching earlier decision and proposal for the item
under review. This does not imply an accepted plan revision.

Directors can now attach an optional fact request to a new recommendation
revision. In a separate signed-in replay with frozen specialist reports,
three directors supplied nine links to seven open questions. Two questions
each covered two proposals. Synthetic answers on isolated copies queued
only the linked reviews. No owner was contacted. One director changed a
proposal, so the earlier independent assessment does not cover this branch.

The [17-site signed-in comparison](https://github.com/weareheadless/crawlseo/issues/302#issuecomment-8209471995)
used 136 Luna reports with 166 findings. Three citation corrections and
one historical count correction are separate from the originals. Astra
proposed six actions and held eleven. Reviewing unchanged evidence with
the previous strategy retained those decisions and fourteen open question
identities. This tests continuity with prior decisions visible. All fifteen
initial proposal citations resolved across process restarts. Independent
inspection found conditional booking and offer ambiguities; neither proves
customer loss. Two proposals test acquisition. A separate analyst proposed
more acquisition experiments but had a different brief. No owner answers,
partner commitments or commercial outcomes were observed in this test.

With the same director brief and access to the same originals, withholding
specialist reports and their linked search rows yielded eight proposals,
ten holds and seventeen questions. One site had two proposals. Independent
commercial review preferred the solo director's acquisition tests and found
useful conversion checks in the team's proposals. The SEO/SB7 review of the
team and analyst found gaps in live indexing, AI citations, customer language
and proof of transformation. These comparisons cannot establish an outcome
advantage or separate model variability from the effect of specialist advice.

The same solo director then received the specialist reports, with its own
first investigation as private notes. It returned eight proposals, ten holds
and seventeen questions again. The actions changed. A separate commercial
review preferred this set for test design. All 21 proposal citations point
to pages or recent Search Console rows. Across the original 136 specialist
reports, 239 of 317 citations were current pages, one was GA4 and none were
keyword records. Citation counts cannot establish which evidence was read.
The experiment does not prove a repeatable SEO, SB7 or sales advantage.

The branch serves dashboard-only GETs at
`/api/internal/platform/projects/{projectRef}/strategy` and `/strategy/scope`
with the sole query parameter `siteId=platform:<business>:<site>`. Both
require a unique non-retired project and site. WAH checks native identity
before and after the read. The response omits the scope's owner ID.
`MARKETING_DASHBOARD_ROOT` is one optional absolute server path to a trusted
read-only mount. `bindings.json` must be an array of exact
`{business, project, site, owner, version}` records referencing immutable
history files from `historyPath`. Missing, ambiguous, changed or superseded
bindings cannot return a proposal. Never point this at evaluation data.
WAH must supply verified identities and keep the selected version current;
no production binding, refresh process or deployment is established.

Platform `4a125f50` promoted the first open `board.thisMonth` item, which
`bf7e7d9` picked by plan order. The companion fix removes this dependency.
The initial HTTP replay with disposable registry, viewer and bindings rendered
71 views (four 17-site experiments and three new director reviews), 35
proposals and 42 holds. All original fields checked in the owner view
survived rendering. No unsent question became a conversation link.
The new reviews used 24 recorded specialist reports and fresh signed-in
OpenAI synthesis. A separate review matched all seven titles and citation
lists and found no material factual error. Six ideas depended on answers.
Search activity does not establish demand for an outreach campaign. Neither
owner comprehension nor commercial impact has been measured.

New director proposals require `observation` and `ownerRole` in addition to
the case, change, uncertainty, measure, title and original references. WAH
withholds incomplete historical proposals individually. A repeat with the
same 24 reports produced four proposals, three holds and six unsent questions.
The 74-view replay (222 HTTP reads) checked historical suppression and current
rendering. Chromium exercised the three new server-rendered pages at 390 and
1280 pixels, including keyboard access to measurement. Eighteen simulated
reply branches preserved the plan. These runs used disposable identities.

The briefing exposes each specialist’s findings from the last full review,
excluding working notes and question drafts. Each idea lists roles sharing
an original from its own review, including partial reviews. Overlap does
not establish agreement. Business-wide jobs remain separate from site results.

[WAH's current references](https://github.com/weareheadless/platform/issues/41#issuecomment-8209658944)
identify a business and site. They establish neither individual approval nor
a durable link between an accepted CrawlSEO brief and a WAH Job.

For the disposable platform #43 simulation, run:

```sh
node ../coord-plan-43/scripts/marketing-plan.mjs | node --import tsx scripts/marketing-plan.ts
```

The verifier checks the pinned counts, per-assignment transitions and times,
then supplies simulated model responses with the accepted plan revision
projected locally. Measured and missing observations take separate histories.
This trusts the supplied receipt and does not exercise live Jobs.

[Joint replay](https://github.com/weareheadless/platform/issues/41#issuecomment-8209041604)
passed at platform `9a4d223` and CrawlSEO `f8f4e7b`: 14 ordered transitions,
one verified article, an isolated website failure and no social job. All eight
specialists and the director received the respective synthetic outcomes
(12 to 15 qualified leads or missing) in two separate follow-up cycles.
Attribution remains unestablished. [Platform `b1a5e749`](https://github.com/weareheadless/platform/issues/41#issuecomment-8209347195)
added the missing cutoff to the standalone verifier. It passed with CrawlSEO
`288786c` and the unchanged producer. The linked inventory identifies
scheduled drafts, manual and chat commissions, feed actions, Autopilot and
delivery recovery. Reconcile occurrence, run, commission and operation IDs
before retrying work. Live timers and direct social dispatch remain unverified.

**Existing CrawlSEO producers to preserve (#43).** `jobs/site-cycle.ts`
owns crawl, GSC, GA4, research, bundle and monthly review cadence. Manual
and provisioning syncs also enqueue work. `agent-tasks/opportunity-task.ts`
routes accepted cards and monthly initiatives into preparation. Editorial
article polling and parked Wix deliveries resume existing tasks; the agent
task run and message routes can also enqueue work. A future Jobs adapter
must reconcile existing task and accepted brief identities before dispatch.
The [disposable comparison](https://github.com/weareheadless/platform/issues/43#issuecomment-8209524805)
found a simulated platform job can coexist with a synthetic running task
for the same opportunity. Per-assignment replay did not reconcile the
existing brief. Discarding the SQLite copy left the original unchanged.
Keep existing ownership until the two systems can match explicit identities.

Keep completed cycles with their original numbered site directories. Later
captures compare the latest reviewed snapshot for the same project and site.
`changes.json` points to added or changed records; pages match by exact URL
across crawl IDs. Absent counts can reflect coverage or rolling windows.
`crawlChanges.json` compares adjacent completed crawls independently of review
dates. `previousPages` contains the earlier originals for comparison and citation.
New adjacent comparisons link changed URLs to both page IDs and name the fields
that differ. Absent URLs point to their earlier records; limited crawl coverage
can explain an absence.
Incompatible work schemas are reported separately. Work includes dated
before/after search metrics where available. Observed movement alone does
not establish attribution. Prior reviews are readable in full by pagination.
New automated captures retain all eight validated specialist reports in that
history. The opening brief lists their names; older observations cited in a
report remain historical context and do not extend current citation access.

Private captures expose `findings` (original research findings, including
proposed forms and source IDs) and `keywords` (all eligible keyword evidence
at cutoff, including missing values, locale conflicts and dated provider
months). Both support exact-ID reads and citations, fingerprints and change
tracking. `queryMatches` links phrases to keyword and competition records
by case and whitespace only. Check dates, locale and intent separately.
Links can change without the underlying finding changing. A prior capture
without these collections is incomparable. Legacy undated arrays cannot
establish chronology. The monthly pack remains a separate selection.
Specialists may bookmark a current page ID. Reviewed histories resolve it to
an exact URL for that specialist and site. The next inventory starts after
the URL and wraps. A bookmark records a place, never proof of inspection.

The private capture now carries the project's SB7 story with its trust label.
`monthly` holds dated site reviews with the original packs for valid reviews;
`fields` can select paths such as `pack.trends.site` or `review.diagnosis`.
`earlierSearch` contains stored query rows before the recent 56-day window.
`keywords.searchRows` counts matching recent and earlier rows across countries
after case and whitespace normalization. Missing query text gives `null`.
Zero only indicates absence from the captured rows. Window changes do not
count as new provider measurements.
The automated discovery and review prompts include cited Search Console
rows beside specialist and proposal claims (`citedSearch`, one excerpt
budget, with an omitted count). Full originals remain available by ID.
Reference validation alone cannot verify a claim's arithmetic.
Recent totals and change comparisons retain their original scope. Query-row
sums can differ from the site totals in a monthly pack. Historical reviews
may include an incomplete month. Check dates, source and coverage before
comparing. An absent review or story remains absent.
The session supplies click minima and maxima from the latest valid site's
monthly series, retaining ties and excluding partial calendar boundaries.
Calendar boundaries alone cannot establish that every day was observed.
In private replay, distinguish a citation used for background from evidence
that changed the proposed action. The signed-in assessment is separate from
the unattended Gateway path.
In a three-site signed-in replay with six public competitor captures, two
acquisition proposals cited measured queries absent from both captured search
windows. Two others depended on unverified referrals. A repeat with the same
evidence and the previous decisions in history suggested three different
referrals. This tests duplication; it cannot establish stable priorities,
new demand, or the effect of the competitor captures alone.
For captures with adjacent crawl support, history retains the original measure,
uncertainty and review order. Earlier decisions keep their original fields.

The platform plan endpoint returns open and finished inventory separately
from the latest valid site review. Legacy `thisMonth` stays empty. A customer
reference alone cannot select between multiple active sites for reads or decisions.
Writes check the original item version, decision state, active project and
site ownership together. A competing decision returns a conflict.
Private evaluation outputs never populate the owner board.

The scheduler refreshes the taxonomy before purchase. Only the first claim of
`cycle:<month>:bundle` can buy evidence automatically. The pipeline checks the
receipt's site, project, month, status and completion time. It refreshes the map
against that exact bundle revision before running detectors. Retries and one
repair job per completed receipt revision can only reuse evidence.

With an enabled policy the cycle schedules `MARKET` once per project-local
day, Monday–Sunday week or calendar month. It requires usable knowledge and
current profile topics, and rechecks active site, project, domain and policy.
Manual cadence only looks for a manual run in the current UTC month. The
monthly bundle requires the latest matching `MARKET` run for the site, project,
trigger, window and current policy revision to be `COMPLETED` or `PARTIAL`.
Missing and disabled policies both skip scheduling research. A missing policy
blocks the bundle; an explicitly disabled policy bypasses the `MARKET` gate.

Dispatch is fenced by the queued job's canonical idempotency key, worker lease
identity and attempt. The explicitly scheduled retry has its own `:retry` key
and is accepted only as attempt 1; an old or direct invocation cannot take over
a run with a bound dispatch key. Source collection and synthesis each persist an
atomic checkpoint with their output, including a completed synthesis with zero
findings. Resume reuses those saved results. Provider work before the collection
checkpoint commits, and synthesis before its checkpoint transaction commits, can
repeat after lease loss. The evidence bridge and reassessment can be retried;
their failures are saved to the run report as they occur so that a later worker
preserves incomplete coverage.
The serializable run-claim transaction retries only PostgreSQL `P2034`, at most
three total attempts, before provider I/O; other errors are propagated.

The four monthly CLIs are `research-bundle.ts` (paid acquisition),
`research-topic-map.ts` (map), `research-opportunities.ts` (proposals), and
`research-pipeline.ts` (sequence with model proposals). The scheduled worker
uses the same pipeline with detectors as its opportunity producer.
Each CLI requires exactly one of `--dry-run` or
`--execute`. Execution requires `--approval <ref>` for all four.
Continuing a partial or failed purchase also requires `--resume` (bundle) or
`--refresh-bundle` (pipeline), within the original cumulative cap and remaining
monthly allowance. Completed receipts are reused. `--refresh` rebuilds the map
and proposals; `--allow-partial` separately permits work on partial evidence.

Keyword metrics are sent in bounded batches and missing
queries can be continued on resume within the original cap. A monthly
investigator may explicitly request no additional measurements; that is a valid
no-action result, not a failed request. Incomplete monthly bundle sections
produce a `PARTIAL` receipt. The worker stops there; the pipeline CLI can
continue only with `--allow-partial`. The separate
`research-weekly.ts` refresh can execute without an approval reference. It
reports input gaps separately; its `partial` status
means drafting/evidence truncation, errors, rejected or undecided proposals, or
dropped proposals. It is not the monthly bundle's partial state. An empty weekly
timely-proposal set is reported as none, not as an error.

## Crawl

- `lib/crawler/engine.ts` crawls the whole site the same way for every site:
  Search Console traffic pages first, then the home page, every sitemap URL and
  every link it may follow, one request at a time 3 s apart, obeying robots.txt.
  It never follows a `rel=nofollow` link, any link on a page whose robots meta
  says `nofollow` or `none`, or a `/cdn-cgi/` URL; a page's same-host hreflang
  alternates are followed. Every link is still stored. The 2,000-page ceiling
  (`lib/crawler/page-ceiling.ts`) only stops an endless URL space: every trigger
  crawls to it, a page budget in a request is ignored, `Crawl.maxPages` records
  it, and a crawl that reaches it counts as capped.
- The site cycle queues one crawl per site per day and skips it while a crawl is
  open. An open crawl no crawl job runs any more and that started over 12 h ago
  (one worker run) is marked failed, and the day's crawl is queued.
- A crawl row is reused by a retried crawl job, and the crawl recomputes every
  page before it stores anything; `executeCrawl` therefore clears the crawl's
  `AuditLink`, `CrawlIssue` and `AuditPage` rows first
  (`clearCrawlChildren`), so a second run replaces the first instead of
  appending a second copy of every page to the same crawl id. Crawls stored
  before that still hold duplicates: every reader of one crawl picks the
  **fullest stored copy** of a page (longest `contentText`, then `wordCount`,
  then the later row, then the URL) through `lib/crawler/stored-copy.ts` — the
  pack's `page_text`, the analyst's `read_page`, and the validation judge's
  evidence bundle all read the same row, so a page's `word_count` and its text
  always describe one copy.
- Crawl history (`lib/crawler/retention.ts`): every crawl of the current and the
  previous UTC calendar month keeps its `AuditPage`, `AuditLink` and `CrawlIssue`
  rows; an older month keeps them for its first and last completed crawl; any
  other crawl keeps only its `Crawl` row. The site cycle's daily `crawl-history`
  stage removes the rest; `scripts/prune-crawl-history.ts [--dry-run] [--site <id>]
  [--export-dir <dir>]` does it by hand and can export the rows first. The review
  pack's site changes compare only kept crawls, chosen by the rule as of the month
  after the cutoff, so a prune never changes them.

## Data flow

```
Core Web Vitals ─► VitalsReport
GSC / GA4 / crawl ──────────┐
DataForSEO bundle ──────────┼─► EvidenceRecord (+ RawProviderResponse) ─► detectors ─► Opportunity ─► board
research findings ──────────┘                                                │
                                                                              ▼
owner record (WAH) ─► business knowledge + brandscript ─► site brief ─► monthly review pack ─► analyst
                                                                              │ MonthlySiteReview, MonthlyInitiative,
                                                                              ▼ MonthlyWorkAdvice
                                                     accept ─► Task / AgentTask / Delivery ─► OutcomeObservation
```

## Research

- **Plan contract.** A run carries `research-plan/1` on `ResearchRun.plan`; findings
  carry `lens`, `questionId` and `implication`. Providers include buyer voice, trend
  delta (from the bundle) and first-party voice. The planner receives individually
  stored keyword-volume measurements, including zero, separately from history-based
  comparisons; a lone measurement has no direction. It also receives attributed
  People Also Ask questions and Google AI Overview answers/citations from successful,
  scoped stored SERPs or AI-visibility evidence. Per-surface prompt bytes are bounded
  and omitted, invalid and excluded evidence are counted. The planner can choose
  one focused question without mandatory lenses. The two-question demand limit
  counts requested sources. Stored organic, local pack, Maps, ranked keyword and
  relevant page observations each have a separate 12 KiB prompt allowance,
  newest first. The scoped history reader retains results outside the prompt.
  Planning makes no provider
  purchase; these are stored observations, not fresh answers. Smoke charters:
  `npm run research:smoke` (`scripts/research-smoke.ts`).
- **Recovery.** `lib/research/recovery.ts` reaps stuck runs every 10 minutes.
- **Competitive evidence.** After SERPs and AEO, an investigator can select
  Maps, ranked-keyword or relevant-page measurements, each citing current scoped
  source evidence; it may choose none. Maps requires a currently accepted,
  site-specific point. On resume, only measurements in the original competitive
  receipt are reconsidered (including an empty list); choices are revalidated
  against current sources, locale and geography, and invalidations are reported.
  Choices are processed sequentially against the remaining bundle cap; current
  exact-scope snapshots can be reused. Dispatch still uses connector reservations
  and rechecks bundle/Maps authority. The receipt reports choices, reuse,
  omissions and failures. `competitive_observations` validates request, raw
  response and source chain against site and cutoff before filtering by query,
  domain, URL, locale or device; it separates local packs from Maps, retains
  source item indices and distinguishes empty, missing and malformed results.
  Pages include counts, a continuation cursor and numbered fragments.
  Live provider verification remains open in
  [#313](https://github.com/weareheadless/crawlseo/issues/313).
- **Job map** (`lib/research/job-map.ts`, stored in
  `SiteProfile.constraints.jobMap`): the model proposes jobs (who, stage `research` /
  `compare` / `buy` / `after_sale`, market, business fit, one topic per job, the
  owning page, story segments) and a verdict per query (`demand`, `context`, `noise`,
  `out_of_market`), sent in tranches; unsent queries carry over as deferred. The call
  receives the trusted segment's key, name, desire and external problem. Segments
  name the story's heroes and a job takes the segment whose hero makes the search:
  someone who wants what a segment's desire is about, in any type, size, place or
  price the business offers, is that segment's hero; a demand search for what the
  business sells to its heroes never gets `[]` because the segment names a narrower
  form; a research need a supplied page answers for a hero (guide, agenda of makers
  or events, comparison) is that hero's research job served by that page. `[]` needs
  a reason naming who searches for what no segment wants. A job grounded in
  something the business sells (a supplied offer or a catalog page that sells it)
  gets `[]` only when its searchers want an outcome no segment's hero wants, never
  because no segment names that product, piece or form. Buyers who want a segment's
  outcome in another form (a finished piece instead of having their own made or
  repaired, a product instead of a service, another type, size, place or price) are
  that segment's heroes: the job takes the segment whose desire is nearest with a
  reason naming the outcome they share. Research and content jobs take a segment
  only when its hero makes the search. Another segment is listed only when its hero
  makes the search just as much; a specific-risk segment only when the search
  voices it; brand searches voice every segment. A job is a need, never a site
  section or content format. A job grounded in a supplied offer or
  catalog page may have `queries: []` when no measured query expresses it, so a new
  site without Search Console still has jobs for its offers. Under a trusted story,
  the brand job that voices every segment is grounded by the story itself and needs
  no measured query, supplied offer or page; when no indexable page answers it, its
  `page` is null. Every other job keeps the grounding rule, and without a trusted
  story nothing changes. It also proposes
  `pageTypeRules` (including `action` for CTA pages such as contact, quote, booking
  and checkout, and `listing` for article/post-only pages whose rule without `*`
  matches the exact path only) and reasoned `excludePaths`; parsing normalizes full
  URLs to paths and adds missing leading `/`, still-malformed rows go to `rejected`
  warnings (first-pass config rejections stay in `rejected` and alone do not
  re-propose), and a listing page claim on a job is dropped with a warning while the
  job stays, with a final sweep over the settled map catching restored or stored
  jobs; it no longer proposes `pages[]`. One page answers one job: no two non-brand
  jobs name the same page and the brand job may share only `/`; a duplicate page
  joins the one-correction contract, and after the correction code settles any
  remaining conflict by keeping the page on the job that already answered it (stored
  page-job verdict, then single stored page claim, then first job in the merged list)
  while the other job keeps its demand with `page: null`. The model may retire a job
  into its successor in `retirements: [{ slug, successor, reason }]` on the first
  pass or correction when two jobs are one need: code removes the retired job, moves
  its queries and every verdict pointing at it to the successor, never restores it,
  and reports each retirement as `retirements` next to `retiredJobs`. The saved job
  map persists retirement history as `retirements: [{ slug, successor, retiredAt, reason }]`,
  kept across cycles (each cycle's retirements, including the no_job revision's,
  are appended), so a chain (A retired into B, later B into C) resolves to the job
  that exists now (`resolveCurrentJobSlug`). Code checks
  that every trusted segment is the first segment of at least one
  non-brand job, that a trusted story has a brand job voicing every segment, that no
  two non-brand jobs name the same page (the brand job may share only `/`), and that
  no job's slug or topic name turns a blog, news or resources section into a job: a
  format word passes only when it comes from the name of the supplied offer the job
  sells and that offer names something beyond the section word (the statement and
  who are never read); a failed check triggers the one re-proposal. A stored job that fails the format
  check is retired before the refresh: it is not sent in previous and not required
  by the carried guard; its carried verdicts (demand or context) are removed and
  their query rows go back into this cycle's tranche to be judged against the
  current jobs, reported on the proposal as `retiredJobs` (slug and queries), and
  page-job verdicts pointing at it are re-judged. Follow-up calls (correction re-proposal and no_job revision) return
  only the jobs they add or change; code merges them into the current list by slug
  (returned slug replaces, new slug adds, omitted stays; a carried job the correction
  still omits is restored only when it is not retired and its stored definition has
  decided segments, a non-empty list or [] with its reason, otherwise the run fails
  and the stored map stays), applies named retirements before carrying verdicts,
  settles any remaining duplicate page claim after the correction, and runs the
  whole-map checks on the merged list: carried demand owned or moved to its
  retirement successor, every segment led by a non-brand job, a brand job, no format
  job, one page per job, and no verdict pointing at a missing job. The save gate
  refuses unless the final map (after every
  correction and the no_job revision) passes all job contract and whole-map checks,
  has both config arrays and at least one valid pageTypeRule on a multi-page
  inventory, and every story-map call succeeded;
  rejected rows, deferrals and page-level page-job issues stay warnings. A refused
  refresh with a stored map saves nothing, builds the month's taxonomy and topic map
  from the stored map, completes the run and returns
  `jobMapRefresh: { status: "refused", issues }`; without a stored map it fails like
  a failed proposal. `scripts/story-map.ts` execute mode exits 1 on a refusal; the
  site cycle reports the topic-map stage `failed` with the refusal count while the
  completed run stops re-proposal for the month and the bundle and review still run.
  `jobMapCall` records call duration, follow-up job counts and, when re-proposed, the
  rejected-job count, missing carried jobs and job issue count; `verdictCall` records
  the verdict batch calls and `retriedBatches`, the batches whose call failed and
  were sent once more as two halves. Every story-map call (job map,
  verdicts, page jobs, no_job revision and re-judge) carries the documented output
  ceiling from `ANALYST_OUTPUT_CEILINGS` for subscription models, so a provider
  default cannot cut a reasoning answer short; metered providers keep the provider
  default. Each call info carries provider usage entries with prompt/completion tokens
  beside the ceiling sent. Under a trusted story the proposal runs per story unit (`storyUnitsForJobMap`): one call per segment in story order (`SYSTEM_SEGMENT_UNIT`: jobs whose first segment it is, no brand job; `previous` holds only its stored jobs, `otherJobs` the rest by slug, statement, page and segments) and the site unit last (`SYSTEM_SITE_UNIT`: brand job, `[]` jobs, `pageTypeRules`, `excludePaths`, `newsQueries`, summary; sees `segmentJobs`). A stored brand job, `[]` job or job whose first segment left the story belongs to the site unit. Pages go as path and title above 120 (`JOB_MAP_COMPACT_PAGES_THRESHOLD`). The merged units are the first pass for the unchanged correction and checks; a unit whose call fails on every account is sent once more (a `story-unit` follow-up with `resent: true` records the first error) and fails the run if that fails too; `jobMapCall.followUps` carries one `story-unit` entry per unit (`unit`, `part`, `of`). Without a trusted story the map is one call. Old stored `pages`, `storyMapIssues` and string
  `excludePaths` load without them / with a fallback reason.
  A separate **page-job call** (`lib/research/page-jobs.ts`, stored as `pageJobs` on
  the job map) assigns every indexable page in its tranche (no cap, sent in batches of 100) to the one
  settled job whose searches it answers, or null with `utility` / `no_job` and a
  `note`: for `no_job` one sentence naming the page's topic, who searches it and why
  no supplied job or story segment covers it; for `utility` what kind of utility page
  it is. It judges by title, h1 and description only, never URL folder or neighbours;
  a catalog record does the buy job of what it sells; a page answering a research
  need for a hero's segment answers that research job when one exists; a job's own
  page is not re-judged and listing pages are not sent to the call. Unchanged pages
  carry their verdict and note while path,
  title and job still exist; retitled pages, pages whose job was retired and pages
  of a job that handed a page to a new job (`pageJobsCall.splitJobs`,
  `rejudgedSplit`) are re-judged. A blog index/category/archive/tag page is utility; an
  about/team/reviews/testimonials page answers the brand job. Each batch's contract
  re-proposes once, a batch whose call fails is sent once more as two halves, and
  `pageJobsCall` records timing, batches, retried batches, tranche/carried/deferred
  sizes and the reason. Pages this call leaves `no_job` go back once to the job map as
  `pagesWithoutJob` (path, title, h1, description), together with the category and
  service pages folded into a job owning another page (`foldedOwnPages`, translations
  by locale prefix excluded, marked `foldedInto`; one the revision gives no job keeps
  its job); the revision's page inventory is
  only those pages (the settled jobs arrive in `previous` with their own pages), it adds the jobs they
  answer (zero-query allowed), passes the same job-map checks with one re-proposal,
  and then only those pages are re-judged under the same note contract. A page that
  was a job's own page before the revision and loses that ownership when the
  revision retires or moves the job keeps a page-job verdict pointing to the owner
  or its retirement successor, with a reason naming the owner and (when retired) the
  successor and retirement reason; home, action and listing pages keep their rule. Searches
  landing on those re-judged pages are judged against the revised jobs in the same
  run (Search Console only). A page still `no_job` stays `off_story` with basis
  `no_job` and its note as reason (`no_job` only for a carried verdict from before
  notes); every other `off_story` page carries its job's reason. A page with neither
  a job nor a page-job verdict (not home, action, listing or excluded) is never
  reported `off_story` with reason `no_job`: its path is listed in the run's issues
  (non-blocking; the dry run carries `pageJobsIssues` and `attributionIssues`), and
  with no evidence segment it is attributed as `unjudged`. Every verdict batch
  shows each query the page it lands on most (path and title) as context for what the
  site offers under that name; the query's own words still decide the verdict.
  **Story attribution** (`lib/research/story-pages.ts`) is computed, never stored:
  intent jobs (page targets plus page-job verdict) give segments; conflicting
  page-job verdicts across locale variants of one folded page choose a
  no-segment verdict first, then the source path's verdict, then the
  lexicographically first path; action pages
  come before excluded, utility and no_job and home after excluded, both serving
  every segment; evidence counts only 90-day Search Console impressions
  from judged non-brand queries tied to a job (demand, or context with a job); noise,
  out-of-market, job-less context and unjudged traffic stay out of the denominator,
  brand is skipped, and a job without segments counts as no segment. Evidence starts
  at 10 job-tied impressions with a 25% segment share and is reported beside intent,
  never merged. A page with no intent job takes its evidence segments; a listing
  page is utility unless its job-tied evidence reaches that threshold; topic map and
  taxonomy read listing as blog and action as other.
  Status is `excluded`, `utility`, `off_story`, `unjudged`, `not_ranking`, `ranking`
  or `wrong_audience`; nothing with segments is outside the plan. `scripts/story-map.ts --dry-run` writes attribution records and reports the page-job call;
  `--no-search-console` drops Keyword rows from the job-map input and evidence.
  Story labels read a card's targeting job page, then its job, until the plan refresh
  consumes the computed attribution.
  The taxonomy is projected from it, money before content. The brandscript drafter
  classifies money pages from the job map's page types and no longer writes
  `searchStages`; old stored stories carrying it read without them. An automatic
  review marker is kept in `lib/research/taxonomy-review.ts`.
- **Monthly bundle.** One per site per month, idempotent. Paid keyword inputs
  combine ranked queries and stored keyword forms with recently observed demand
  forms claimed by the approved taxonomy; the map review can veto them. Claimed
  research forms reserve 20% of the keyword-query cap, with omitted/unclaimed
  and attribution-excluded counts reported. `researchDeferred` in the plan
  and stored report lists each unclaimed or scope/provenance-excluded phrase
  with its reason. Compact receipts count omitted phrases and point to the
  full report. A phrase may still have measurements from another channel.
  SERPs use eligible in-market ranked
  queries; paid AEO uses attributed, verbatim PAA questions from scoped SERPs,
  not generated coverage templates. Keyword discovery seeds are model-proposed
  from business facts, page titles and known queries, then capped. Seed inference
  needs no market, but paid discovery and other location-priced sections are
  skipped when market resolution fails. SERP is estimated at 4,000 micros per query.
  Reuse is locale-scoped; monthly SERP/AEO reuse is month-bounded, while valid
  historical keyword volumes inform rotation. Resume requires explicit approval
  and `--resume`, the original locale/selections/cap, and reconciled outstanding
  reservations; it can only narrow the original paid selections and spend within
  the remaining cumulative cap and monthly allowance. Competition resumes only
  original receipt choices, not fresh investigation.
- **Demand clusters.** `DemandMapCluster` rows keep an `identityKey`; a new cluster
  supersedes an old one at Jaccard ≥ 0.2.
- **Runs.** `ResearchRun` holds the unified columns; article research dual-writes
  the legacy tables, and the keyword-research read falls back to them. The legacy
  tables are still live.
- **AI providers.** `lib/ai/provider-chain.ts`, chains in `/SOCIAL/configs/llm.env`
  (`LLM_*`, `ANALYST_LLM_*`, `CONTENT_LLM_*`). CommandCode is sent
  `reasoning_effort: low` by default (`LLM_COMMANDCODE_REASONING_EFFORT` overrides;
  `off` removes reasoning) because its 65,536-token output cap includes reasoning.

## Board

- `Opportunity` rows come from the detectors in `lib/funnel/` and research
  drafting. The board order is `opportunityOrder()`
  (`lib/funnel/opportunity-order.ts`): evidence class, then score, then age.
  Research ideas are ordered by `comparePriority` (`lib/research/priority.ts`:
  money, content and foundation tracks; foundations lead while `foundationsGate`
  says the site is too invisible).
- Priority version 5 retains hundredths on the existing 0–100 scale. Eligible
  scores are recomputed at the end of a pipeline run and nightly
  (`scripts/rescore-nightly.ts`). `lib/funnel/legacy-freeze.ts` blocks writes to the
  legacy tables, `researchRun` included.
- Who may produce or change each opportunity type:
  [`architecture/opportunity-capability-ownership.md`](architecture/opportunity-capability-ownership.md).
  Producer eligibility is declared per type; per site, only a currently detected
  `phase3:topic-map` draft transfers its eligible type. Clusters alone do not.
  Refresh parks detector-produced detected rows of transferred types, then runs
  detectors for the remaining types; lifecycle sweeps and canonical-decision
  suppression are site- and detector-owned-type scoped. Missing detector inputs
  are reported by type. Historical observation: on 2026-11-25, the former
  whole-board takeover had left nine detector capabilities without a producer
  and parked 109 rows the map could not express. Evidence refresh is idempotent;
  human decisions and independent producer rows are preserved.
- Positive business-schema comparisons are stored on audit pages separately
  from issues. A detected O6 mismatch needs strictly newer matching evidence
  for its supporting URL, field and representation to close as corrected.
  Missing comparisons and conflicting observations cannot establish a fix.
- Recommendation reuse requires the archived packet and dependency manifest to
  match the current scoped packet and versioned dependencies. Monthly-review
  replay reads only stored evidence at or before its cutoff and writes to a
  database clone. Shadow comparison requires a valid, matching current decision
  archive. Task acceptance captures a site-scoped evidence baseline in the
  transaction, recording an explicit unobserved reason when evidence is
  unavailable; later refreshes preserve accepted work and newer human decisions.
- Volume measurement is for the site's explicitly tracked query grid and exact
  requested locale. Reuse requires a finite, nonnegative provider volume recorded
  in the requested month (zero is valid); absent/null values, other months or
  locales are measured again. Query identity uses shared canonical keyword
  normalization. Share-of-voice and competitor page-gap reads and profile cache
  reuse require the active site's scope.
- `scripts/reanalyse-all.ts` reanalyses active sites independently. `--apply`
  takes a board snapshot first: each site’s opportunity state and research-finding
  evidence selection are recorded, scoped to `--site <id>` or explicitly to all
  sites. Restore requires `--site <id>` or `--all`; site restore leaves other
  snapshot sites untouched. It restores opportunity projections and research
  evidence activation, not evidence contents or accepted work. Newer human
  decisions/progress are preserved; post-snapshot detected opportunities are
  parked and post-snapshot evidence is deactivated where safe. Concurrent changes,
  missing rows and evidence used by preserved work are reported as rollback
  conflicts rather than overwritten.
- Owners decide in the UI (`components/funnel/decision-bar.tsx`) or over MCP
  (`seo_decide_opportunity`).
- Weekly outcome sweeps run independently for each active site. They check
  delivered tasks against their acceptance baselines after at least 28 days
  from the task's last update. Unjudged results remain eligible for retry.
  Follow-ups enter the board for review; only a person can confirm a win.
  The separate `measure-delivery-outcomes.ts` cron still scans published
  `Delivery` rows across projects, up to 100 at a time. It writes a descriptive
  comparison of two 28-day GSC windows to the delivery itself.
- The Overview page renders the board (`components/funnel/plan-board.tsx`,
  `lib/plan/board.ts`): one card per job (plus segment-level items and pages with
  no job) in the plan read's order, never re-ranked. Each card shows the first
  unfinished step of the fixed ladder (findable, exists, right audience, leads to
  the offer, ranks) with a fixed action type and the item's measure/`doneWhen`
  done check; later steps collapse under the card. Owner-facing text is plain
  words only; machine strings (plan keys, action type and opportunity type codes,
  crawl ids, role labels) sit behind one collapsed "Details for agents" per card.
  Open Opportunity cards sit
  under their job, duplicates fold under their keeper, flags show, "This month"
  takes the first 3–5 open jobs in board order (`selectThisMonthJobs`),
  and the rest, finished cards, and "Outside
  the plan" are folded. A site without a trusted story shows the no-story prompt.
  `seo_get_plan_queue` returns only accepted cards in board order with action
  type, target and done check.

## Plan

- `PlanItem` (per site, unique `(siteId, key)`) holds plan items. `lib/plan/`
  loads the trusted story (`readBrandscriptStory`),
  the stored job map, the latest completed crawl's indexable pages and internal
  followed `AuditLink` rows, `attributeStoryPages` over 90 days of Search Console
  and 28-day Page/Keyword data; `--no-search-console` reads no Search Console
  data and falls back to stored `keyword_metrics` volume, labelled an estimate.
- Plan page identity (`lib/plan/identity.ts`): the crawl's canonical target when
  recorded, query/fragment dropped, path normalized, and a leading locale segment
  folded to its source page; query variants, canonical aliases and translations
  collapse to one attribution record and slot, and translations appear as
  `variants` sub-rows. Search Console page stats, query-landing demand, links,
  redirects and stored plan pages resolve through this key. `pageIdentity` keeps
  its query semantics for monthly evidence.
- Query hygiene (`lib/funnel/query-hygiene.ts`): trailing funnel-stage labels
  (`informacional - tofu`, `transaccional - bofu`, `comercial - mofu`,
  `navegacional - mofu`, `(TOFU)`) are stripped at GSC ingestion, query
  performance read (merging the cleaned rows), evidence detection, job-map
  load/parse and topic-map/bundle reads and writes; label-only queries are
  dropped. `parseVerdicts`, `buildQueryLandingPages` and owner saved/tracked
  keyword routes clean before storing.
- Holes (`lib/plan/holes.ts`): `not_ranking`, `unlinked_product`,
  `wrong_audience`, `off_story`, `missing_page` (job and segment),
  `no_next_step` (job and page). Brand jobs get no `not_ranking` or
  `missing_page` item. `product` pages are measured by indexable + linked from
  their job hub (`jobs[].page`), not ranking: they produce no `not_ranking` hole;
  an unlinked or non-indexable product page owned by a job is
  `unlinked_product` (`unlinked_product_pages`); a product page serving no
  segment (off_story, utility, excluded or unjudged) is left out of it. Hubs,
  categories, services and content keep the ranking measure, and a site with no
  product pages emits no `unlinked_product`. A job's demand queries are the deduped union of its demand
  verdicts, mapped `queries`, and 28-day Search Console queries landing on pages
  the job answers (`pageQueries28`); `missing_page` uses that union, so a serves
  job with landing demand and empty mapped queries still gets an item. Direct
  contact links (`tel:`, `mailto:`, `sms:`, `whatsapp:`, WhatsApp/Telegram
  messaging hosts) are stored by the crawler in `AuditLink` (`lib/contact-links.ts`)
  and counted as a next step; they are excluded from internal-link coverage and
  outside-crawl unknown checks. Action pages serve every segment ahead of
  excluded/utility/no_job. Link targets resolve one redirect hop and compare
  with the plan key; `AuditLink` has no location field, so every internal
  followed link counts for `no_next_step`. A `no_next_step` page needs
  complete link evidence: stored distinct internal targets for the page at least
  `AuditPage.internalLinks`; a stored next step counts even when links are
  incomplete. Evidence covers the targets too: each internal followed target
  resolves through one redirect hop first. A page with complete links and no
  next step is a `no_next_step` page, including a page with `internalLinks` 0,
  only when every one of those targets is in the crawl; a next step found among
  crawled targets still counts. If any target is outside the crawl, or its links
  are not stored, the page is unknown: no item, and it never closes an item.
  The plan read, the CLI and the board's Plan section show
  link coverage in one line: pages with segments, complete, links not stored,
  links to pages outside the crawl. No trusted story or no story map proposes
  nothing and leaves existing open items alone; the plan reads empty with that
  reason.
- `refreshPlanForSite` (`lib/plan/refresh.ts`) upserts proposed items per hole,
  leaves dismissed items dismissed, and marks an accepted open item `done` only
  when the hole is gone; a proposed item whose hole is gone becomes `closed` (no
  longer detected), never done. A done or closed item whose hole recurs reopens
  (done with an acceptance returns to accepted, otherwise proposed); a legacy
  done row without an acceptance whose hole is gone becomes closed. It never
  closes an open `no_next_step` item while its link evidence is unknown, updates
  open items' current segment, role and pages, never changes a baseline, and
  returns `completed`, `closed` and `reopened` counts plus collisions. The pure
  `planRefreshOperations` is the same decision used by the read-only replay. An `unjudged` page gets no plan item and never closes one: an open
  item whose page is unjudged stays open until the next cycle's page-job tranche
  judges the page, for every tenant with no config or flag. On every refresh,
  read from the saved job map rather than a
  same-process hook, an open item keyed `<hole>:job:<retired slug>` follows the
  saved retirement history to the job that exists now and moves to
  `<hole>:job:<successor>`, keeping status, decision and baseline; the refresh
  never closes an item because its job retired. When a retired job's open item
  and a row already at the successor key share the same hole key, one row
  survives: a dismissed or done row at the successor key is never reopened, a
  non-hole (review) row is never displaced, an accepted decision beats a proposed
  item, and equal standing keeps the oldest baseline (earliest `createdAt`, then
  the row already at the successor key); the survivor keeps its status, decision
  and baseline and the other row is removed with its decision and baseline
  discarded. The refresh result lists every collision (successor key, kept row id
  and status, each discarded row id, old key, status, decidedBy and decidedAt),
  and the CLI and worker log print it. It runs at the end of the crawl job
  (`scripts/job-worker.ts`), at the end of `runTopicMap` execute mode, and from
  `scripts/plan.ts` (non-dry-run).
- The crawler stores every crawled page's links in `AuditLink`, deduped within a
  page by `(targetUrl, isNofollow)` keeping the first anchor text, with no
  crawl-wide or per-page cap. It decodes HTML entities in href before
  `normalizeUrl`, so stored targets match the URL a browser requests. A page
  whose stored link targets are fewer than its `AuditPage.internalLinks`, or
  whose target is outside the crawl, is unknown evidence for the plan. The
  backlinks route pages crawl links in a stable `id` order.
- Slot order (`lib/plan/order.ts`) is computed when read: segment priority in the
  current story order (null last, "Outside the plan"), role (action, offer, guide,
  entry), demand desc (28-day Search Console impressions; without them stored
  keyword volume as an estimate; no number last), urgency desc (click loss on
  the item's pages, previous 28 days minus current, floored at 0), key. The plan
  read returns the ordered slots (every indexable page with segments, plus the
  new pages holes call for) and the ordered hole items.
- `scripts/plan.ts --site <id> [--dry-run] [--segment-order ...]
  [--story-map-file ...] [--no-search-console]` refreshes and reads one site;
  `--dry-run` writes the would-be items and ordered plan to JSON and never
  queries `PlanItem`.
- Open Opportunity cards (`lib/plan/cards.ts`, returned as `cards` by
  `readPlanForSite`, the CLI and the dry run): target page from stored structured
  fields resolved through the plan key; a card is attached to the job owning its
  target page when that attribution serves a segment, and off_story/utility/
  excluded/unjudged targets or no-target cards with no job serving a segment go
  outside. Labeled-query cards are dropped by query hygiene. Duplicates on job
  (or both outside), target page and action kind collapse; technical cards with
  an overlapping cited crawl defect type and the same action kind also collapse,
  with an accepted card surviving a detected one and the collapsed ids listed.
  Technical/fact cards whose cited evidence (latest-crawl issue type at an
  indexable target, or latest-crawl copy containing the `targetCheck.quote`) is
  absent are flagged `no longer reproduced`; cards past `expiresAt` are flagged
  `expired`; no flag changes the stored Opportunity status and code never
  accepts or dismisses a card. `loadPlanCards` reads open opportunities
  (`detected`, `accepted`, `in_progress`), cited evidence records, the latest
  crawl's issues and fact-target page copy; fakes without those readers return
  no cards.
- The opportunities page renders a minimal Plan section (`components/funnel/
  plan-section.tsx`) in plan order, with off-story items collapsed under
  "Outside the plan" and their attribution reason, job-attached open cards in a
  collapsed list with their flags and collapsed duplicate count, and outside
  cards under "Outside the plan" with their reason. Accept / dismiss records
  `decidedBy`/`decidedAt`; accepting an individual opportunity card creates no
  task. Monthly initiative acceptance has its separate transaction-and-dispatch
  flow above. Done is code-only.
  The Overview page hosts the board; the opportunities page keeps this Plan
  section as a detail view.

## Monthly review

- **Run.** `MONTHLY_REVIEW` builds the pack (`reports/monthly-site-review-pack.ts`),
  the site brief and the open cards, drafts a brandscript first when the site has
  none (unconfirmed), then makes one analyst call (`ANALYST_LLM_*`; Flash first,
  temperature 0). The analyst has up to 40 read-only tool calls. It cannot
  purchase provider measurements.
- **Checks.** Every cited number is checked against the pack; a failed review is
  stored as failed and never published. Each card gets a disposition with a
  `target_check` quote; implementing needs a quoted defect on the stored copy, and
  work that creates a page stays `investigate`. A citation with no date, page text
  older than the review period, or evidence older than the page's last change or
  delivery is stale: the intervention must verify it first.
- **Output.** 0–5 initiatives (`MonthlyInitiative`; zero is a stated hold), interventions per page (with
  segment, SB7 element and checklist score, all information only), `card_placements`
  (attached, kept or closed), and the review's own `Opportunity` rows, de-duplicated
  against open cards. Stop, close or change advice on owner-accepted work is stored
  as `MonthlyWorkAdvice` for the owner to accept or dismiss; nothing changes by
  itself.
- **Order.** The analyst's own, by business value in the accepted story, with
  `priority` saying why; code keeps it. The pack's `market_evidence` carries dated
  demand trends (comparable periods, same months last year) and the weekly
  research as attributed leads.
- **Re-run.** A later valid review for the month detaches the open cards of an
  undecided initiative it no longer proposes and deletes it, or sets it
  `withdrawn` (decided by `monthly-review`) while a closed card names it; the same
  key restores it. Only the latest valid review's initiatives can be decided
  (`assertCurrentReview`); the board hides withdrawn ones.
- **Schedule.** On or after the 2nd; the first reviewed month is 2026-12. Only a
  valid review whose cutoff is on or after the month's last day stands as that
  month's review. The save runs in one transaction with a 120 s ceiling.
- **After.** Acceptance persists the owner decision, eligible card decisions,
  task baseline and idempotency state in a serializable transaction before
  external preparation/dispatch (`funnel/monthly-initiative-accept.ts`). A
  preparation refusal leaves accepted work visible for recovery; it does not
  roll back the human decision. The weekly sweep attaches new cards to accepted
  initiatives (`funnel/monthly-initiative-attach.ts`).
- **Task preparation.** Local preparation claims are revision- and lease-bound;
  action/site/executor are rechecked before saving a prepared task
  (`research/local-preparation.ts`). If a site is externally managed, work is
  handed off rather than locally dispatched. Preparation is not delivery.
- **Replay.** `scripts/monthly-review-replay.ts` runs a review without saving.

## Business knowledge

### Storage

- `BusinessKnowledgeDocument`: one per project; compare-and-swap head with `revision`
  and `acceptedRevision`.
- `BusinessKnowledgeRevision`: immutable full snapshots with reason, changed field
  paths, service principal, and up to 100 affected pending `ResearchAction` ids.
- `BusinessKnowledgeAcceptance`: append-only acceptance history;
  `BusinessKnowledgeReceipt`: idempotency receipts.

Shape `business-knowledge/1`: each field is a fact `{ value, provenance { kind,
status, evidenceUri, … }, publicationUse, locale? }`, validated by the strict
`businessKnowledgeFieldsSchema` (`lib/projects/business-knowledge.ts`). The published
contract is `contracts/business-knowledge-v1.schema.json`; it matches the code.

### Fields (18)

| Field | Written by | Read by |
| --- | --- | --- |
| businessName, services, location, serviceArea, differentiators | extraction, research proposal, API | AEO, job map, research seeds, bundle; `services` also the editorial brief |
| verifiedTrustEvidence | API | AEO question set |
| audienceMotivations, concerns | extraction, research proposal, API | job map, AEO, bundle (`audience`), initiative brief |
| conversionGoals, prohibitedClaims | extraction, proposal, API | site brief, initiative brief |
| voice | extraction, proposal, API | editorial brief (before `EDITORIAL_VOICE`) |
| market, audienceMarket, audienceMarkets, audienceLanguages | API, business page (`components/business/audience-editor.tsx`) | site context (`site/context.ts`), research policy and plan, job map; the bundle needs a market |
| mapsPoints | API, confirmed by owner or workspace administrator | `approvedMapsPoints` reads the accepted revision for the specified site only. Generic knowledge prompts omit coordinates. |
| ownerStatements | WAH Settings (owner) | site brief, brandscript drafter (proof) |
| brandscript | drafter (unconfirmed); WAH Settings on accept (owner) | `readBrandscriptStory`: analyst, interventions, editor briefs, the read-only business page |

### Writers

1. **Extraction**: `ensureBusinessKnowledge` (`projects/business-knowledge-extract.ts`),
   daily, from crawled pages; provenance `ai_observation`.
2. **Research proposal**: `proposeKnowledgeFromResearch`
   (`research/knowledge-proposal.ts`) at the end of each research run, up to 10
   fields, `research_observation` / `advised`; never over a confirmed fact.
3. **Project API**: `app/api/projects/knowledge/route.ts` and `…/correction`, with a
   `document:write` credential bound to the project. WAH's `publishOwnerKnowledge`
   uses it; owner edits carry `owner_input` / `owner_confirmed`.
4. **Business page**: market and audience fields.
5. **Brandscript drafter**: `draftBrandscriptForSite` (`brandscript/draft.ts`, CLI
   `scripts/draft-brandscript.ts`, also before a monthly review when none exists).
   Proof may cite only trusted facts.

`SiteProfile.topics`, `.audience` and `.constraints` are research targeting, written
by `research/policy.ts` and `connectors/service.ts`, not business facts.
`ConnectorContextSnapshot.businessFacts` is an observed crawl snapshot.

### Bootstrap and readiness

`lib/tenants/analysis.ts` inspects site records, context, topics, knowledge, crawl,
policy-window research and open work, then reports each gap and an overall `ready`
result. A ready knowledge step means usable trusted facts **or** usable
unconfirmed observations; it does not mean those observations are trusted. Only
owner input/confirmation and accepted-revision facts enter the trusted split
(`site/context.ts`); crawl extraction writes `ai_observation` / `assumed` facts
for internal use. Research seeds prefer trusted services, then observed queries,
then trusted differentiators.

Extraction reads the site's own completed crawl pages, falling back to site pages
it fetches, and reports coverage and attribution. It preserves fields already in
the current document; an unchanged extraction or language-only pass does not
write a knowledge revision. Profile bootstrap fills only missing language/topics:
it locks the active site/project and compares the profile snapshot before updating,
or uses duplicate-safe creation when no profile existed. A concurrent owner edit
is preserved and reported as pending. Context identity is rechecked before any
write; missing language can be bootstrapped from page language, but unresolved
language remains a gap.

Scheduled research uses the enabled policy's cadence, the project's time zone and
the current policy revision. Bootstrap reads the profile again before queueing so
the run receives current topics; the research service rechecks active ownership,
policy and schedule-key scope under transaction locks. `scripts/sync-research.ts`
is an operator backfill: it skips inactive/mismatched sites, external-authority
sites, manual cadence and profiles without topics, and reports each result.
Missing research and completed runs with zero sources and findings are not
evidence of readiness; a completed run needs at least one source or finding.

### Trust

The site brief (`site/brief.ts`) splits knowledge into `facts` (trusted:
`isTrustedKnowledgeFact`, owner-written or owner-confirmed, or carried by an accepted
revision) and `unconfirmedFacts` (AI observations, research proposals). Prompts
treat unconfirmed facts as leads only. The brandscript reads as `trusted`
(owner-accepted), `unconfirmed` (AI draft) or `none`.

## Integrations

- **WAH and site-agent**: `app/api/internal/platform/*` (projects, jobs, analytics,
  site context, research) with service tokens; connector v1 under
  `app/api/connector/v1/*` ([`site-agent-connector-contract.md`](site-agent-connector-contract.md)).
- **MCP**: [`external-execution-mcp.md`](external-execution-mcp.md).
- **Wix**: `lib/bridge/client.ts` and `lib/delivery/`; [`wix-delivery.md`](wix-delivery.md).
- **Editorial**: `EDITORIAL_URL` / `EDITORIAL_TOKEN`; the brief is the contract
  ([`editorial-article-lane.md`](editorial-article-lane.md)).

## Release, as practised

`deploy/README.md` has the commands.

1. Build in an isolated checkout of the release commit (`npm ci`,
   `npx prisma generate`, `npm run build`), never in `/SEO`.
2. **Web**: `node scripts/stage-production-web.mjs --source … --build-dir .next
   --release-dir /SEO/.releases/web/<shortsha>-<utc> --env-file <installed slot's .env>`,
   atomic swap of `current`, `pm2 reload deploy/ecosystem.config.cjs --only crawlseo`.
3. **Worker and MCP**: `node scripts/stage-production-worker.mjs <src>
   /SEO/.releases/worker/<sha> <sha> --env-file "$(readlink -f /SEO/.releases/worker/current)/.env"`,
   atomic swap, reload `crawlseo-mcp`. systemd takes the slot on its next timer and
   derives the expected SHA from the `current` link.
4. **Smoke**: `CRAWLSEO_WORKER_RELEASE_DIR=/SEO/.releases/worker/current
   /SEO/scripts/start-worker-production.sh --smoke` (a site-less `AGENT_TASK` job must
   end `FAILED / AGENT_SITE_REQUIRED`), then `curl
   https://crawlseo.helloada.app/crawlseo/api/health`.
5. Write `/SEO/.releases/ROLLBACK-<date>.txt` before the swap. Rollback points
   `current` back and reloads.

No script applies migrations: `npx prisma migrate deploy` runs by hand from the
slot. The worker refuses a slot whose generated client does not match its schema.

## Known gaps

- Cron and the launchers run from the mutable `/SEO` checkout, so `/SEO` must stay
  on the released branch.
- `lib/delivery/` and its tests carry tenant-named packet formats (Atelier, and
  Susi's retired Wix site). Nothing new may use them; removing Atelier's needs its
  live page re-delivered.
- The research proposal fills `audienceMotivations` with queries and `concerns`
  with analyst notes; the trust split keeps them out of `facts`.
- The brandscript is not re-offered when evidence contradicts it.
- Research jobs expire after about 21 days queued; the weekly AEO evaluation fails
  about half its questions (`~/.local/share/crawlseo-aeo-evaluation.log`); the
  outcomes cron logs only `[]`.
- The site ownership migration leaves ambiguous legacy clusters and
  opportunities unassigned. It counts retired sites when checking for a sole
  owner. Production rollout and verification are pending.
- `normalizeSiteDomain` exists three times (`dataforseo/serp-attribution.ts`,
  `dataforseo/serp-competitors.ts`, `research/execution-authority.ts`).
- `ConnectorBindingTransfer`, `LegacyBudgetImportReceipt` and
  `LegacyBudgetSourceFreezeReceipt` have no reader or writer.
- `deploy/ecosystem.config.cjs` declares an unused `crawlseo-worker` PM2 app.
- The production database lists two migrations not in the repository
  (`20261111140000_agenda_snapshot` and its `_meta`); `migrate deploy` works.
- Paid bundle/provider behavior, including billing, provider response attribution,
  and competitive resume against live changing sources/geography, has unit/fixture
  coverage but has not been verified against live provider calls or production
  receipts. Discovery quality and whether the selected seeds/queries represent
  actual customer demand remain unproven without outcome evidence.
