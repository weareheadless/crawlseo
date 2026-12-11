# Unified research pipeline

**Status: design, 2026-12-11.** Parent requirements:
[product operating model](crawlseo-product-operating-model.md). The paid
measurement spine in [research to opportunities](research-to-opportunities-plan.md)
stays: a research finding's demand forms still enter the monthly bundle, the
topic map still gates the taxonomy, and the board still creates work only by
acceptance. This document covers the part that is still missing: one research
pipeline, owned per tenant, that produces decision-ready market research.

## 1. Why this exists

The measurement half of the loop works. The research half does not yet have a
shape of its own:

- A run starts from `topics` and expands each one into a few query variants
  (`boundedQueryPlan`). Every tenant gets the same shape: the topic, the topic
  plus "problems", the topic plus "news". It cannot say what decision the answer
  informs, or when the answer would be wrong.
- The sources are thin. Community evidence is Reddit threads found through a
  search index, which yields a URL, a title and a snippet — citable, not
  readable. News is Google News RSS. Competitors are one SERP and one Labs call.
  There is no buyer-voice corpus, no trend series, no competitor watch, no
  seasonality, no reviews, no video, no local calendar.
- Research has no memory. The next run starts from the same topics; earlier
  findings are not a source of questions or a way to stop re-asking.
- The research side has two outputs: the legacy `ResearchAction` queue and the
  funnel `Opportunity` board. Only the bridge makes them meet; a reader cannot
  tell which one is the product.
- There are two schedulers: the site cycle and `sync-research.ts`. A run can be
  created but never executed, which is how the table accumulated `QUEUED` and
  `RUNNING` rows with no job behind them.
- Reddit's Data API and robots policy ended the direct read. The current
  workaround is a search snippet, which is a signal and not a corpus.
- The model account can run out of credit mid-run. A research pipeline that
  depends on one key fails at the worst moment; the failure must be visible,
  bounded and recoverable.

The result is a pipeline that can measure demand but is weak at discovering what
to ask. This document fixes the discovery half.

## 2. One pipeline, seven contracts

```
Tenant Research Charter          durable, owner-editable, per tenant
        │
        ▼
Research Plan                    questions this run will answer
        │
        ▼
Collectors                       first-party, market, community, competitor,
        │                        demand, AI answers, calendar
        ▼
Evidence Ledger                  raw source + atomic observation + provenance
        │
        ▼
Findings                         one lens, one implication, demand forms
        │
        ├──► Demand handoff     forms → monthly bundle → topic map
        │
        └──► Opportunity board  finding + measured demand → accept → task
                                         │
                                         ▼
                                  Delivery → outcome
```

The unit of research is a **question that informs a decision**, not a topic. A
run is complete when each planned question has an answer, an explicit "not
enough evidence", or a recorded contradiction. That is what makes the output
usable by a business owner.

## 3. Tenant Research Charter

The charter is the tenant's research identity. It is data, not code; every
tenant has one, and no tenant name, market, language or business model appears
in `lib/`.

It contains:

- **Business model and offers** — what is sold, to whom, at what margin, with
  what capacity. Confirmed facts come from the business-knowledge document;
  research may propose `advised` facts but never overwrite `owner_confirmed`.
- **Audience segments** — who buys, why now, what they compare, what they fear.
  Each segment can have its own language and market.
- **Markets and locales** — where the audience searches, not where the office is.
- **Competitors** — the set the buyer actually compares, plus the domains that
  rank for the demand. A competitor list is a hypothesis until a SERP confirms
  it.
- **Seasonality** — peak and shoulder periods, local calendar, weather, tourism,
  regulation dates. Derived from the market and the tenant's data, not assumed
  from the northern hemisphere.
- **Goals and constraints** — growth target, capacity, exclusions, risk
  tolerance, budget, cadence.
- **Channels and formats** — where the audience already pays attention (search,
  video, social, directories, AI answers).
- **Owner questions** — the things the owner already wants answered. These are
  first-class plan inputs, not a prompt afterthought.

The charter is built from `SiteBrief`, `SiteProfile`, `ResearchPolicy`, the
business-knowledge document, and the owner's edits. It is revised when the
owner changes a fact or when research proposes an `advised` update. A revision
is a reviewable event, not a silent merge.

## 4. Research Plan

A plan is a bounded set of questions for one run. It is stored on the run, so a
reader can see what the run intended to learn before seeing what it found.

Each question carries:

| Field | Meaning |
|---|---|
| `id` | Stable within the run. |
| `lens` | Which research capability answers it (see §5). |
| `question` | One decision question, in the owner's language. |
| `whyNow` | The real timing signal: season, event, regulation, competitor move, demand shift. |
| `segment` | The audience segment, or null when the question is market-wide. |
| `horizon` | `30d`, `90d` or `180d`. |
| `sources` | The collectors allowed to answer it. |
| `queries` | 0–5 short buyer phrases, in the buyers' language. |
| `competitors` | Only names from the charter. |
| `decision` | What the owner will decide after reading the answer. |
| `successMeasure` | The measurable outcome that would prove the decision right. |

Rules enforced by the pipeline:

1. 3–8 questions per run; at least one demand and one buyer-voice question.
2. No question that cannot change an action; no generic "understand the market".
3. No invented facts, figures, sources, dates, events or competitors.
4. At most two questions may use paid demand data; at most 12 queries per plan.
5. A question that exceeds the budget is dropped and the drop is reported; it is
   never silently clipped.
6. The model proposes; code validates shape, budget, source support and tenant
   scope. Semantics stay with the model.
7. If the model cannot produce a usable plan, the run fails with a named reason.
   There is no deterministic fallback plan.

The plan is generated from the charter plus current signals: GSC queries and
pages, latest crawl and issues, competitor set, the calendar, earlier findings
and outcomes. The same code produces a different plan for every tenant because
the charter and signals differ. That is what "unique and owned per tenant"
means here.

The owner can review and edit the plan before it runs (phase B). The default is
automatic for a scheduled run; a manual run can require plan approval.

## 5. Research lenses

A lens is a capability: a prompt, a source plan and a finding contract. Every
lens writes the same finding shape, so one pipeline can run any combination.

| Lens | Question it answers | Sources | What it feeds |
|---|---|---|---|
| **Demand radar** | Where is demand moving, and when does it peak? | GSC history, DataForSEO keyword data, Google Trends, news, calendar | Keyword research, pre-season pages, timely content |
| **Buyer voice** | What are buyers trying to do, and what stops them? | Reviews, forums, Q&A, SERP snippets, support/sales notes, first-party search | Article angles, FAQs, landing copy, demand forms |
| **Competitor motion** | What are competitors doing that changes the choice? | SERP, competitor sitemaps, pricing pages, ads, press, social | Comparison content, offer positioning, gap opportunities |
| **Market pulse** | What changed in the market, regulation or calendar? | Google News RSS, government feeds, associations, local events | Timely lane, why-now, expiry, risk |
| **Offer-market fit** | Which offer fits which demand, and where is the margin? | Charter facts, GSC/GA4, competitor offers, reviews | Business opportunities, packages, service pages |
| **Channel shift** | Where is attention moving, and in what format? | SERP features, video/social demand, directories, AI answers | Content format, distribution, social, AEO |
| **AI visibility** | What do AI answers say, and who do they cite? | Perplexity, Google AI Overviews, DataForSEO AI visibility | AEO/GEO opportunities, entity pages, schema |
| **Local ecosystem** | Which events, partners and places create demand? | Local news, event calendars, directories, associations | Local pages, events content, partnerships, links |
| **Risk and contradiction** | What could make this plan wrong or unsafe? | News, reviews, regulation, first-party facts | Knowledge corrections, avoid/repair work, investigations |

The first three lenses are the default weekly set. Demand and AEO use paid data
only in the monthly tranche. The rest are selected by the plan when the charter
or a signal makes them relevant.

## 6. Evidence ledger

One store, three layers:

1. **Raw source** — URL, title, publisher, published date, language, market,
   hash, excerpt, retrieval date and access method. Large text can live in R2;
   the row keeps the key and the hash. A snippet and a full document are
   different source kinds and the synthesis prompt must know which it has.
2. **Observation** — one atomic claim extracted from a source: a trend, event,
   competitor move, pain, objection, price, regulation or seasonal signal. It
   points at its source and carries a date, market and confidence. Observations
   are written to the existing `EvidenceRecord` ledger with a
   `research_observation` kind; there is no second evidence store.
3. **Finding** — a synthesis of one or more observations that answers a plan
   question. It carries `lens`, `questionId`, the implication for this tenant,
   confidence, contradictions, and 0–5 demand forms.

Quality rules:

- A claim without a citable source is not a finding; it is a gap.
- A source without a publication date is not evidence of recency; its
  observation date is the retrieval date and it says so.
- A contradiction is stored, not averaged away.
- Freshness is measured against the question's horizon, not a global window.
- A paid source keeps its cost and raw payload, so a run's evidence has a
  receipt.

## 7. Demand handoff and the board

Every finding must produce either demand forms or an explicit "no demand form".
The forms are hypotheses, not measurements; the monthly bundle decides whether
each is real.

The handoff already exists and is kept:

- `demand-candidates.ts` reads `research_finding` evidence and gates forms by
  the approved taxonomy.
- `buildBundlePlan` adds the forms to the paid keyword plan, unmeasured first,
  with a reserved share of the cap.
- `runTopicMap` uses unmeasured forms as seeds, so a new site can build its
  first taxonomy from what buyers actually say.
- `bridgeFindingsToEvidence` puts the finding's gap into the funnel; the
  detectors create `Opportunity` rows; the board shows the why and the measured
  query.
- Only acceptance creates a `Task`; delivery and the 28-day outcome close the
  loop.

What changes: the board becomes the single work queue. `ResearchAction` is a
legacy projection, not a second producer. A finding either becomes `Opportunity`
evidence or stays context. There is no parallel "research actions" inbox.

## 8. Sources without the Reddit API

Reddit's Data API and robots policy are not available. The current code is right
to stop reading it and wrong to treat a search snippet as a thread. The source
strategy is:

**Community and buyer voice (free or cheap)**
- Search-index snippets for Reddit, Quora, StackExchange, niche forums and
  review sites. A snippet is a pointer, not a quote; the pipeline cites the
  thread and never claims to have read it.
- StackExchange API for Q&A where the niche has a site.
- Review platforms: Trustpilot, Google reviews, Yelp, industry directories.
  Prefer an official API; otherwise a SERP snippet with the source kind marked.
- YouTube search and transcripts, podcast indexes, newsletters and association
  feeds where they exist.
- First-party voice: GSC queries, site search, support emails, sales notes,
  reviews the owner already has. This is often the best buyer-voice corpus and
  needs no provider.

**Implemented: the buyer-voice provider**
`lib/research/providers/buyer-voice.ts` asks the host's DeepSeek research
account (`/v1/tools/search`, the same connection the editorial service uses) for
pages that match the plan's voice and community questions. It keeps only
classified buyer voice: reviews (Trustpilot, Yelp, Tripadvisor, G2, Capterra,
Clutch, DesignRush, Houzz and similar), Q&A (Quora, StackExchange), trade forums,
and Reddit. The source kind and access method are recorded in
`metadata.source_kind` / `metadata.access_method`:

- `search_content` — the page text the search API returned, bounded and stored
  as an excerpt, never a transcript.
- `search_result` — Reddit. The URL and title only; the page text is discarded
  and the synthesizer is told it is a pointer.

Every result carries the question id, lens and query that found it. A result
without a publication date uses the observation time and `date_source:
"observed"`, so it cannot pass a freshness window as if it were new. The
provider is capped at six searches per run; failures, drops and the cap are
reported in the run's provider notes. `DEEPSEEK_API_KEY` is a host credential
(one per box), never per tenant.

**Market pulse (free)**
- Google News RSS, government and regulator feeds, local event calendars,
  tourism boards, industry associations.
- Wikipedia/Wikidata for entities and related topics; open data for prices,
  permits and tourism statistics.

**Demand (paid, monthly)**
- DataForSEO keyword overview, related, suggestions, SERP and Labs competitors.
- Google Trends through DataForSEO or a licensed provider; store one snapshot
  per period so a trend is a delta, not a single point.
- AEO/GEO through Perplexity and Google AI Overviews, already in the pipeline.

**Rules**
- No scraping of a site that disallows it. No Reddit API workaround that
  violates its terms. A snippet is allowed; a bulk copy is not.
- Every source has an access method, a retrieval date and a reliability tier.
- A source a tenant names as excluded is never collected.
- Paid collection is capped by the bundle and recorded per run.

## 9. Orchestration

One scheduler: the site cycle. Stages are ordered, idempotent and report
`blocked` with the dependency, never silently skipped.

```
daily    knowledge presence, crawl
weekly   first-party refresh, plan, collect free sources, synthesize, bridge,
         timely proposals
monthly  DataForSEO bundle, topic map, opportunities, re-score
event    new signal (competitor launch, regulation, demand shift) triggers a
         plan or a re-plan
outcome  28-day measurement, then feed the result into the next plan
```

- `sync-research.ts` becomes a one-site wrapper or is retired; there is no
  second scheduler.
- A run is claimed atomically; a `RUNNING` run with no live job is marked
  `WORKER_LOST` after the grace period.
- Model calls have a deadline and a budget. The host router is
  `/SOCIAL/configs/llm.env` (commandcode → openrouter → opencode), read by
  `lib/ai/provider-chain.ts`; an account refusal (billing, expired key, unusable
  model) moves to the next account, and the model that answered is recorded. If
  every account refuses, the run fails with every reason named. The direct
  DeepSeek API is reserved for the DeepSeek research tools (search and fetch),
  not used as a chat fallback.
- A plan that cannot be produced fails the run before any paid collection.

## 10. Data model

Phase A is additive and small. The first slice added the run's plan and the
finding's provenance; the rest is added when a query needs it:

- `ResearchRun.plan Json?`, `planVersion String?`, `stage String?` — added.
- `ResearchFinding.lens String?`, `questionId String?`, `implication String?` —
  added.
- `ResearchRun.progress Int`, `coverage Json?` — not added yet: no reader needs
  them.
- `ResearchSource.sourceType String?`, `reliability String?`, `market String?` —
  not added yet; the buyer-voice provider will add them with its first reader.
- `ResearchPolicy.settings Json?` for lenses, segments, seasonality and owner
  questions. Typed columns are added only when a query needs them.

No new table in phase A. The plan is JSON on the run; observations use
`EvidenceRecord`; findings use `ResearchFinding`. A `ResearchTrendPoint` table
or a dedicated plan table is added only when the time-series or review workflow
proves it needs one.

## 11. Rollout

**Phase A — the research brain (1–2 weeks)**
- Charter read (`SiteBrief` + policy + profile) and plan generation.
- Store the plan on the run; pass it to collectors and synthesis.
- One free lens end-to-end: buyer voice, with the Reddit-free source strategy.
- Report the plan, sources, findings and demand forms in the run report.
- Prove on a disposable tenant; then the fleet cycle.

**Phase B — market motion (2 weeks)**
- Demand radar with trend deltas from the paid bundle (`lib/research/trend-delta.ts`):
  no extra call, no table. Google Trends snapshots only when a tenant has no
  dated history after two bundles.
- Competitor motion (sitemaps, pricing pages, SERP entrants, launch detection).
- Plan review UI and owner questions.

**Phase C — offer and channel (2–3 weeks)**
- Offer-market fit, channel shift, local ecosystem, AEO depth.
- Research memory: prior findings and outcomes shape the next plan.
- Contradiction and risk queue.

**Phase D — consolidation**
- Retire `ResearchAction` as a producer and the second scheduler.
- One board, one run report, one research page.
- Outcome feedback changes lens priority and source quality.

## 12. Acceptance criteria

1. A scheduled run on any tenant produces a plan with 3–8 decision questions and
   a source plan before it collects anything.
2. Every finding names its lens, question, sources, implication and demand
   forms (or says none).
3. The monthly bundle plan includes research forms with counts; an unmeasured
   form is measured or reported as unclaimed, never silently omitted.
4. At least one opportunity on the board has both a research why-leg and a
   measured search leg, with a source link.
5. No Reddit API dependency; community evidence names its access method and
   never claims to have read a snippet.
6. One scheduler; no run stays `QUEUED` or `RUNNING` without a live job.
7. A model account refusal moves to the next account in the host chain and
   records the model that answered; if every account refuses, the run fails with
   every reason named and does not spend again on the same run.
8. `npm test`, `npm run lint` and `npx tsc --noEmit` pass; the plan is proved on
   a disposable tenant first.

## 13. First slice (implemented)

`lib/research/plan.ts` is the plan contract, prompt, parser and model call.
`lib/research/plan-context.ts` reads the tenant's charter and signals for both
the CLI and the runner, so a hand-printed plan uses the same data as a live run.
`scripts/research-plan.ts` prints a plan for one tenant without writing anything.
`tests/research-plan.test.ts` proves the parser and prompt;
`tests/research-query-plan.test.ts` proves query selection and stored-plan
reading.

`runResearchRun` now plans before it collects, stores `plan`/`planVersion` on the
run, advances `stage` (planned → collecting → synthesizing → completed), derives
the query set from the plan with exclusion reporting, dispatches each provider
only for the questions that named its source, and passes the plan questions to
synthesis. Every finding must name a plan question and an implication; the lens
is copied from the question by code. `tests/research-synthesizer.test.ts` proves
the mapping and counts findings that name no question.

Model calls go through the host chain: `lib/ai/provider-chain.ts` reads
`/SOCIAL/configs/llm.env` (commandcode → openrouter → opencode), and
`lib/ai/chat.ts` moves to the next account only on an account refusal, naming
every account when all refuse. A 402 that says its budget is held by in-flight
requests is retried, not treated as an empty account.
`tests/ai-chat-chain.test.ts` proves both. The migration
`20261211193000_research_plan` adds the run and finding columns.

The buyer-voice provider is implemented and replaces the Reddit-only community
provider: `lib/research/providers/buyer-voice.ts` classifies reviews, Q&A,
forums and Reddit, stores page text only for non-Reddit sources, and records the
access method. `tests/research-buyer-voice.test.ts` proves the classification,
the Reddit pointer rule, deduplication and failure reporting.

The plan now reads demand movement and the site's own customer words from what
the system already holds. `lib/research/trend-delta.ts` compares a dated monthly
series (last three months against the three before) or two dated measurements of
the same phrase; an undated positional list is never presented as a trend, and a
form with one observation is counted as no history rather than flat demand.
`lib/research/first-party-voice.ts` reads the latest completed crawl and takes at
most five bounded passages from quoted or review/testimonial sentences, with the
page URL; the prompt says when there are none and forbids inventing one. Neither
adds a provider, a table or a model call.

Plan validation now trims instead of dropping: a `whyNow` over 300 characters is
cut at a sentence boundary, and an over-budget plan keeps every decision question
while trimming the queries that do not fit, naming each one it left out.

The live proof ran on 2026-12-11 on a disposable tenant: a completed run over 17
sources stored `8 demand forms examined, 4 rising, 4 falling, 0 with no history`
on 2026 windows, with the four forms' implications carried into findings. It also
exposed that `trendMonthsOf` kept the provider's oldest 24 months; it now keeps
the newest. The plan is the contract they fill; no second scheduler and no second
board.
