# Monthly review — www.susimacdonald.com — as of 2026-12-17

- Model: `gpt-5.6-sol`
- Turns: 3; tool calls: 7 (0 paid); DataForSEO cost: $0.0000
- Model cost: $2.8779 (822487 prompt / 42153 completion tokens)
- Pack period: 2025-09-01 … 2026-12-17; months with GSC data: 16; first GSC day: 2025-09-01
- Open cards carried into the run: 77

## Diagnosis

**What happened.** December is partial, so it is not a completed month-on-month verdict. The completed-month pattern is November holding almost level overall while sections diverged: journal traffic weakened, listings strengthened and the Spanish tree grew. That falsifies a sitewide-loss explanation. The November core update coincided with no material site-level click break; the sharper turning point was the March-to-April decline during the March core update. The current cause is mixed: ranking losses and shrinking demand on older English pages, copy and inventory defects we control, and selective growth from newer Spanish and risk-led content.

**The year.** The year peaked in January, declined sharply in April during the March core update, briefly stabilised in June, then weakened again from September. The largest English journal and rental pages carried much of that decline, while listings recovered in October and November and /es grew from October onward. This is section- and page-specific, not evidence that Google changed everything.

**Cause.** Google is a plausible contributor to the March-to-April break because it coincided with the March 2026 core update, but that remains attribution rather than proof. The November update is not a convincing cause because total clicks were virtually flat while /post fell, listings rose and /es rose. Page evidence points to causes we can act on: empty rendered category pages, stale years, unsupported yield language, untranslated copy, contradictory listing facts and broad pages no longer matching their strongest queries. Demand also fell materially on several former leaders because impressions contracted alongside clicks.

**Attribution.** mixed — Google plausibly contributed to the April turning point; demand contraction explains part of the later loss; our copy, rendering, consolidation and listing-quality problems decide what should be fixed now.

**Claims**
- There is no earlier monthly review to assess. _(`last_month.status` = "empty")_
- The site reached its click high point in January 2026. _(`trends.site.4.clicks` = 923)_
- Clicks were lower in March before the principal April break. _(`trends.site.6.clicks` = 799)_
- Clicks fell to 502 in April. _(`trends.site.7.clicks` = 502)_
- The March 2026 core update ran across late March and early April, coinciding with that break. _(`trends.google_updates.0.updates.0.name` = "March 2026 core update")_
- The May core update coincided with stabilisation rather than another immediate collapse: June recorded 449 clicks. _(`trends.site.9.clicks` = 449)_
- September marked the next clear completed-month step down, at 246 clicks. _(`trends.site.12.clicks` = 246)_
- October recorded 249 clicks. _(`trends.site.13.clicks` = 249)_
- November recorded 248 clicks despite the November core update. _(`trends.site.14.clicks` = 248)_
- The cutoff is December 17, so December is not a completed calendar month. _(`cutoff` = "2026-12-17")_
- The /post section fell to 69 clicks in November. _(`trends.path_groups.0.months.14.clicks` = 69)_
- Listings rose to 91 clicks in November, contradicting a sitewide decline. _(`trends.path_groups.1.months.14.clicks` = 91)_
- The Spanish tree rose to 8 clicks in November. _(`trends.path_groups.13.months.14.clicks` = 8)_
- The Spanish tree has already produced 19 clicks in partial December. _(`trends.path_groups.13.months.15.clicks` = 19)_
- The rental landing page recovered from 12 clicks in October to 19 in November even while its longer-term trend remained weak. _(`trends.path_groups.2.months.14.clicks` = 19)_
- The November 2026 core update ran from November 10 to November 24. _(`trends.google_updates.4.updates.0.name` = "November 2026 core update")_
- The English journal decline is therefore section-specific rather than a uniform site loss. _(`trends.path_groups.0.months.13.clicks` = 91)_
- The measured 90-day conversion window contained eight key events. _(`ga4.key_events_total` = 8)_
- The site was not named in any measured AEO observation this month. _(`aeo.brand_named_count` = 0)_
- The archive contains 356 pages with impressions and no clicks, requiring an explicit keep, merge or prune decision. _(`concentration.pages_without_clicks` = 356)_

## Initiatives

### 1. Protect every page that generated an enquiry _(large, `lead-page-recovery`)_

**Outcome.** Recover the hospitals page, rental landing page and Marila rather than treating their traffic losses as casualties. Keep and improve /contact and / because they convert despite weak query fit. Recover Volta around its exact long-term-rental offer. Atzaro must be recrawled and corrected before promotion because the stored English URL has no crawl copy. The hospitals page comes first because it both lost search visibility and generated a lead.

**Pages.** `/contact`, `/`, `/post/top-hospitals-in-cancun-and-riviera-maya-a-guide-to-world-class-healthcare-in-mexico`, `/apartments-for-rent-in-playa-del-carmen`, `/real-estate-listings/marila-unit-405-a---playa-del-carmen`, `/real-estate-listings/atzaro-residences---playa-del-carmen`, `/real-estate-listings/volta-202---playa-del-carmen-rental`

**Priority.** First: these pages produced the enquiries the business is paid for. Restore an indexable rental answer, refresh hospital intent around tourists and local areas without chasing generic US “near me” traffic, preserve the direct contact path, and verify every listing fact and CTA on the four converting commercial pages.

**Done when.** Each lead page has one indexable language-correct version, a visible H1, current price or availability status, a specific next step, and verified copy. The rental page answers lease length, price band, deposit, utilities, furnished status and availability. The hospitals page leads with Cancun/Riviera Maya tourist and expat needs rather than generic “hospital near me”.

**Success measure.** At least one key event remains recorded on each currently converting page or its approved replacement, and the hospitals and rental pages improve current-window clicks without increasing irrelevant generic queries.

**Review date.** 2027-01-17

**Evidence.**
- The hospitals page generated one key event and is therefore more urgent than larger non-converting losses. _(`ga4.lead_pages.3.key_events` = 1)_
- The hospitals page lost 139 clicks against its best baseline. _(`movers.losers.2.delta_clicks` = -139)_
- Its average position moved from 10.77 to 14.07, showing a ranking component. _(`movers.losers.2.position_now` = 14.07)_
- Its impressions also fell to 9,761, showing a demand or eligible-query contraction as well. _(`movers.losers.2.current_impressions` = 9761)_
- The copy correctly identifies its purpose with the heading “Top Hospitals in Cancun and Riviera Maya: A Guide to World-Class Healthcare in Mexico”. _(`page_text.pages.2.h1s.0` = "Top Hospitals in Cancun and Riviera Maya: A Guide to World-Class Healthcare in Mexico")_
- The contact page generated two form submissions and should be kept. _(`ga4.lead_pages.0.key_events` = 2)_
- The contact page uses the direct heading “Contact — Susi MacDonald”. _(`page_text.pages.40.h1s.0` = "Contact — Susi MacDonald")_
- Marila generated two leads and should be recovered, not removed. _(`ga4.lead_pages.1.key_events` = 2)_
- Marila’s copy identifies the exact unit rather than a generic category: “Marila Unit 405 A”. _(`page_text.pages.41.h1s.0` = "Marila Unit 405 A")_
- The home page generated one lead and should remain the principal brand and destination hub. _(`ga4.lead_pages.2.key_events` = 1)_
- Its heading clearly states the service area: “Riviera Maya real estate — Playa del Carmen, Tulum and Bacalar”. _(`page_text.pages.42.h1s.0` = "Riviera Maya real estate — Playa del Carmen, Tulum and Bacalar")_
- Atzaro generated one lead, but its English URL had no stored crawl copy and needs a crawl and language check. _(`page_text.pages.43.status` = "not_in_crawl")_
- Volta generated one lead and should be kept as a specific rental page. _(`ga4.lead_pages.5.key_events` = 1)_
- Volta’s heading names the unit directly: “Volta 202”. _(`page_text.pages.44.h1s.0` = "Volta 202")_
- The rental landing page lost 288 clicks but still earned 39 in the current window, so it is a recovery candidate. _(`movers.losers.1.current_clicks` = 39)_
- Its position worsened to 13.45. _(`movers.losers.1.position_now` = 13.45)_
- Its impressions fell to 3,428, so the loss is mixed rather than position-only. _(`movers.losers.1.current_impressions` = 3428)_
- The stored rental landing page contains only 335 words and needs a complete primary answer rather than navigation and journal links. _(`page_text.pages.1.word_count` = 335)_

### 2. Refresh former traffic leaders and merge overlapping budget content _(large, `recover-earned-authority`)_

**Outcome.** Recover the under-$100K reality page, Puerto Aventuras safety page, Riviera Maya safety page, bank guide, financing guide and developer-vetting guide because they still have business-relevant clicks or authority. Rewrite the stale 2024 population article around current population and planning evidence. Merge the Playa under-$200K article into /riviera-maya-condos-sale-under-200k and redirect it. Merge the generic gated-community article into the stronger Puerto Aventuras and destination guides. Leave/decommission the obsolete standalone population version only after its useful evidence is transferred.

**Pages.** `/post/beachfront-homes-for-sale-under-100k-in-mexico-exploring-the-reality-and-alternatives-in-riviera-m`, `/post/discover-puerto-aventuras-gated-community-a-haven-of-safety-in-the-riviera-maya`, `/riviera-maya-condos-sale-under-200k`, `/post/playa-del-carmen-condos-for-sale-under-200k-a-smart-investment-for-north-american-buyers`, `/post/how-safe-is-the-riviera-maya-the-truth-behind-the-headlines`, `/post/playa-del-carmen-s-rapid-growth-infrastructure-and-opportunities-in-2024`, `/post/opening-a-bank-account-in-playa-del-carmen-a-detailed-guide-for-expats-and-investors`, `/post/home-financing-mexico-yes-you-can`, `/post/your-oasis-in-paradise-riviera-maya-s-exclusive-gated-communities-beach-clubs-and-golf-courses`, `/post/how-to-vet-developers-and-avoid-real-estate-scams-in-mexico-a-guide-for-smart-investors`

**Priority.** Second: these pages already earned authority and address buyer objections close to the service. Correct unsupported guarantees, refresh dates and convert broad promotional prose into verifiable answers before publishing additional topics.

**Done when.** The budget hub contains town-by-town inventory reality, closing-cost caveats and no guaranteed return language; the overlapping article redirects to it. Safety, banking, financing and due-diligence pages show verification dates and named sources. The generic gated-community page redirects to an approved destination guide.

**Success measure.** Current clicks stop declining on each survivor; the budget hub retains or improves its current position while consolidated URLs cease receiving impressions separately.

**Review date.** 2027-01-17

**Evidence.**
- The under-$100K page still earned 88 clicks, so it must be recovered rather than deleted. _(`movers.losers.0.current_clicks` = 88)_
- Its average position worsened to 8.59. _(`movers.losers.0.position_now` = 8.59)_
- Its impressions fell to 2,582, making the loss mixed position and demand. _(`movers.losers.0.current_impressions` = 2582)_
- Its heading explicitly promises a reality check rather than claiming beachfront homes are available under the budget. _(`page_text.pages.0.h1s.0` = "Beachfront Homes for Sale Under $100K in Mexico: Exploring the Reality and Alternatives in Riviera Maya in 2026")_
- The Puerto Aventuras guide still earned 18 clicks and should be refreshed. _(`movers.losers.3.current_clicks` = 18)_
- Its position worsened to 8.46 while impressions contracted to 888, so its loss is mixed. _(`movers.losers.3.position_now` = 8.46)_
- The under-$200K hub still earned 42 clicks and is the survivor. _(`movers.losers.4.current_clicks` = 42)_
- Its position improved to 6.98 while impressions fell to 1,142, identifying demand contraction rather than ranking loss as the principal issue. _(`movers.losers.4.position_now` = 6.98)_
- The overlapping Playa under-$200K article earned only four current clicks and should be merged into the hub. _(`movers.losers.5.current_clicks` = 4)_
- That article contains the unsupported sentence-level claim in its heading that the offer is “A Smart Investment for North American Buyers”. _(`page_text.pages.5.h1s.0` = "Playa Del Carmen Condos for Sale Under $200k: A Smart Investment for North American Buyers")_
- The Riviera Maya safety page still earned 10 clicks and should be recovered with current official evidence. _(`movers.losers.6.current_clicks` = 10)_
- Its position worsened to 13.45 and impressions fell to 1,132, so the loss is mixed. _(`movers.losers.6.position_now` = 13.45)_
- Its heading is visibly stale: “How Safe is the Riviera Maya? The Truth Behind the Headlines - Update 2025”. _(`page_text.pages.6.h1s.0` = "How Safe is the Riviera Maya? The Truth Behind the Headlines - Update 2025")_
- The population article retained only two clicks and should be rewritten or decommissioned after transfer. _(`movers.losers.9.current_clicks` = 2)_
- Its heading is still framed around 2024. _(`page_text.pages.9.h1s.0` = "Playa del Carmen’s Rapid Growth: Infrastructure and Opportunities in 2024")_
- The bank guide still earned 16 clicks and should be refreshed. _(`movers.losers.11.current_clicks` = 16)_
- Its current position is 11, indicating a recoverable page-two problem. _(`movers.losers.11.position_now` = 11)_
- The financing guide still earned five clicks and should be recovered around actual mortgage-term questions. _(`movers.losers.12.current_clicks` = 5)_
- Its position worsened to 13.84. _(`movers.losers.12.position_now` = 13.84)_
- The generic gated-community article retained only two clicks and should be merged rather than maintained separately. _(`movers.losers.16.current_clicks` = 2)_
- Its position fell to 18.06. _(`movers.losers.16.position_now` = 18.06)_
- The developer-vetting guide lost all current clicks but directly supports the secure-transactions service and should be rewritten, not abandoned. _(`movers.losers.19.current_clicks` = 0)_
- Its heading asks for a guide but the body must become a document-by-document pre-deposit checklist. _(`page_text.pages.19.h1s.0` = "How to Vet Developers and Avoid Real Estate Scams in Mexico: A Guide for Smart Investors")_

### 3. Rebuild destination and listing pages around verified inventory _(large, `commercial-landing-rebuild`)_

**Outcome.** Recover the Cozumel, Playa del Carmen and Akumal condo pages. Recover Loft AWA because it still earns clicks and is a concrete rental. Recover Distrito Puerto after verifying current inventory. Merge the Selva Escondida article into the current development/listing destination. Decommission Amira if unavailable because it has disappeared from search; otherwise republish verified availability. Decommission the empty Playa penthouse category or redirect it to the Playa condo hub. Build the listings index into a named-development hub. Keep the nascent listing winners, but refresh The Village, Cedro, Quinta Luna and any page carrying unsupported yield claims or contradictory facts.

**Pages.** `/cozumel-condos-sale`, `/playa-del-carmen-condos-sale`, `/akumal-condos-sale`, `/playa-del-carmen-penthouse-sale`, `/real-estate-listings/loft-awa-playacar`, `/real-estate-listings/amira-district---tulum`, `/real-estate-listings/distrito-puerto---puerto-morelos`, `/post/selva-escondida-ii-puerto-morelos-a-comprehensive-investment-guide`, `/real-estate-listings`, `/real-estate-listings/the-village---playa-del-carmen-2`, `/real-estate-listings/tao-nautico---puerto-aventuras`, `/real-estate-listings/soulam---puerto-morelos`, `/real-estate-listings/santamar-prime---akumal`, `/real-estate-listings/magia-102g---playa-del-carmen`, `/real-estate-listings/gobernador-28---playa-del-carmen`, `/real-estate-listings/cedro-condos---bacalar`, `/es/real-estate-listings/quinta-luna---puerto-aventuras`, `/es/real-estate-listings/club-aqua---puerto-aventuras`, `/es/real-estate-listings/akua-signature---tulum`, `/real-estate-listings/turix---puerto-morelos`, `/real-estate-listings/the-village---playa-del-carmen`, `/real-estate-listings/tamarindos---bacalar`, `/real-estate-listings/senzik---akumal`

**Priority.** Third: these are the commercial pages that should turn qualified inventory demand into consultations, but several currently contain missing content, duplicate URLs, stale availability or claims the business cannot safely support.

**Done when.** Every destination page names current developments, price review date, inventory status, fees, rental rules and due-diligence checks. Each listing has one canonical URL, verified price and delivery status, no guaranteed or unsupported yield, and no contradictory bedroom, bathroom or language data. Removed inventory redirects to the nearest useful hub.

**Success measure.** The three condo hubs improve their current positions; named-development pages retain clicks; no decommissioned or duplicate URL continues to receive impressions independently.

**Review date.** 2027-01-17

**Evidence.**
- Cozumel condos still earned 10 clicks and should be recovered. _(`movers.losers.7.current_clicks` = 10)_
- Its position worsened from 11.57 to 19.75, identifying a ranking loss. _(`movers.losers.7.position_now` = 19.75)_
- The Playa condo page still earned nine clicks and should be rebuilt. _(`movers.losers.8.current_clicks` = 9)_
- Its position worsened to 27.07. _(`movers.losers.8.position_now` = 27.07)_
- The page’s copy does answer due-diligence questions under the specific heading “Condos for sale in Playa del Carmen , Mexico”. _(`page_text.pages.8.h1s.0` = "Condos for sale in Playa del Carmen , Mexico")_
- Loft AWA still earned 14 clicks and remains a recovery candidate. _(`movers.losers.10.current_clicks` = 14)_
- Its current position is 12.21, while impressions fell to 407, so demand contraction is more important than its modest position change. _(`movers.losers.10.position_now` = 12.21)_
- Amira has no current impressions or position, supporting decommissioning if the development is no longer available. _(`movers.losers.13.current_impressions` = 0)_
- Akumal condos still earned four clicks but fell to position 24.14, a clear ranking loss. _(`movers.losers.14.position_now` = 24.14)_
- The Playa penthouse page contains only 251 stored words, supporting redirect or decommissioning rather than retaining a thin category. _(`page_text.pages.15.word_count` = 251)_
- Distrito Puerto lost all current clicks and fell to position 65.71 despite continuing impressions, so it needs verified recovery rather than a cosmetic snippet edit. _(`movers.losers.17.position_now` = 65.71)_
- The Selva Escondida article retained three clicks and should transfer its useful named-development information into the commercial destination. _(`movers.losers.18.current_clicks` = 3)_
- The listings section rose to 91 clicks in November, so its index should be rebuilt to distribute that demand to named developments. _(`trends.path_groups.1.months.14.clicks` = 91)_
- The Village winner gained two clicks, but its stored page reports the impossible field “34 baths” and requires correction before promotion. _(`movers.winners.5.current_clicks` = 2)_
- TAO Náutico gained to five current clicks and should be deliberately kept. _(`movers.winners.6.current_clicks` = 5)_
- Soulam gained two clicks and should be kept while overlap is monitored rather than assumed harmful. _(`movers.winners.7.current_clicks` = 2)_
- Santamar Prime gained two clicks and improved to position 7.41, so it should be kept. _(`movers.winners.8.position_now` = 7.41)_
- Magia 102G gained two clicks and should be kept. _(`movers.winners.9.current_clicks` = 2)_
- Gobernador 28 gained two clicks and should be kept after delivery information is verified. _(`movers.winners.10.current_clicks` = 2)_
- Cedro gained two clicks and should be kept, but its investment and yield language needs verification before further promotion. _(`movers.winners.11.current_clicks` = 2)_
- The malformed retirement URL gained two clicks and should redirect to a clean canonical. _(`movers.winners.12.path` = "/post/post/retire-in-playa-del-carmen-5-reasons-why-its-one-of-the-best-places-to-live-for-retirees")_
- The Spanish Quinta Luna listing gained two clicks but includes projected ROI language, so it should be refreshed rather than promoted unchanged. _(`movers.winners.13.current_clicks` = 2)_
- The Spanish Club Aqua listing gained two clicks and should be kept pending recrawl because its stored copy is absent. _(`page_text.pages.34.status` = "not_in_crawl")_
- Akua Signature gained two clicks and should be kept. _(`movers.winners.15.current_clicks` = 2)_
- Turix gained one click and should be kept as maintenance. _(`movers.winners.16.current_clicks` = 1)_
- The duplicate Village URL gained one click and should redirect to the verified survivor. _(`movers.winners.17.path` = "/real-estate-listings/the-village---playa-del-carmen")_
- Tamarindos gained one click but its projected ROI language requires removal or substantiation. _(`movers.winners.18.current_clicks` = 1)_
- Senzik gained one click and should be kept while its luxury and developer claims are verified. _(`movers.winners.19.current_clicks` = 1)_

### 4. Make the Tulum risk series the editorial model and consolidate the zero-click archive _(large, `risk-editorial-archive`)_

**Outcome.** Keep and extend the Tulum correction, irregular-development and construction-stall winners because they answer current investor risk rather than repeating boom language. Recover the Spanish Adamar article by translating the leaked English paragraph. Keep the Spanish PDU page after recrawl. Merge older Tulum bubble, boom and generic investment posts into the current correction page; merge the 2023 housing-market and older broad market pieces into one dated market archive; decommission event, attraction and off-topic emigration posts with no buyer journey; deliberately keep legal, fideicomiso, airport and due-diligence pages only where their facts are refreshed and linked to a commercial next step.

**Pages.** `/post/tulum-condo-prices-2026-a-48-correction-but-the-rental-math-still-doesn-t-close`, `/es/post/concrete-and-consequences-the-adamar-soliman-demolition-order-is-a-warning-shot-to-tulum-investors-1`, `/post/quintana-roo-irregular-developments-playa-del-carmen-buyers`, `/post/tulum-s-construction-stall-buy-now-or-wait-for-a-deeper-correction`, `/es/post/navigating-the-2026-playa-del-carmen-pdu-update-strategic-implications-for-real-estate-and-wealth-a-1`, `/post/tulum-real-estate-market-bubble-or-boom`, `/post/tulum-real-estate-boom-raises-red-flags-for-planning-regulation-and-infrastructure`, `/post/mexico-s-housing-market-continues-to-grow-in-the-third-quarter-of-2023`, `/post/your-complete-playa-del-carmen-real-estate-investment-guide`, `/post/top-attractions-and-activities-in-la-riviera-maya-a-guide-for-expats`, `/post/how-to-get-a-residency-in-mexico-in-2024-a-guide-for-retirees-and-investors`, `/post/playa-del-carmen-and-tulum-real-estate-an-ultimate-guide-for-potential-investors`, `/post/riviera-maya-real-estate-analysis-the-great-bifurcation-of-2026`, `/post/sacred-mayan-journey-2024-traves%C3%ADa-sagrada-maya-a-timeless-tradition-revived-on-may-17-18`, `/post/tulum-real-estate-your-tropical-dream-home-and-investment-opportunity`, `/post/comprehensive-guide-airports-and-transportation-to-playa-del-carmen-2024-update`, `/post/how-to-leave-the-us-trade-war-projections-education-human-rights`

**Priority.** Fourth: the new evidence-led risk articles are the only editorial winners of scale. Consolidating older zero-click posts into them reduces contradiction, stale facts and generic machine-like promotional prose.

**Done when.** Every zero-click URL is assigned in an archive sheet to keep, merge or decommission. Kept pages have a verification date, source notes and a buyer next step; merged URLs redirect one-to-one; decommissioned pages return an appropriate status and are removed from internal navigation.

**Success measure.** The number of impression-bearing zero-click pages falls from the stored baseline, while the Tulum correction and irregular-development survivors retain or improve clicks.

**Review date.** 2027-01-17

**Evidence.**
- The Tulum correction page is the largest new winner with 10 current clicks and should be kept and expanded. _(`movers.winners.0.current_clicks` = 10)_
- Its copy clearly tests the investment thesis in the heading “Tulum Condo Prices 2026: A 48% Correction, But the Rental Math Still Doesn't Close”. _(`page_text.pages.20.h1s.0` = "Tulum Condo Prices 2026: A 48% Correction, But the Rental Math Still Doesn't Close")_
- The Spanish Adamar article gained five clicks but contains mixed-language copy and needs editorial repair. _(`movers.winners.1.current_clicks` = 5)_
- The irregular-development article gained four clicks and should be kept. _(`movers.winners.2.current_clicks` = 4)_
- Its heading gives a specific buyer consequence rather than generic alarmism. _(`page_text.pages.22.h1s.0` = "Quintana Roo Counts More Than 190 Irregular Developments. What That Changes for a Playa del Carmen Buyer")_
- The construction-stall article gained three clicks and should remain as supporting analysis. _(`movers.winners.3.current_clicks` = 3)_
- Its heading correctly limits what investors can infer. _(`page_text.pages.23.h1s.0` = "Tulum's Construction Stall: What Investors Can—and Can't Infer")_
- The Spanish PDU page gained three clicks but was not present in the stored crawl, so it requires a crawl check. _(`page_text.pages.24.status` = "not_in_crawl")_
- The largest zero-click page is the old Tulum bubble-or-boom article, with 1,056 impressions; it should merge into the current correction page. _(`concentration.zero_click_pages.0.impressions` = 1056)_
- The outdated 2023 housing-market article has 929 impressions and should merge into a dated market archive. _(`concentration.zero_click_pages.1.impressions` = 929)_
- The older Tulum boom/red-flags article has 816 impressions and should merge into the current Tulum risk series. _(`concentration.zero_click_pages.2.impressions` = 816)_
- The investment-strategies category has 777 impressions and should be kept only as a curated hub rather than a thin archive. _(`concentration.zero_click_pages.3.impressions` = 777)_
- The complete Playa investment guide has 755 impressions and should merge into the stronger Playa commercial guide. _(`concentration.zero_click_pages.4.impressions` = 755)_
- The attractions article has 515 impressions but weak business fit and should be decommissioned unless it demonstrably assists enquiries. _(`concentration.zero_click_pages.5.impressions` = 515)_
- The 2024 residency article has 466 impressions and should be refreshed or decommissioned because the year is stale. _(`concentration.zero_click_pages.6.impressions` = 466)_
- The generic Playa-and-Tulum investment guide has 379 impressions and should merge into destination-specific pages. _(`concentration.zero_click_pages.7.impressions` = 379)_
- The 2026 bifurcation article has 315 impressions and should be kept only if it adds sourced evidence not already in the current market series. _(`concentration.zero_click_pages.8.impressions` = 315)_
- The dated Mayan Journey event article has 245 impressions and should be decommissioned. _(`concentration.zero_click_pages.9.impressions` = 245)_
- The generic tropical-dream Tulum article has 219 impressions and should merge into the evidence-led Tulum hub. _(`concentration.zero_click_pages.10.impressions` = 219)_
- The 2024 airport guide has 210 impressions and should be refreshed and merged into a current access guide. _(`concentration.zero_click_pages.11.impressions` = 210)_
- The trade-war/emigration article has 196 impressions but no clear Riviera Maya property-service fit and should be decommissioned. _(`concentration.zero_click_pages.12.impressions` = 196)_

### 5. Publish a clean indexation and canonical foundation _(medium, `technical-foundation`)_

**Outcome.** Publish XML sitemaps for English and Spanish pages, repair the recurring broken listing link, add self-referencing canonicals, resolve duplicate metadata, test the slow listing templates and ensure malformed /post/post and duplicate listing URLs redirect to their approved survivors.

**Pages.** `/robots.txt`, `/sitemap.xml`, `/es`, `/real-estate-listings`, `/post/post/retire-in-playa-del-carmen-5-reasons-why-its-one-of-the-best-places-to-live-for-retirees`, `/real-estate-listings/the-village---playa-del-carmen`

**Priority.** Foundation work runs alongside content recovery because new and repaired pages should not be released into an uncertain sitemap, canonical and duplicate-URL setup.

**Done when.** Robots.txt references valid XML sitemaps; every indexable English and Spanish page is represented once; all listing pages self-canonicalise; the broken parameter link is removed; duplicate titles and descriptions are resolved; slow templates pass the agreed rendering test; duplicate and malformed URLs redirect once to their survivors.

**Success measure.** No approved URL is absent from the sitemap, no listing template lacks a self-canonical, and the named broken-link and duplicate-URL patterns are absent from the next crawl.

**Review date.** 2027-01-17

**Evidence.**
- The crawl covered 500 pages, making template-level fixes preferable to manual page-by-page patches. _(`coverage.crawl.pages` = 500)_
- The Spanish section contains 218 pages and is now gaining visibility, so it belongs in the sitemap rather than being postponed. _(`trends.path_groups.13.pages` = 218)_
- The malformed retirement winner uses a duplicated /post/post path. _(`movers.winners.12.path` = "/post/post/retire-in-playa-del-carmen-5-reasons-why-its-one-of-the-best-places-to-live-for-retirees")_
- The duplicate Village winner has a second URL that should consolidate into one verified listing. _(`movers.winners.5.path` = "/real-estate-listings/the-village---playa-del-carmen-2")_

## Not now

- **Create a new Xcalacoco content programme** — The existing finding predates canonical assessment and the pack contains no page-level conversion or mover evidence that would put it ahead of lead-page recovery. _(`trends.unassigned.rules_stored` = 0)_
- **Chase generic “hospital near me” visibility** — The page generates a lead, but the broad query is geographically ambiguous and its impressions contracted sharply; optimise for Cancun and Riviera Maya tourists and residents instead. _(`movers.losers.2.position_now` = 14.07)_
- **Publish a new guaranteed-yield or passive-income article** — The site already has listing copy with unsupported projected returns. First build a transparent yield calculator with occupancy, rate, fee, management, tax and vacancy inputs. _(`page_text.pages.20.h1s.0` = "Tulum Condo Prices 2026: A 48% Correction, But the Rental Math Still Doesn't Close")_
- **Expand general attractions, coffee-shop or festival coverage** — These topics can attract visitors but do not outrank recovery of pages that generated enquiries, and dated event content is already in the zero-click archive. _(`concentration.zero_click_pages.9.impressions` = 245)_
- **Treat query overlap as proof of cannibalisation** — Overlap cards should be closed or monitored until page intent and conversion evidence show actual competition; consolidation is being used only where pages demonstrably duplicate the same purpose. _(`trends.path_groups.12.months.14.impressions` = 489)_

## Last month

No earlier monthly review exists, so there is no accepted initiative to score as completed, missed or in progress.

## Open cards

- `cmw051j3m015boy9rdna90rkx` **attached** → `lead-page-recovery` — Rental landing-page query.
- `cmw051j3s015eoy9rkgkyx5x1` **attached** → `lead-page-recovery` — Rental landing-page query.
- `cmw1n68fo074noyb4rnej1lsk` **attached** → `recover-earned-authority` — Bank guide.
- `cmw1n68ge074zoyb4g20qp4o7` **attached** → `recover-earned-authority` — Under-$200K consolidation.
- `cmw1n68hk075koyb4ljvt1g7m` **attached** → `commercial-landing-rebuild` — Named-development demand belongs to the listing hub.
- `cmw1n68jw076toyb4addbifxr` **attached** → `commercial-landing-rebuild` — Puerto Morelos destination content.
- `cmw1n68m2077qoyb44rsn0pxo` **attached** → `commercial-landing-rebuild` — Named-development listing.
- `cmw57jmnn0001oy9rqnkta3nq` **attached** → `commercial-landing-rebuild` — Playa condo hub.
- `cmw5bqrgm0009oyjkb1n48gc0` **attached** → `commercial-landing-rebuild` — Tulum homes consolidation.
- `cmw6n6i0r000coy7c3gj8dlm1` **attached** → `commercial-landing-rebuild` — Tulum condo commercial page.
- `cmw7rfmmt07ecoyj8nqocj82e` **attached** → `lead-page-recovery` — Rental landing-page query.
- `cmw7yr7p40015oywnemffpsyi` **attached** → `lead-page-recovery` — Hospitals lead page.
- `cmw85w9kd0009oy771sbdekji` **attached** → `commercial-landing-rebuild` — Listings index rebuild.
- `cmwuosrrt000royhwhqo7xa6a` **closed** → `recover-earned-authority` — Duplicate of the under-$200K ranking card; one consolidated initiative owns it.
- `cmwuosruz001coyhwnncuxn8b` **attached** → `recover-earned-authority` — Financing guide.
- `cmwuost7e004ioyhwjoyaovpa` **attached** → `lead-page-recovery` — Rental landing-page snippet.
- `cmwwybyd105qkoy2uauel1sv3` **attached** → `commercial-landing-rebuild` — Distrito Puerto listing.
- `cmx8dj0oa056aoyzyt9pmbq61` **attached** → `commercial-landing-rebuild` — Bacalar destination demand.
- `cmx8dj3ef056toyzy58no3dop` **attached** → `commercial-landing-rebuild` — Riviera Maya condo hub.
- `cmx8dj40s056yoyzyot1150ni` **attached** → `recover-earned-authority` — Financing guide.
- `cmx8djtbj05bnoyzylh5i6rvj` **attached** → `risk-editorial-archive` — Yield claims are handled through evidence-led editorial standards.
- `cmxbu236748c6oyemidpvti2p` **attached** → `commercial-landing-rebuild` — Puerto Morelos destination page.
- `cmxbu29kb48dhoyemw3j2987g` **closed** → `commercial-landing-rebuild` — Overlap is not treated as proof of cannibalisation; intent will be checked during rebuild.
- `cmxf2qjrd000hoy9jmmpgh280` **attached** → `technical-foundation` — Sitemap coverage.
- `cmxf2qksy0018oy9j2lxy9qxu` **attached** → `technical-foundation` — Broken internal link.
- `cmxf2qkte001boy9jyqxej1m6` **attached** → `technical-foundation` — Listing canonicals.
- `cmxf2qktv001eoy9j9b3tjzrc` **attached** → `technical-foundation` — Listing rendering.
- `cmxf346fl0012oyeuadmyvh0y` **attached** → `technical-foundation` — XML sitemap and robots reference.
- `cmxf346gu0017oyeu31szrksc` **attached** → `technical-foundation` — Duplicate metadata.
- `cmxg7kib946p0oy9fivdt1i5y` **attached** → `recover-earned-authority` — Bank guide.
- `cmxg7kil246p3oy9fbbh2lsic` **closed** → `recover-earned-authority` — Duplicate bank-query card.
- `cmxg7kiv446p6oy9f067dgtgo` **closed** → `recover-earned-authority` — Duplicate bank-query card.
- `cmxg7kj4146p9oy9fuetoj2rz` **closed** → `recover-earned-authority` — Duplicate bank-query card.
- `cmxg7kjda46pcoy9fy90wi8cp` **closed** → `recover-earned-authority` — Duplicate bank-query card.
- `cmxg7kjm846pfoy9f9tho9k0o` **closed** → `recover-earned-authority` — Duplicate bank-query card.
- `cmxg7kjxz46pioy9foyrqag1n` **closed** → `recover-earned-authority` — Duplicate bank-query card.
- `cmxg7kqsc46qaoy9fbx3kh73v` **attached** → `recover-earned-authority` — Bank guide.
- `cmxg7kr1j46qdoy9fiy4uwbrm` **closed** → `recover-earned-authority` — Duplicate bank-query card.
- `cmxg7krax46qgoy9f85p3519x` **closed** → `recover-earned-authority` — Duplicate bank-query card.
- `cmxg7krmk46qjoy9f3o0p08wm` **closed** → `recover-earned-authority` — Duplicate bank-query card.
- `cmxg7krvr46qmoy9f8k2xl46x` **closed** → `recover-earned-authority` — Duplicate bank-query card.
- `cmxg7ks4u46qpoy9fqbyq2unk` **closed** → `recover-earned-authority` — Duplicate bank-query card.
- `cmxg7ksdw46qsoy9fibio3h8m` **closed** → `recover-earned-authority` — Duplicate bank-query card.
- `cmxjka6li0023oy38hn2xstl8` **attached** → `recover-earned-authority` — Town-by-town under-$200K hub.
- `cmxjl7w4i0003oyg7ondtuf47` **attached** → `risk-editorial-archive` — Testable yield methodology.
- `cmxjlfwxg0008oyg759loqnyi` **attached** → `recover-earned-authority` — Developer and pre-deposit due diligence.
- `cmxjyfsff09kuoyiel21b32ys` **attached** → `commercial-landing-rebuild` — Akumal destination page.
- `cmxjyfw4509l8oyie0i02t309` **attached** → `recover-earned-authority` — Bank guide.
- `cmxjyfwg209lboyie235s8jek` **closed** → `recover-earned-authority` — Duplicate bank-query card.
- `cmxjyfwqq09leoyiehzly9bd2` **closed** → `recover-earned-authority` — Duplicate bank-query card.
- `cmxjyfx2y09lhoyieblxznf71` **closed** → `recover-earned-authority` — Duplicate bank-query card.
- `cmxjyfxdt09lkoyieq31z7tiu` **closed** → `recover-earned-authority` — Duplicate bank-query card.
- `cmxjyfxpd09lnoyie0wvpfvm7` **closed** → `recover-earned-authority` — Duplicate bank-query card.
- `cmxjyfy2k09mqoyiez4v4rl6k` **closed** → `recover-earned-authority` — Duplicate bank-query card.
- `cmxjyg1oe0aayoyieaxo5104c` **attached** → `commercial-landing-rebuild` — Cozumel destination page.
- `cmxjyg4ln0bgmoyiejt31l21f` **attached** → `commercial-landing-rebuild` — Named-development listing.
- `cmxjygc8l0cvnoyienpf8cf15` **attached** → `risk-editorial-archive` — Tulum correction intent.
- `cmxjyhhcz0dqxoyiezviluij5` **closed** → `risk-editorial-archive` — Not now: predates canonical assessment and lacks deciding page evidence.
- `cmxp5w01x06nmoyz5ss8t1si3` **attached** → `lead-page-recovery` — Hospitals lead page.
- `cmxp5w0e406npoyz5wdoo8pc8` **closed** → `lead-page-recovery` — Duplicate hospital-query card.
- `cmxp5w0qp06nsoyz5m43kx6k3` **closed** → `lead-page-recovery` — Duplicate hospital-query card.
- `cmxp5w10x06nvoyz57gqt2ghc` **closed** → `lead-page-recovery` — Duplicate hospital-query card.
- `cmxp5w1q306nzoyz54cepfq5x` **attached** → `lead-page-recovery` — Tourist hospital intent.
- `cmxp5w27006o2oyz5wv7zsg44` **closed** → `lead-page-recovery` — Duplicate tourist-hospital card.
- `cmxp5w2le06o5oyz587q3xbfw` **closed** → `lead-page-recovery` — Duplicate tourist-hospital card.
- `cmxp5w2zy06o8oyz51mlhzdkk` **closed** → `lead-page-recovery` — Duplicate tourist-hospital card.
- `cmxp5w63g06oeoyz5nr4naxat` **attached** → `lead-page-recovery` — Cancun tourist hospital intent.
- `cmxp5w6hr06ohoyz5op0b3u4p` **closed** → `lead-page-recovery` — Duplicate hospital-query card.
- `cmxp5w6th06okoyz5o25k4hrn` **closed** → `lead-page-recovery` — Duplicate hospital-query card.
- `cmxp5w76u06onoyz524y63igg` **closed** → `lead-page-recovery` — Duplicate hospital-query card.
- `cmxp5wfsq06pjoyz5sxndieg3` **attached** → `commercial-landing-rebuild` — Puerto Morelos destination page.
- `cmxp5wscm06quoyz5hzp0nryh` **attached** → `lead-page-recovery` — Rental landing-page query.
- `cmxp5xbvs06sooyz51hwijs64` **closed** → `commercial-landing-rebuild` — Duplicate Puerto Morelos striking-distance card.
- `cmxp5xwtv06veoyz5yoesokjl` **closed** → `commercial-landing-rebuild` — Overlap is monitored; it is not proof of harmful cannibalisation.
- `cmxp7o97e06ctoycizkn1bcnj` **attached** → `lead-page-recovery` — Rental page must clearly serve the side business while separating tenant and investor journeys.
- `cmxp7o97t06cwoyci1pefqcdi` **attached** → `risk-editorial-archive` — Yield claims require testable inputs and evidence.
- `cmxrihyaa06wuoy5cs2xw6ecx` **closed** → `risk-editorial-archive` — Overlap is not treated as cannibalisation without intent and conversion evidence.
