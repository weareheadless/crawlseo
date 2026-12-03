# DataForSEO capability decisions

What this system buys, what it does not, and what would have to change before a
no-buy flips. One page, so a capability review starts from our own decisions
instead of the vendor's product list.

Reference date 2026-12-03. Estimates come from `BUNDLE_COST_ESTIMATES` in
`lib/research/monthly-bundle.ts`; prices are provider list prices, not invoices.

## The rule for a buy

A product is bought only when all three hold:

1. something produces it inside a cadence we already run;
2. something consumes it and the consumption reaches a decision a person makes
   (a proposal, a lane, a priority), not a dashboard reading;
3. if it is wrong or missing, a reviewer can tell from the product.

Failing 2 is why a link gap would not be bought even if it were cheap: a
proposal nobody can execute is not an opportunity, it is a queue of regrets.

## Decisions

| Product | Decision | Consumer that justifies it | Estimate | Revisit when |
| --- | --- | --- | --- | --- |
| `keyword_overview` (volume, CPC, competition, KD, `monthly_searches`) | buy | `provider:*` evidence → topic map → opportunity scoring | 1,500 micros/query, 12,000 minimum per batch of 20 | never for volume; the trend half is currently discarded (#199) |
| keyword discovery (`related_keywords`, `keyword_suggestions`) | buy | `keyword_discovery` section → hypotheses → new topics | 24,000 micros/seed | when a discovery pass stops producing accepted topics |
| SERP snapshots (`serp/google/organic/live/advanced`) | buy | `serp_snapshot` evidence → `O3_content_gap` detector; currently stops there (#198) | 2,000 micros/query | when the brief consumes the ranked list, the value per call goes up, not down |
| AI Overview (`ai_visibility_observation`, `google_ai_overview`) | buy | `O4_aeo_citation_gap`, `O5_aeo_presence_gap` | 2,500 micros/question | when a question set stops yielding a gap either way |
| Perplexity (`perplexity_api`) | buy | `lib/aeo/surface.ts` evaluation, citation projections | per-request API price | when AI-answer citations show attributable referral traffic |
| keyword difficulty | keep (inside `keyword_overview`) | opportunity gate (#201) | zero marginal | when the gate stops changing what reaches Ready |
| trend / seasonality | keep (inside `keyword_overview`) | proposal payload and timing (#199) | zero marginal | not a purchase question: we already pay and discard it |
| competitor per-page keyword gaps (`ranked_keywords`, `serp_competitors` scope) | buy, bounded | refresh-versus-new proposals (#200) | bounded by the research budget guard; first real run states its spend | if a cycle's gaps never change a proposal |
| OnPage crawl (120+ metrics) | not buying | none. The first-party crawler feeds `onpage_crawl`, `O6`, `O7`, `O8` | n/a | only if the first-party crawler stops producing a check we rely on |
| Backlinks (`backlinks/summary`, `O9_backlink_gap`) | not buying, not a candidate | none, and none is possible: link acquisition is not an action this system can take | n/a | not applicable |
| `llm_mentions` | monthly snapshot only | market mention check | 101,000 micros/call vs 600 for `llm_responses` | see `lib/dataforseo/ai-mentions-cadence.ts` |
| Extra AI chat surfaces (ChatGPT, Gemini, Claude, AI Mode) | not buying | none yet | 100,000+ micros/question | when a cited page has referral traffic we can attribute |

## Parked code this table refers to

These stay as they are. Neither is a purchase candidate, and neither is removed
by this document.

- `lib/dataforseo/onpage-adapter.ts` has no importer. It derives the same
  evidence the first-party crawler already produces, so wiring it would spend
  money to duplicate a fact we own.
- `O9_backlink_gap` cannot fire: no producer creates `backlink_profile` inside
  the declared cadence. That is the correct outcome while the funnel has no
  link-earning action, because the only proposal it could raise is one nobody
  could execute.

## What a no-buy does not mean

A no-buy here is a statement about this system's action surface, not about the
value of the data. Backlinks matter to rankings; this system cannot change them,
so paying for them would produce insight we could not convert.

Equally, an unproven outcome is not a removal criterion. One delivered post
that does not move is noise; retiring a data product on that basis would be
reading the wrong signal.

## Adjacent gaps this table does not cover

Recorded here so the list of what is missing lives somewhere other than a chat:
`#198` SERP evidence into the brief, `#199` trend into the proposal, `#200`
per-page competitor gaps, `#201` difficulty as a gate, `#202` per-opportunity
outcome verdict, `#204` internal links as an actionable proposal.
