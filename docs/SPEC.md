# Marketing intelligence

WeAreHeadless (WAH) helps owners grow their business through their website.
The engine behind SEO Opportunities investigates what is changing for their
customers and business, develops opportunities, and learns from what happens
after the owner acts. A site and a date are enough to start.

The goal is continuous customer acquisition: discover demand beyond current
visibility, decide where the business can win and measure qualified customers
and commercial returns. Keep useful repairs separate in the evidence of success.

This is the product plan. [STATE.md](STATE.md) describes the implementation.
[GitHub #297](https://github.com/weareheadless/crawlseo/issues/297) tracks
the work and its verification.

## Responsibility

**WAH** owns the business knowledge, the owner's accepted SB7 stories, the
owner experience, decisions and execution coordination. The owner supplies
facts, accepts or revises the story and decides what work to do. Use the same
knowledge and story across applications, with revision and trust recorded.
Distinguish an owner's statement from a customer's words, a model's inference
and a measured observation. Only verified proof belongs in published claims.

**The marketing engine** owns the crawl, analytics, market research, SEO
modelling, intelligence, recommendations and measurement. It serves WAH
through the existing application connection. Existing storage and delivery
adapters stay in service as responsibilities move. Change shared contracts
compatibly, producer first.

**One app, many tenants.** The same jobs, tools and contracts serve every
business, market and language. Identity, isolation and external mappings are
data. Enforce workspace, project and site boundaries on reads, writes, tool
access, deduplication, caches, costs and replay. A shared project alone cannot
establish which site owns an observation, opportunity or decision. Leave
ambiguous history unassigned and visible as a coverage gap.

## Give context, give a job, trust the investigator

Give each specialist the relevant business context, prior work, evidence and
access to original sources. They decide what matters, how to investigate,
which tools to use and when they have enough. They can seek another opinion,
disagree and leave a question open. No operator picks cases, supplies a
research question, steers a run, edits results or transfers advice by hand.
Neither code nor another model writes a prescribed investigation, marketing
checklist, expected answer or compulsory set of verdicts.

AI judges meaning, commercial value and priority. This includes customer
needs, markets, language, search forms, page ownership, fit with the story
and the significance of changes. SB7 describes the customer, their problem,
what the business can do for them and why it matters. Investigators can find
evidence outside the story or challenge it. Preserve missing and conflicting
context without forcing a segment, page or recommendation.

Code supplies facts, tools and limits: identity, access, arithmetic,
provenance, schema and reference checks, transport, budgets and receipts.
Validate a returned claim's references against the sources actually available
to that run. A valid reference alone cannot establish that it supports the
claim. Reject invalid output with the concrete defect; allow one contract
correction. Preserve remaining failures. Never fill semantic gaps with rules
about words, domains, page paths or business types.

## Evidence and continuity

Keep dated, retrievable observations with source identity, site, market,
language, units, period, retrieval time and coverage where applicable.
Retain the original page, provider response or analytics rows behind a
summary. Expose read-only tools to inspect the inventory, open a source
outside the initial context and compute over the underlying data. A historical
run sees only information available by its cutoff, including decisions,
superseded evidence, deliveries and outcomes.

Persist findings, supporting and conflicting evidence, uncertainty, unanswered
questions, investigations, decisions and outcomes across cycles. Keep leads
distinct from verified facts. Preserve history when evidence changes or a
proposal is revised, retired or superseded. Each run records models,
requests, costs where available, failures, sources inspected and coverage.
Unreported cost remains unknown.

The crawler follows permitted internal links, sitemaps, language alternates
and known traffic URLs across the site. Respect robots, nofollow and crawl
limits. Retain detailed recent history and older snapshots for comparison.
Keep an inventory across runs. On large sites, investigation can progress
incrementally through changed and unseen pages without losing the remainder.
Batch transport, expose the full inventory and report exactly what a bound
excluded or deferred. An unseen page, a missing measurement and a measured
zero are distinct.

## Operating rhythm

| When | Responsibility |
| --- | --- |
| Daily | Synchronise business context, crawl the whole site, maintain history and advance incremental investigation. |
| Weekly | Refresh Search Console and GA4, investigate markets, competitors and emerging trends, and follow delivered work. |
| Monthly | Run the independent longitudinal analytics audit, compare website changes, refresh paid demand evidence, SEO models and website assessment, and review long-term direction. |
| Continuously | Develop and revisit opportunities as evidence, owner decisions and outcomes accumulate. |

Respect the owner's existing research policy, permissions and spending limits.
The monthly review covers the previous closed month from the second local
day. It can proceed independently of the new month's purchases. Show the
cutoff and any missing periods, integrations or sources.

### One SEO cycle

The scheduler and worker share a single execution contract. A scheduled
market run belongs to a specific site, trigger and policy window. A weekly
sweep, topic map or unrelated run cannot satisfy it. Manual and disabled
policies retain their own semantics.

Research supplies candidate demand, including offers and needs for which
the site has no visibility. Existing evidence and the usable job map inform
eligibility **before** paid collection. Keep unclaimed and unmeasured forms
visible. Record which inputs were measured, reused, deferred or refused and
why. Feed dated, comparable observations back into later research.

Use one capped monthly DataForSEO bundle per site. Reuse paid evidence,
reservations and receipts. A planning preview cannot spend. Weekly work and
automatic retries cannot start an independent purchase. Resume incomplete
paid work only with explicit authority and within the remaining budget.
Distinguish refusal, in-progress work, partial coverage and failure from
completion. Retry transient faults within bounds.

Project the map again **after** measurement when the stored map lacks the
new evidence. Record the bundle and revision consumed. Repair derived work
without repurchasing data. Keep existing detectors and opportunity history;
route new findings into the same lifecycle. A measured AI answer is evidence
of visibility; a generated question is a candidate for measurement.

## Investigation and strategy

Independent specialists share evidence and history. Their responsibilities
give them room to follow different lines of enquiry:

- **Market:** customers, external developments and shifts in demand.
- **Competition:** understand the alternatives customers consider, why they might choose differently and what is changing for this business. Investigate weekly, including markets where the site has little or no visibility.
- **Search:** visibility, unmet demand, search behaviour and the site's SEO performance.
- **Website and customer experience:** how the website serves customers and the business, including weaknesses and changes across the site.
- **Longitudinal analytics:** a dedicated monthly investigation of how the business has evolved over the available GSC and GA4 history, with dated website changes and comparable periods. Preserve seasonality, sparse history, tracking changes and uncertainty in the evidence available to the analyst.

Owner-named rivals and domains appearing in search are leads. A publisher
can outrank the business without competing for a sale; a substitute can win
the customer without appearing in the same searches. Give the competition
specialist original public pages, customer accounts and dated search evidence.
From a search, compare organic pages, local packs, Google Maps listings and
AI answers. From a domain or page, discover which articles and other pages
rank, for what queries, including demand outside our keyword set.

Keep positions, listing identities, reviews, answer text, mentions and cited
URLs distinguishable. Record the exact page when known, date, market, language,
device, geographic point where applicable, source and depth. Keep provider
traffic estimates separate from measured visits. Preserve gaps and snapshots
so later runs can tell changes in coverage from changes in offers or visibility.
Findings inform research, monthly measurement, opportunities and strategy.
New paid measurements share the monthly cap.

Opportunity development is a separate job. It draws on accumulated
intelligence, the offer, customer context and prior decisions to develop
work worth considering. Keep the underlying facts, inference and uncertainty
distinguishable. A useful proposal explains the business case, the change
and how the owner could tell whether it helped. Avoid duplicating open,
accepted or delivered work.

Use OpenAI Luna for specialist investigations and one Astra synthesis pass
for strategic opportunity development and prioritisation. Keep each site's
evidence and decisions separate. Sol is optional for independent evaluation
during tests. Keep tests on OpenAI until the owner authorises a change.
Revisit model choices against owner decisions and outcomes. Give any
independent reviewer access to the underlying evidence and specialist work.
It judges priorities and trade-offs, revisits longer-term direction and
learns from results. Preserve meaningful disagreement. The most useful
decision may be to wait or to do nothing. An empty recommendation set is
valid; unavailable inference or invalid output is a failed run.

### Proving acquisition and growth

Start with accumulated research. Give investigators direct access to findings,
their source records, proposed search terms, dated keyword measurements and
monthly demand history beyond the monthly report selections. Preserve links
to subsequent search and answer observations where available. A suggested
query is a hypothesis; a new article is not a measured change in demand.
Surface missing measurements before spending again.

Keep corrections, conversion improvements and acquisition distinct in
evaluation. A useful repair does not demonstrate access to new customers.
The acquisition question is where customers already seek an outcome, who
reaches them today and why this business could earn their consideration.
The model decides relevance, novelty and strategy. The following tests apply
to claims after discovery; they are not a checklist for investigators.

1. **Establish the baseline.** Freeze the full site, offers, trusted story,
   prior decisions, work, keyword inventory and monthly GSC/GA4 history at a
   cutoff. Reconcile earlier proposals by site and project. Distinguish demand
   new to the business's research, known but underserved demand and a measured
   increase in demand. Missing GSC rows cannot establish any of these alone.
2. **Discover outside the site.** Make reverse domain and exact-page rankings,
   competing articles, products, local listings, buyer questions and market
   evidence available to Luna. Trace newly discovered queries to their origin.
   For each market, expose dated volumes, trends, paid competition and CPC
   where available. Assess organic competition from the actual result pages,
   intent, rank history and the business's ability to compete. Ad competition
   is not organic difficulty. Preserve missing estimates and overlapping terms.
3. **Compare visibility.** Revisit a stable set of queries and questions while
   retaining a separate record of exploratory additions. Match market, language,
   location, device and dates where supported. Preserve exact query matches
   separately from analyst-linked needs. Compare organic URLs and ranks,
   answer features (snippets and People Also Ask), Google AI Overviews,
   generative answers and their cited pages, local packs and Maps separately.
   Record the prompt, engine, repeated observations, mentions, recommendations
   and citations. Report eligible, observed, missing and failed measurements.
   An uncaptured answer or rank outside the observed depth is unknown. Do not
   infer referrals, sales or ranking causes from citations.
4. **Test strategic synthesis.** Give one Astra pass the original evidence,
   Luna findings and business history. Compare unedited decisions with the
   existing site-led baseline. Assess whether outside evidence changed the
   audience, offer, channel, page or priority. Trace a growth claim from
   observed demand through competing alternatives, current coverage and a
   credible advantage to a route to enquiry or purchase. Check feasibility,
   displacement of existing work and the owner's proof. Unsupported ideas
   remain hypotheses. A hold is valid; it leaves acquisition unproven.
5. **Test recurrence and outcomes.** Replay a later cutoff with previous
   decisions, then compare against a control with unchanged evidence. Check
   which decisions depend on newly observed facts and whether the monthly
   strategy should continue, change or stop. Before approved delivery define
   a baseline, comparison group or period, seasonality limits and decision
   criteria. Measure visibility and qualified visits separately from qualified
   leads, bookings, sales and contribution. Record unavailable attribution.

Run first on the private evaluation set and repeat across the eligible fleet
using the same rules. Reuse stored observations first. Report coverage gaps
and the cost of filling them before requesting new paid evidence. Maintain
the existing purchase and approval rules.

## Owner decisions and outcomes

WAH presents the latest validated priorities with their date, supporting
evidence and uncertainty. Keep open plan inventory and accepted work
accessible independently. A hold cannot be filled by a score or by restoring
old priorities. Surface stale, incomplete and failed reviews honestly.
Keep compatibility fields such as `thisMonth` empty when superseded.

Owner acceptance records the decision and permits preparation of the agreed
work. Preserve its scope, target, dated baseline, success measure and history.
Briefs carry relevant story context and trusted proof. **Nothing publishes
automatically.** Delivery requires human confirmation and live verification.
For Wix follow [the delivery contract](wix-delivery.md): HEAD packets only,
`seo-tags`, `publish-site --apply` after all writes, then verify the live page.

Record actual delivery separately from acceptance. Measure comparable
post-delivery windows when mature (at least 28 days for the existing Search
Console follow-up). Keep unavailable or inconclusive outcomes visible.
An observed change alone cannot establish attribution. Return the evidence
to future investigations and strategy.

## Build and verification

| Phase | Scope | Proof |
| --- | --- | --- |
| 1 | Unify scheduled SEO, research, trends, acquisition, mapping and opportunity production. Limit cleanup to conflicting or duplicate paths in this flow. | An unattended cycle respects policy, site ownership, evidence freshness, spend and retry limits. |
| 2 | Shared evidence, persistent intelligence and incremental coverage. | Retrieve original sources beyond initial context and replay at a cutoff across large and shared projects. |
| 3 | Independent market, competition, search, website and monthly longitudinal investigations. | Unattended runs preserve the investigators' own findings, coverage and limitations, including sparse histories and an empty competitor list. |
| 4 | Continuous opportunity development. | Trace proposed work to evidence and past decisions, including businesses with little search visibility. |
| 5 | Strategic challenge, priorities, long-term planning and learning. | Compare unedited decisions and subsequent outcomes against the prior single-analyst baseline. |
| 6 | WAH decisions, execution coordination and measurement. | Verify the shared contract from review through owner decision, confirmed delivery and follow-up. |

Preserve working integrations, storage, queue, delivery and measurement.
Retire an overlapping path when its replacement is verified. Leave unrelated
legacy work alone.

Evaluate the complete eligible fleet unattended on comparable evidence and
cutoffs. Retain original inputs, outputs, tool access, costs, omissions,
failures and no-action results. Assess factual support against original
sources, usefulness, commercial relevance and strategic coherence without
predetermined answers, scores or recommendation quotas. Keep evaluation
separate from the generation run.

Completion requires actual opportunities that stand up to independent
marketing and SEO review on real businesses. Passing checks or producing
well-formed reports alone cannot establish that. Keep valid no-action
decisions for individual sites.

Record tested commits, local checks, CI, replay and live verification
separately. A replay cannot prove a scheduler, paid integration or release.
Use a disposable tenant for release or delivery changes. Roll out shared
behaviour through the fleet mechanism.
