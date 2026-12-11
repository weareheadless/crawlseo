# Research pipeline plan

## What we are building

One per-tenant research loop for CrawlSEO:

```
charter → decision plan → evidence → findings → demand forms
       → opportunities → website page · SEO content · social posts → 28-day outcome
```

The same code runs for a one-van local business and a multi-location brand. What
changes is the charter (segments, locations, competitors, goals) and the policy
(budget, cadence, source cap). No enterprise mode, no per-tenant branch.

## What "better" means

Three signals, all already in the system:

| Signal | Where it is measured | What it tells us |
| --- | --- | --- |
| Accepted | Opportunity/Task flow | The owner found the finding worth doing |
| Validated | Monthly keyword bundle | The demand form is real demand, not a guess |
| Moved | 28-day outcome | The shipped page/post changed a number |

If a prompt or source change does not improve one of these without raising cost
or run time, it is not better. There is no scoring rubric or eval harness.

The only extra check is a three-charter smoke, read by a human in about fifteen
minutes (see Phase 2).

## Current state (2026-12-11)

Done:

- Design: `docs/unified-research-pipeline.md`.
- Plan contract, prompt, parser, model call: `lib/research/plan.ts`.
- Plan wired into `runResearchRun`: stored on the run, `stage` transitions,
  plan-derived queries, provider dispatch by question source, findings with
  `questionId`/`lens`/`implication`, evidence bridge.
- Migration `20261211193000_research_plan` applied.
- Buyer-voice provider: reviews, Q&A, forums and Reddit pointers through the
  DeepSeek research account; `reddit_serp` retired from the pipeline.
- Host model router: `llm.env` chain, last-good-account memory.
- Demand trend deltas: `lib/research/trend-delta.ts`, no provider or new table.
  Dated monthly series and two dated measurements are compared; an undated
  positional list is never called a trend.
- First-party voice: `lib/research/first-party-voice.ts`, deterministic from the
  latest completed crawl, no model call.
- Three-charter smoke: `lib/research/smoke-charters.ts`,
  `scripts/research-smoke.ts`, `npm run research:smoke`.
- Finding handoff: `lens`/`questionId`/`implication` reach the social planner
  payload and the content writer's evidence.
- Recovery: `lib/research/recovery.ts`, called by the worker at startup and
  every ten minutes. The 11 stuck runs were cleared on 2026-12-11; the Monday
  `sync-research` cron was removed.

Open:

- A live trend on a second tenant, and the monthly bundle writing dated months
  into payloads. The 2026-12-11 disposable run proved the read on freshly bought
  `keyword_overview` data: 4 rising and 4 falling forms on 2026 windows. Payloads
  written before `trendMonths` existed still count as no history until the next
  bundle buys those keywords again.
- Remove the legacy `ResearchAction` producer and keep one research page. The
  disposable run proved findings reach `Opportunity` (3 rows, 0 `ResearchAction`),
  but `ResearchAction` still feeds agent tasks and editorial delivery, so removal
  is a migration rather than a deletion.

## Phase 1 — finish the sources

### 1. Demand-radar trend deltas (implemented)

No provider and no new table. `lib/research/trend-delta.ts` reads the keyword
evidence the system already bought and compares each form with its own history:

- a dated monthly series (`KeywordResult.trendMonths`, preserved from the
  provider's `monthly_searches`) compares the last three months with the three
  before;
- two dated measurements of the same phrase compare latest against earliest,
  at least seven days apart;
- anything else is counted as no comparable history, not as flat demand.

Thresholds are ±10%; the plan prompt shows up to four rising and four falling
forms, and the run report names the measured, rising, falling and no-history
counts. Payloads written before `trendMonths` existed have no dates and fall back
to measurement deltas; the next bundle that buys those keywords stores dates.

Only if a tenant still has no comparable history after two bundles: add one
Google Trends snapshot per plan-selected topic, capped at three per run, stored
as a `ResearchSource` with `provider: "trend_snapshot"` and the series in
metadata. No new table until a query needs one.

Acceptance: the reader proves rising and falling forms from a dated series and
from two measurements in `tests/research-trend-delta.test.ts`; zero extra
provider calls. A real tenant's first dated bundle is the first live proof.

### 2. First-party voice (implemented)

`lib/research/first-party-voice.ts` reads the latest completed crawl (bounded at
300 pages) and extracts at most five passages of 80–400 characters from quoted
or review/testimonial/client/customer sentences. It prefers review, testimonial,
stories, case-study, customer, client and about URLs, makes no model call and
adds no source. The plan prompt labels the passages as coming from the site's own
pages — some are the customer's words, some the business's — and forbids
attributing one to a customer. If none is found, the prompt says so instead of
inventing a quote.

Acceptance: `tests/research-first-party-voice.test.ts` proves a testimonial page
produces a bounded passage with its URL, a site with none produces no quote, and
ordinary service copy is not passed off as testimony.

### 3. Capability cleanup (implemented)

No live code imports `reddit-serp`; the connector names `buyer_voice` for the
`reddit` and `voice` request ids.

## Phase 2 — three-charter smoke (implemented)

Three synthetic charters, not customers:

| Fixture | Shape | What it proves |
| --- | --- | --- |
| `local-plumber` | one city, emergency service, price-sensitive | a short plan, reviews and local news |
| `multi-location-hospitality` | three locations, seasonal, international guests | segment and season questions, several locales |
| `b2b-consultancy` | national, long sales cycle, few high-value clients | competitor and offer questions, no local padding |

Each fixture is a `BuildResearchPlanInput` in `lib/research/smoke-charters.ts`
with a frozen evidence packet (`signals.now = 2026-12-01`), so a rerun is cheap
and repeatable. `npm run research:smoke` prints the three plans without writing
rows; `--prompt-only` makes no model call. Read the questions and answer three
pass/fail questions:

1. Is each question specific to that business (segment, place, offer,
   competitor, season)?
2. Does each name the decision it changes and a measurable success?
3. Would at least two of six findings produce a page or post the owner would
   publish?

Run on 2026-12-11 through OpenCode (`deepseek-v4.1-flash`, one attempt each):
plumber 4 questions, hospitality 6, B2B 5. Every question named a segment, a
decision and a success measure; named competitors and prices appeared where the
charter had them, and no fixture invented a local angle it did not have. Two
questions were dropped with named reasons (one query over the 12-query budget;
one `whyNow` over 300 characters). That is reported, not silent, but it is a
plan-validation choice worth revisiting: a question is usually worth more than
its third query.

Keep the last accepted output in the repo as the reference. A prompt change that
loses specificity or sourcing fails the smoke; revert it. Do not score it.

## Phase 3 — output handoff (implemented)

The finding is the brief for all three producers. No new subsystem.

| Output | What research gives it | Consumer |
| --- | --- | --- |
| Website | segment, page type, proof, offer, CTA (the implication) | content writer / site-agent |
| SEO | demand forms, query, intent, gap | monthly bundle, topic map |
| Social | angle, hook, proof, audience (theme + implication) | social planner |

Work:

- The social planner's finding payload now selects and carries `lens`,
  `questionId` and `implication` (`lib/social/bundle-for-prompt.ts`,
  `lib/social/plan.ts`); its prompt prefers the implication to the summary and
  forbids inventing one.
- `createResearchAction` carries the same three fields into the action evidence
  and `finding_refs`, so the content writer receives the implication inside the
  evidence it already reads. No change was needed in `lib/research/content.ts`.
- No change to the SEO handoff: demand forms already flow to the bundle and the
  board.

Acceptance: `tests/social-finding-handoff.test.ts` proves the fields survive into
the planner payload (and a null implication stays null). A full finding to a real
drafted post still needs a live editorial run.

## Phase 4 — operations and consolidation

- **Worker recovery in code (implemented).** `lib/research/recovery.ts` runs at
  worker startup and every ten minutes. From the job ledger it leaves a live job
  alone, reconciles a completed job with findings to `COMPLETED`, and fails a
  lost run with `WORKER_LOST`, `DISPATCH_LOST`, `JOB_FAILED` or
  `RUN_STATE_LOST`. It releases expired dispatch claims. The 11 stuck runs were
  cleared on 2026-12-11: one reconciled (4 findings, 29 sources), ten failed with
  a named code.
- **One scheduler (implemented).** The Monday `sync-research` cron was removed.
  `scripts/sync-research.ts` remains a manual all-site backfill; its header says
  so. The site cycle is the only scheduler.
- **One board (open).** Legacy `ResearchAction` writes are already off by
  default. Delete the producer once a live run proves findings reach
  `Opportunity`.
- **Restart (open).** The worker runs from `.releases/worker/current`, which
  needs a committed SHA; release and restart after the work is committed.

Acceptance: no run stays `RUNNING` without a live job; one scheduler; one board;
the worker completes a cycle.

## Budget and run time

| Stage | Cap |
| --- | --- |
| Plan | 1 model call (retry once on a bad shape) |
| Synthesis | 1 model call, 20 sources, 6 findings |
| Buyer voice | 6 searches |
| Competitor | 5 SERP + 1 Labs |
| News | 6 RSS queries |
| Trends | 0 extra calls (bundle) or 3 snapshots |

A new paid source enters only with a named cap and a line in the run report.
Run time target: under ten minutes for a normal tenant, under twenty for the
largest.

## Non-goals

- No evaluation harness, rubric, judge panel or score dashboard.
- No new trend table until a query needs it.
- No per-tenant feature flags, provider branches or "enterprise" path.
- No second scheduler, second board or second evidence store.
- No Reddit API workaround, no bulk copy of a page that disallows it.

## Order

1. Trend deltas from the bundle — done.
2. First-party voice from the crawl — done.
3. Three-charter smoke and the handoff fields — done; live smoke run on
   2026-12-11.
4. Worker recovery and scheduler cleanup — done; the worker runs release
   `006151f` from `.releases/worker/current` (SHA-verified, release smoke passed)
   and the Monday research cron is gone. The legacy producer remains.

Phases 1 and 2 are the research product. Phase 4 is what makes it run without an
operator watching it. Phase 3 is small and landed with Phase 2.

The live proof ran on 2026-12-11 on a disposable tenant (`harborview-plumbing.
example`): a completed run over 17 sources stored `8 demand forms examined, 4
rising, 4 falling, 0 with no history` — christmas lights +803%, heated blanket
+274%, furnace tune-up +119%, gift baskets +30% against pool cleaning −53%, lawn
mowing −45%, mosquito control −32%, air-conditioner repair −32% on 2026 windows.
The first attempt exposed that `trendMonthsOf` kept the provider's oldest 24
months; it now keeps the newest. Plan validation also no longer loses a decision
question to a field budget, and the synthesis contract states the 0–100
confidence scale instead of exemplifying `0`.
