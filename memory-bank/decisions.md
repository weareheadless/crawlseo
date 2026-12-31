# Decisions

Append a dated entry with an ID, decision, reason and source. To reverse a
decision, add an entry naming the ID it supersedes. Dates below record when
the decisions were documented here.

- **D001 · 2026-12-29** — Keep intelligence in CrawlSEO and owner decisions
  in WAH so both use the same accepted business facts and stories.
  [Responsibility](../docs/SPEC.md#responsibility)
- **D002 · 2026-12-29** — Models own semantic judgments. Hardcoded language
  and market heuristics previously fixed one tenant while breaking another.
  [Agent rules](../AGENTS.md#ai-owns-context-code-owns-facts-and-contract)
- **D003 · 2026-12-29** — Only the first authorized scheduled bundle claim
  can purchase automatically. Repairs reuse receipts so recovering derived
  work cannot trigger another charge. [SEO cycle](../docs/SPEC.md#one-seo-cycle)
- **D004 · 2026-12-29** — Keep observations per query even when they share
  a page. URL-only deduplication loses which searches produced each ranking.
  [Persistence regression](../tests/research-source-reuse-postgres.integration.test.ts)
- **D005 · 2026-12-29** — Record job identity alongside the attempt because
  a scheduled retry can restart at attempt one. [Dispatch authority](../lib/research/dispatch-authority.ts)
- **D006 · 2026-12-29** — Separate inventory presentation from inspection.
  Showing a URL advances coverage but cannot support resolution of a lead.
- **D007 · 2026-12-29** — Store positive schema comparisons separately from
  issues. Closure needs newer evidence for the same representation; a missing
  issue on a limited crawl proves nothing about the page.
- **D008 · 2026-12-29** — Timestamp GSC versions in PostgreSQL. Repeated
  syncs write identical values; advancing the timestamp on every update
  would hide unchanged observations from historical investigations. Leave
  legacy timestamps unknown because a report date cannot establish availability.
- **D009 · 2026-12-29** — Use OpenAI Luna for opportunity development and
  Sol or Astra for independent strategic review. Defer open-weight comparisons.
  Completion requires real commercially useful results because successful
  execution alone says nothing about the quality of advice.
- **D010 · 2026-12-29** — Supersede D009's role assignment. Sol retained
  15 of 16 Astra proposals and 4 of 9 Luna proposals on the same frozen fleet.
  Use Astra for strategic discovery, Luna for investigation and Sol for review.
  This is a provisional choice pending owner decisions and measured outcomes.
- **D011 · 2026-12-29** — Supersede D010's routine reviewer assignment in
  signed-in tests. Use Luna workers and one Astra synthesis for decisions.
  Keep Sol optional for independent benchmarks. The owner wants the costly
  model concentrated on synthesis and OpenAI only until further instruction.
- **D012 · 2026-12-29** — Evaluate acquisition separately from repairs.
  Read distinct research findings and keyword evidence directly because
  monthly summaries select records and multiple projections may describe
  one finding. Exact phrase links aid discovery; analysts judge relevance.
- **D013 · 2026-12-30** — One marketing team per business. Separate channel
  planning can produce competing priorities. Specialists can initiate work;
  one director proposes strategy, WAH holds the accepted plan and Jobs
  coordinates authorised execution. Owner answers inform decisions without
  granting approval. [Joint verification](https://github.com/weareheadless/platform/issues/41)
- **D014 · 2026-12-31** — Preserve the exact reviewed proposal before WAH
  records the decision. Persist the organisation with independent authority
  in the private receipt because identical actors can belong to more than
  one organisation. A lost reply can be reconciled from the receipt even
  after the review pin is gone. Confirmation establishes correspondence only;
  preparation and publication require separate permission.
  [Private pin](https://github.com/weareheadless/crawlseo/pull/334) ·
  [WAH acknowledgement](https://github.com/weareheadless/platform/issues/68)
