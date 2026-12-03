# PLAN: the monthly tranche — measure the market that matters, and only work the best clusters

## Outcome

Two things, because they are one question asked from two sides.

**1. A site with no stated country stops being blocked, when measurement can supply one.**
A meme site — international, no address, no country named anywhere — is a legitimate business. Today it cannot buy any evidence, because `resolveBundleLocale` throws without a country. That is not a business rule, it is a limitation of where we looked: Search Console already records a country on every `Keyword` row, we already read it, and `readQueryPagePerformance` throws it away with `COUNT(DISTINCT "device" || '|' || "country")` — the country is queried, counted, and discarded.

**2. The monthly run works the best clusters, not every cluster.**
24 clusters × 4 per batch is six model calls of drafting for susimacdonald, every month, most of which will park at the 100-row open cap anyway. Work that cannot be actioned is not analysis. The tranche is what a person can actually work in a month; everything else is deferred, counted, and reachable next month.

These belong in one plan because the first changes which market the tranche is measured in, and the second decides how much of that measurement is worth buying.

## What is true today, measured 2026-11-25

| tenant | country source | clusters | clusters w/ queries | open | evidence |
|---|---|---|---|---|---|
| susimacdonald | profile (US) | 24 | 24 | 22 | gsc county split: usa 57%, mex 27%, can 12% |
| atelier-harmonie | profile (FR) | 13 | 13 | 20 | — |
| casamigo | knowledge | 14 | 14 | 15 | gsc: usa 75%, mex 18% |
| oceanicvibes | knowledge | 13 | 13 | 13 | — |
| astridrincon | knowledge | 12 | 12 | 11 | — |
| inmersion | **knowledge, fixed today** | 10 | 10 | 11 | — |
| alaguillotine | **none** | 24 | 18 | **0** | gsc: usa 49%, fra 16%, deu 12% — 98 impressions total |
| superincompetence | **none** | 1 | 1 | **0** | 0 impressions, no country anywhere |

The correlation that started this: country present → 11–22 open; country missing → 0.

But alaguillotine is not the same failure as superincompetence, and treating them alike is what makes this hard:

- **alaguillotine has demand data.** It has 155 `keyword_rank` rows and 701 `gsc_page` rows. It has no opportunities because everything detected was **parked**: 12 at `score_below_threshold`, 9+5 `superseded`. Its 496 pages produce technical findings (duplicate title on 412 pages, missing structured data on 496) that all score below the park threshold. The site is not unmeasured; it is unmeasured *in a market*, and its findings are unscored against demand that was never bought.
- **superincompetence has nothing.** 2 pages, no country, no impressions, 3 keyword metrics. Nothing can be computed because nothing has been observed.

So: you cannot make alaguillotine work by inventing a country, and you cannot make superincompetence work by measuring harder. They need different answers.

## The decision that matters for a meme site

An international site has no single market. Pretending otherwise is the failure mode: pick one country and you measure a fraction of the audience and report it as the whole. Three candidate answers, and the plan takes the second:

**A. Require a country anyway.** Buy everything in one market. Cheap to build, wrong for the business: alaguillotine's US 49% / FR 16% / DE 12% split would be measured as a US site.

**B. Measure the market from the audience where it exists, and report the split.** ← this plan

Search Console already tells us where the visitors are. If a site has no stated market but has measured international impressions, the market is *the set of countries with meaningful share*, and the pipeline measures the top ones and says so. `audienceMarkets` and `audienceCountries` already exist in `SiteContext`; nothing needs a new field, and nothing needs a new integration.

**C. Treat "international" as a first-class market with a global bundle.** DataForSEO has no global location code — `DATAFORSEO_LOCATION_CODES` maps countries, and `location_code` is required on every keyword and SERP call. So a genuinely global bundle is not purchasable today. This is the honest reason C is deferred, not a preference.

### What B costs, and its limit

Buying per country multiplies the bundle cost. `DEFAULT_BUNDLE_CAPS.capMicros` is 300,000 ($0.30) for one locale. Two markets is $0.60, four is $1.20 — against a $1 default monthly allowance.

So B is bounded by a rule, not by a bigger budget: **measure the countries that carry at least `MARKET_SHARE_FLOOR` of measured impressions, capped at `MAX_MEASURED_MARKETS`.** For alaguillotine that is US at 49% only — the next is 16%, below a 25% floor, and with 98 impressions total the split is not a stable market signal anyway. For susimacdonald it would be US 57% and MX 27%, which is genuinely two markets, and it already has a stated audience market so B does not even apply.

The floor and cap are stated constants, and the countries dropped are named in the run result (`truncations`), per the no-silent-truncation rule.

### And the half that must not be automated

superincompetence has 0 impressions. There is no measured audience, so B cannot supply a market, and guessing one from the TLD (`.com`) or the language (`en`) is exactly the deterministic fallback the project bans. `LANGUAGE_COUNTRY` in `lib/site/context.ts` deliberately omits `en` for this reason: English names no market.

So for a site with no country and no measured audience the answer is a **tenant step**: state the market, or state that the site is international and not measurable. That is already the `site-context: blocked` step added today, now with the measured-country path in front of it. Nothing here invents a country.

## The second outcome: the monthly tranche

Today `draftClusterProposals` loops all clusters in batches of 4 with no overall bound. susimacdonald: 24 clusters = 6 calls. Then `applyOpenCap` parks everything past 100 open opportunities, score-sorted. So we pay to draft work that immediately parks, and the board's shape is decided by a score threshold rather than by what a person can do.

A month of work is not 100 opportunities. It is a handful. The tranche should be chosen once, at the top, and be visible:

- **Select before drafting.** Rank clusters by the opportunity ordering that already exists (`orderByOpportunity`: unranked-with-a-competitor first, then nearest gap, then demand), take the top `MONTHLY_TRANCHE.clusters`, draft only those.
- **Report the rest.** `clustersNotDrafted`, with the reason, in the run result. Deferred is not dropped: next month they are re-ranked against fresh data, and a cluster that was 25th may be 2nd.
- **Buy evidence for the tranche, not the catalogue.** The bundle already has `serpQueries: 10`. Align it to the tranche so we sample SERPs for the clusters we will actually draft.
- **Leave the cap alone.** `openCap: 100` is a safety valve for detectors, not the product decision. Do not tune it to make the board look full.

This is also the answer to "everything changes every month": re-ranking is cheap, re-writing every cluster is not. The tranche makes the monthly delta the unit of work.

## SEO acceptance bar

Not "the tests pass". Both must hold for each item:

1. **It makes sense to an SEO.** For alaguillotine, an expert would say: this is a news/forum site with a small, scattered international audience; the work is not "rank for X in the US", it is "these 412 pages share a title, and this entity coverage is thin". If the plan produces "rank for <query> in US" off 98 impressions, it is wrong and must be rejected at review.
2. **It can help a site go from 0 to improving when SERP data arrives.** For superincompetence, no output is honest until someone states a market. The plan must say that, not produce a plausible-looking empty board.

## Steps

- [ ] **T1. A measured market fallback, bounded and reported.** New `lib/research/measured-market.ts`: read the country split from `Keyword` (already stored, zero spend), keep countries at or above `MARKET_SHARE_FLOOR = 0.25`, cap at `MAX_MEASURED_MARKETS = 2`, return `{ countries, shares, considered, dropped }`. Pure function over rows + a reader; tests cover the floor, the cap, ties, one country, zero rows, and that nothing is dropped silently.
- [ ] **T2. Wire it into the locale decision, after every stated source and before the throw.** In `resolveBundleLocale`: stated audience market → stated business market → TLD → **measured audience market** → throw. The source is named (`marketSource: "measured"`) so a reader can tell a stated market from an inferred one. A site with no measured share still throws with the current message.
- [ ] **T3. `audienceCountries` carries the measured set.** `SiteContext` already has the field; populate it from the measurement so the topic map can scope a cluster to a country rather than inventing `international` as a catch-all. Check whether `marketScope` already consumes it before adding anything.
- [ ] **T4. The monthly tranche.** `MONTHLY_TRANCHE.clusters` in `lib/research/opportunity-drafting.ts`, selection by `orderByOpportunity`, `clustersNotDrafted` reported in the run. Tests: tranche is respected, the best-ranked clusters are the ones drafted, the dropped count and reason are present.
- [ ] **T5. Align the bundle's SERP cap to the tranche.** `serpQueries` follows the number of clusters being drafted (still bounded by `BUNDLE_CAPS`), so paid evidence goes to the clusters that will be drafted rather than the first ten alphabetically.
- [ ] **T6. Re-run and read it as an SEO.** alaguillotine, superincompetence, and one healthy tenant as a control. Judge: does alaguillotine now get opportunities that an expert would act on, and does superincompetence state honestly that it cannot be measured? If alaguillotine's answer is "rank for these queries in the US" off 98 impressions, T1's floor is wrong and gets fixed before anything ships.

## What this plan deliberately does not do

- **No global bundle.** DataForSEO has no global `location_code`. A per-country bundle is the only purchasable form today. Documented as a limitation, not worked around.
- **No country guessing.** No `.com` → US, no `en` → US, no city table. `LANGUAGE_COUNTRY` stays as it is, `en` stays absent.
- **No tuning of `openCap`.** The cap is about detector safety; the tranche is about the month's work.
- **No new per-tenant configuration.** A tenant states its market in business knowledge or the site profile, which are things it already owns. The measured path reads what Search Console already stored.
- **No re-scoring of everything every month.** Re-ranking is a sort over stored rows; only the tranche is drafted.

## Open question for the user, not for the code

For alaguillotine: is a news/forum site's product *organic visibility on its entity coverage*, or *traffic to the news page that week*? Those lead to different work — evergreen entity pages versus timely coverage. The detectors today produce technical findings and no content opportunities, which suggests the site's product has never been stated. That is a business fact, and it belongs in its taxonomy, not in `lib/`.
