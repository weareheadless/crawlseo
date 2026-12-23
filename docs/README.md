# CrawlSEO documentation

Keep this set small. If a document is not listed here, it is historical and lives
in [`archive/`](archive/README.md). Do not use archived documents as current
requirements.

## Read first

- **[Current state](STATE.md)** — what the code does today: processes, jobs, data
  flow, business knowledge, integrations, the release process as practised and
  known gaps. Start here.
- **[CrawlSEO product operating model](crawlseo-product-operating-model.md)** —
  authoritative product requirements, cadence, proposal model and definition of
  done.
- **[CrawlSEO simplified execution plan](crawlseo-simplified-execution-plan.md)** —
  how to build it: data layers, AI calls, phases and pilot acceptance.
- **[Intent and job map workstream](seo-intent-job-map-plan.md)** — the active fix
  to demand qualification: one job-map pass, the taxonomy projected from it,
  per-query demand verdicts in tranches, and the guardrails that keep it from
  drifting back into word matching.
- **[Opportunity board architecture](architecture/opportunity-board.md)** —
  authoritative for the board: the contracts, the four scoring paths and which one
  the product actually reads, the legacy inventory, and the decisions that order
  the board. Read it before touching scoring, clustering or a board query.
- **[Research and business context to opportunities](research-to-opportunities-plan.md)**
  — the active implementation plan for making knowledge present at run time,
  feeding it to every model call, turning research findings into paid keyword
  candidates, and automating the daily/weekly/monthly cycle.
- **[Unified research pipeline](unified-research-pipeline.md)** — the research
  side: a tenant charter, a decision plan, research lenses, one evidence ledger
  and the Reddit-free source strategy. Read this before adding a research
  provider, a finding type or a second research scheduler.
- **[Research pipeline plan](research-pipeline-plan.md)** — the active delivery
  plan: trend deltas from the bundle, first-party voice, the three-charter
  smoke, output handoff and the operations cleanup. Start here when picking up
  the research work.

## Active operating docs

- [Wix delivery loop](wix-delivery-loop.md) — the lanes, page states and human
  steps.
- [Crawl health brief](crawl-health-brief.md) — the crawl-health tab, its fix
  queue, the JSON brief and the MCP tool.
- [Wix page delivery contract](wix-page-delivery-contract.md) — the early
  packet + mount mechanics, locales and reachability. Read this before touching
  Wix delivery code or docs.
- [DataForSEO capability decisions](dataforseo-capability-decisions.md) — what
  we buy, why, and what would have to change before a no-buy flips.
- [Agent coordination](agent-coordination.md)
- [Agent workflow](architecture/centralized-intelligence/agent-workflow.md)
- [Business knowledge writers](business-knowledge-writers.md) — storage and
  acceptance rules; the field-by-field reader/writer map is in [STATE.md](STATE.md).
- [Opportunity capability ownership](architecture/opportunity-capability-ownership.md)
  — which producer owns each of the 14 opportunity types, who may change a row's
  state, and how a capability that cannot run reports itself. Read this before
  adding a producer, a detector or a retirement path.
- [Opportunities improvement plan](opportunities-improvement-plan.md) — proposed
  2026-12-20; the rationale for the monthly analyst review that is now built.
- [Monthly reconciliation plan](monthly-reconciliation-plan.md)
- [Platform tenant provisioning](platform-tenant-provisioning.md)
- [Editorial article lane](editorial-article-lane.md)

## Active contracts

- [Pipeline stage contract](pipeline-stage-contract.md)
- [Pipeline lineage contract](pipeline-lineage-contract.md)
- [Pipeline configuration contract](pipeline-configuration-contract.md)
- [AEO question set contract](aeo-question-set-contract.md)
- [AEO observation contract](aeo-observation-contract.md)
- [AEO Google AI Overviews contract](aeo-google-contract.md)
- [AEO Perplexity contract](aeo-perplexity-contract.md)
- [AEO run contract](aeo-run-contract.md)
- [External execution over MCP](external-execution-mcp.md) — how an outside agent
  finds work, does it in a site's own repository, and reports back without pretending a
  person confirmed it.
- [Site-agent connector contract](site-agent-connector-contract.md)

## Superseded by the opportunity board architecture

These describe stages the pipeline has replaced. They are kept for provenance and
**must not be read as requirements**; the architecture document above is
authoritative.

- [SEO funnel spine plan](seo-funnel-spine-plan.md) — superseded; its lens model
  was replaced by the monthly bundle.
- [Demand map cluster discovery](demand-map-cluster-discovery.md) — superseded; the
  second clustering path was retired in #226.
- [DS-02 run unification](ds-02-run-unification.md) — historical.
- [Wave 6 cleanup ledger](wave6-cleanup-ledger.md) — historical.

## Historical

- [Archive index](archive/README.md)
