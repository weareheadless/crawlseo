# CrawlSEO — current state

Written 2026-12-22 against `66680d9` (the deployed `review-actions` release) plus the
`cleanup/clean-slate` branch. This page describes what the code does **today**. For
what the product should do, read
[`crawlseo-product-operating-model.md`](crawlseo-product-operating-model.md); for the
board's scoring contracts, read
[`architecture/opportunity-board.md`](architecture/opportunity-board.md). When this
page and the code disagree, the code wins: fix this page.

## What the product does

CrawlSEO is the SEO and search-intelligence service behind HelloAda/site-agent
tenants. For every site it:

1. collects first-party evidence (Search Console, GA4, a crawl, Core Web Vitals);
2. buys a capped monthly bundle of market evidence from DataForSEO (rankings, SERPs,
   keyword volumes, competitors) and runs research providers (buyer voice, news, AI
   answer engines);
3. turns that evidence into scored **opportunities** (14 types, `O1`–`O14` in
   `prisma/schema.prisma`) on an opportunity board;
4. once a month, has one analyst model write a **monthly site review** with
   initiatives the owner accepts or parks;
5. hands accepted work to delivery: an agent task in the site's own repository, a
   Wix packet, or an editorial article, and later measures the outcome.

It is multi-tenant: a tenant is a `Workspace` → `Project` → `Site` row with its own
credentials and mappings. No code path may branch on a tenant (see `AGENTS.md`,
"Universality is non-negotiable").

## Processes and where they run

| Process | What | How it runs in production |
| --- | --- | --- |
| `crawlseo` (web) | Next.js 16 app under base path `/crawlseo`, port 3001, clustered by `scripts/cluster-server.cjs` | PM2, launcher `/SEO/scripts/start-production.sh`, release slot `/SEO/.releases/web/current` |
| `crawlseo-mcp` | Streamable-HTTP MCP server (`mcp/http-server.ts` → `mcp/project-tools.ts`), `127.0.0.1:3006` | PM2, launcher `/SEO/scripts/start-mcp-production.sh`, worker slot |
| worker | `scripts/job-worker.ts`: claims `Job` rows, runs the site cycle on a timer | **systemd**, not PM2: `crawlseo-worker.timer` (00:00, 03:35), `crawlseo-worker-wake.timer` (every 5 min, `CRAWLSEO_WORKER_DRAIN_ONLY=1`), `crawlseo-worker-drain.timer` (every 10 min). Working dir `/SEO`, release slot `/SEO/.releases/worker/current` |
| cron (user crontab) | `sync-all-sites.ts` 03:30, `measure-delivery-outcomes.ts` 06:00, `sync-aeo-evaluation.ts` Mon 05:30 | runs **from the `/SEO` checkout**, not a release slot |
| stdio MCP | `mcp/server.ts` (11 site tools) | local agents only |

`deploy/ecosystem.config.cjs` still declares a `crawlseo-worker` PM2 app. It is not
started; systemd owns the worker. See "Known gaps".

## Subsystems (`lib/`)

| Area | Directories | Notes |
| --- | --- | --- |
| Auth | `local-auth.ts`, `session-helper.ts`, `auth/` | Local sessions plus a Google OAuth handler at `app/api/auth/[...nextauth]/route.ts`. The path name is historical; next-auth is not used. Service principals (`auth/service-credentials.ts`) authenticate platform and connector calls. |
| First-party data | `google/`, `workers/gsc-sync.ts`, `analytics/`, `crawler/`, `integrations/google/` | GSC, GA4, PageSpeed, crawler |
| Market data | `dataforseo/` | Client, collection, bundle; paid calls reserve against a budget (`ResearchBudgetReservation`) |
| Research | `research/` | Research runs, providers (`research/providers/`), findings, the topic map / job map / taxonomy, the monthly bundle, weekly refresh |
| Funnel and board | `funnel/`, `opportunities/`, `seo-opportunities.ts` | Evidence registry, detectors, scoring, opportunity lifecycle, outcome measurement |
| Monthly review | `reports/` | Pack, analyst, store, interventions, schedule |
| Business knowledge | `projects/business-knowledge*.ts`, `site/context.ts`, `site/brief.ts` | See below |
| AEO | `aeo/` | Question sets and runs against AI answer engines |
| Delivery | `agent-tasks/`, `delivery/`, `bridge/`, `site-delivery/`, `editorial-service/`, `editorial/` | Agent tasks, Wix packets via the wix-site-bridge, editorial articles |
| Platform and connector | `platform/`, `connectors/`, `tenants/`, `projects/provision-project.ts` | site-agent/HelloAda integration, project provisioning |
| Jobs | `jobs/queue.ts`, `jobs/site-cycle.ts`, `jobs/research-pipeline-job.ts` | Queue and the one scheduler |
| Social | `social/`, `editorial-service/social.ts` | Dormant: no process or cron runs it |

## Jobs

`JobKind` and the worker's `executeJob` in `scripts/job-worker.ts`:

| Kind | Runs |
| --- | --- |
| `GSC_SYNC`, `GA4_SYNC`, `VITALS_SYNC` | First-party syncs |
| `CRAWL` | Site crawl, then evidence backfill |
| `SEO_RESEARCH`, `ARTICLE_KEYWORD_RESEARCH` | DataForSEO keyword/SERP research (project-level jobs) |
| `RESEARCH_RUN` | One research run; or, with payload `pipeline: "monthly"`, the staged research pipeline (`lib/research/pipeline.ts`). No code queues the pipeline form any more |
| `BUNDLE` | Monthly paid bundle (`research/monthly-bundle.ts`) |
| `MONTHLY_REVIEW` | Monthly site review (`reports/monthly-review-run.ts`) |
| `AGENT_TASK` | Agent task, or `wix_page` task |
| `WIX_DELIVERY` | Wix packet delivery |
| `EDITORIAL_ARTICLE` | Editorial article lane |

The **site cycle** (`lib/jobs/site-cycle.ts`) is the only scheduler. The worker runs it
every `MONTHLY_CYCLE_INTERVAL_MS` (default 6 h). Its stages:

- daily: knowledge, crawl
- weekly: search-console, weekly sweep, outcomes, research
- monthly: topic map (a reviewed step), bundle, monthly review (on or after the 2nd,
  covering the previous month)

## Data flow

```
GSC / GA4 / crawl / vitals ─┐
DataForSEO bundle ──────────┼─► EvidenceRecord (+ RawProviderResponse) ─► funnel detectors ─► Opportunity ─► board
research findings ──────────┘                                                   │
                                                                                 ▼
business knowledge + site brief ─────────────────────────────► monthly review pack ─► analyst ─► MonthlySiteReview
                                                                                                     │ MonthlyInitiative
                                                                                                     ▼
                                                                   accept ─► Task / AgentTask / Delivery ─► OutcomeObservation
```

## Monthly review and the opportunity board

- **Board.** `Opportunity` rows are produced by the detectors in `lib/funnel/` (and
  research drafting) and scored by `lib/funnel/scoring.ts`. Owners decide in the UI
  (`components/funnel/decision-bar.tsx`, `app/(dashboard)/sites/[siteId]/opportunities/`)
  or over MCP (`seo_decide_opportunity`). The architecture doc lists the four scoring
  paths and which one the product reads.
- **Monthly review.** `MONTHLY_REVIEW` builds a pack (`reports/monthly-site-review-pack.ts`),
  the site brief (`site/brief.ts`) and the open cards, then makes one analyst call
  (`reports/monthly-review-analyst.ts`, provider chain `ANALYST_LLM_*`). Code checks every
  cited number against the pack. A failed review is stored as failed and never
  published. Interventions become `MonthlyInitiative` rows, which accept into tasks
  (`funnel/monthly-initiative-accept.ts`). Rationale: [`opportunities-improvement-plan.md`](opportunities-improvement-plan.md).

## Business knowledge

### Storage

- `BusinessKnowledgeDocument`: one per project; compare-and-swap head with
  `revision` and `acceptedRevision`.
- `BusinessKnowledgeRevision`: immutable full snapshots, each with reason and changed
  fields.
- `BusinessKnowledgeAcceptance`: append-only acceptance history.
- `BusinessKnowledgeReceipt`: idempotency receipts.

Shape: `business-knowledge/1`. Each field is a fact
`{ value, provenance{kind,status,evidenceUri,…}, publicationUse, locale? }`. The
validating schema is `businessKnowledgeFieldsSchema` in
`lib/projects/business-knowledge.ts`, and it is strict. Read helpers live in
`lib/projects/business-knowledge-facts.ts`.

### Fields

| Field | Type | Who writes it | Who reads it |
| --- | --- | --- | --- |
| businessName | text | extract, proposal, API | AEO brand/questions, research seeds, topic map, monthly bundle, weekly refresh |
| services | list | extract, proposal, API | AEO, topic map/job map, research seeds (the editorial brief reads `SiteProfile.services` instead, see below) |
| location | text | extract, proposal, API | AEO, topic map |
| serviceArea | list | extract, proposal, API | AEO, topic map, research seeds, monthly bundle, site context |
| differentiators | list | extract, proposal, API | AEO, topic map/job map, tenant analysis |
| verifiedTrustEvidence | list | API only | AEO question set |
| audienceMotivations | list | extract, **proposal**, API | topic map (also as the `audience` fallback), job map, monthly bundle (`audience`), AEO |
| concerns | list | extract, **proposal**, API | topic map/job map, AEO, initiative brief ("the reader's own concerns") |
| conversionGoals | list | extract, proposal, API | nothing beyond the site brief |
| voice | text | extract, proposal, API | initiative brief (editorial rules) |
| prohibitedClaims | list | proposal, API | initiative brief (editorial rules) |
| market, audienceMarket | text | API, business page (`components/business/audience-editor.tsx`) | site context resolver (`site/context.ts`), research policy, pipeline configuration; a bundle is refused without a market (`BUNDLE_REFUSED_2`) |
| audienceMarkets, audienceLanguages | list | API, business page | site context, research plan, topic map |
| contentLanguage | (not in schema) | extract computes it and uses it, never stores it | tenant analysis, scripts |

Every field also reaches **every analysis prompt** through the site brief
(`lib/site/brief.ts`). The brief takes the accepted revision, or the working one when
none is accepted, and drops only facts marked `publicationUse: "prohibited"`. The
research synthesizer, the monthly analyst and the recommendation packet
(`recommendation/packet.ts`) all read it.

### Writers

1. **Extraction**: `ensureBusinessKnowledge` in `projects/business-knowledge-extract.ts`.
   The site cycle's daily knowledge stage calls it once per project from the site's own
   crawled pages. Provenance is `ai_observation`.
2. **Research proposal**: `proposeKnowledgeFromResearch` in `research/knowledge-proposal.ts`,
   called at the end of every research run (`research/runner.ts`). A model rewrites up to
   10 fields from the run's findings: `research_observation` / `advised` / `internal_only`.
   It never overwrites a confirmed fact, but it does write a new working revision.
3. **Project API**: `app/api/projects/knowledge/route.ts` and `…/correction/route.ts`.
   Service credential with `document:write`, used by site-agent/HelloAda.
4. **Business page**: `app/(dashboard)/sites/[siteId]/business/page.tsx` (market and audience).
Project registration (`projects/register-project.ts`) issues the `business-knowledge`
credential scope that writer 3 uses; it does not write fields.

There are no MCP tools that read or write business knowledge.

### Known misuse

The research proposal (writer 2) is a model reading research findings: buyer
questions, search phrases and evidence summaries. Its prompt names the allowed fields
but does not define them, so `audienceMotivations` collects search queries and
`concerns` collects analyst-style evidence notes. Those values then reach the topic
map, the AEO question set, the initiative brief's editorial rules and, through the site
brief, every analysis prompt, all as business facts. Because the brief falls back to
the working revision, unaccepted proposals reach prompts too.

Other overlaps a brandscript has to settle:

- `SiteProfile.audience`, `.topics` and `.services` are research targeting, not business
  facts (`docs/business-knowledge-writers.md`). The editorial brief
  (`editorial-service/brief.ts`) and the platform context route still read
  `SiteProfile.services`, not the document.
- The editorial voice comes from the `EDITORIAL_VOICE` env var or the tenant name
  prefix, not from the `voice` fact.
- The published contract `contracts/business-knowledge-v1.schema.json` lists 11 fields;
  the code accepts 15 (`market`, `audienceMarket`, `audienceMarkets` and
  `audienceLanguages` are missing from the contract).

## Platform and MCP integrations

- **site-agent / HelloAda platform**: `app/api/internal/platform/*` (projects, jobs,
  analytics, site context, research). Uses service tokens (`INTERNAL_SERVICE_TOKEN`,
  `SITE_INTEL_INTERNAL_TOKEN`).
- **Connector v1**: `app/api/connector/v1/*` (actions, budget, capabilities, context,
  events, findings, opportunities, policy, research profile, tasks). Contract:
  [`site-agent-connector-contract.md`](site-agent-connector-contract.md).
- **Project MCP** (`mcp/project-tools.ts`, served on 3006): project, search and analytics
  summaries, monthly evidence, article keyword/SERP research, research reports,
  DataForSEO reports, crawl, opportunities, outcome records, execution config,
  `seo_decide_opportunity`, `seo_report_work`.
  See [`external-execution-mcp.md`](external-execution-mcp.md).
- **Wix**: the wix-site-bridge (`lib/bridge/client.ts`) and delivery lanes in
  `lib/delivery/`. See [`wix-delivery-loop.md`](wix-delivery-loop.md) and
  [`wix-page-delivery-contract.md`](wix-page-delivery-contract.md).
- **Editorial service**: `EDITORIAL_URL` / `EDITORIAL_TOKEN`; the brief is the whole
  contract. See [`editorial-article-lane.md`](editorial-article-lane.md).
- **AI providers**: `lib/ai/provider-chain.ts` (`LLM_*`, `ANALYST_LLM_*`, `CONTENT_LLM_*`, DeepSeek).

## Release process, as practised

`deploy/README.md` has the commands. In practice:

1. Build from an isolated checkout of the release SHA (`npm ci`, `npx prisma generate`,
   `npm run build`); never in `/SEO`.
2. **Web**: `node scripts/stage-production-web.mjs --source … --build-dir .next
   --release-dir /SEO/.releases/web/<shortsha>-<utc> --env-file <the installed slot's .env>`,
   then the atomic swap `ln -s … current.next && mv -Tf current.next current`, then
   `pm2 reload deploy/ecosystem.config.cjs --only crawlseo`.
3. **Worker/MCP**: `node scripts/stage-production-worker.mjs <src> /SEO/.releases/worker/<sha> <sha>`,
   then the atomic swap of `/SEO/.releases/worker/current`, then reload `crawlseo-mcp`. Stage with `--env-file "$(readlink -f /SEO/.releases/worker/current)/.env"`.
   systemd picks up the worker on its next timer; the unit derives
   `CRAWLSEO_WORKER_EXPECTED_SHA` from the `current` symlink.
4. **Smoke**: `CRAWLSEO_WORKER_RELEASE_DIR=/SEO/.releases/worker/current
   /SEO/scripts/start-worker-production.sh --smoke` (the expected SHA is derived from the slot name; never set it)
   (a no-site `SEO_RESEARCH` job must end `FAILED / AGENT_SITE_REQUIRED`), then
   `curl https://crawlseo.helloada.app/crawlseo/api/health`.
5. Rollback: point `current` back at the previous slot and reload. A user cron
   (`reap-release-dirs.sh`) prunes old slots hourly.

No script in this repository applies migrations. The worker refuses a slot whose
generated Prisma client does not match that slot's `prisma/schema.prisma`.

## Known gaps

- **Cron runs from the mutable `/SEO` checkout.** `/SEO` is on
  `release/analytics-totals-20261209` with uncommitted changes. The 04:30
  `sync-seo-actions.ts` entry fails daily because the script was deleted in 4c721b6. The
  launchers PM2 and systemd execute (`/SEO/scripts/start-*.sh`, `cluster-server.cjs`)
  also come from that checkout, not from a slot.
- `deploy/ecosystem.config.cjs` still declares a `crawlseo-worker` PM2 app that
  systemd replaced (left in place; removing it is a decision). The systemd units live
  outside this repository.
- The weekly AEO evaluation fails about half its questions (see
  `~/.local/share/crawlseo-aeo-evaluation.log`). The delivery-outcomes cron logs only `[]`.
- Research jobs pile up as `JOB_FAILED` in worker recovery. A bundle is refused for a
  site without an audience market (`BUNDLE_REFUSED_2`).
- Two topic-map implementations: `research/topic-map-run.ts` (site cycle, CLI) and
  `research/topic-map-stage.ts` (only via `research/pipeline.ts`, whose job form nothing
  queues).
- Business knowledge misuse (above).
- `lib/social` is dormant.
- The Prisma models `ConnectorBindingTransfer`, `LegacyBudgetImportReceipt` and
  `LegacyBudgetSourceFreezeReceipt` have no reader or writer in code.
- Wix delivery (`lib/delivery/wix-early-packet.ts`) still creates a site-wide
  `BODY_END` mount next to the HEAD packet, as `AGENTS.md` describes. The bridge's
  current page-delivery rule is HEAD-only (a mount re-renders after first paint and
  costs CLS). Changing the lane is a product decision.
