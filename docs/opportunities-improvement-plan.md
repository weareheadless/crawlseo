# Monthly site review — improvement plan

**Status: proposed — 2026-12-20.**

## Why

Susi's December recovery was done by hand: an agent working like an analyst over
CrawlSEO's own data (GSC, GA4, DataForSEO, crawl). It worked in a loop:

1. pull 16 months of GSC and GA4 and find the story ("posts are demoted on each
   core update, listings are growing, the migration is not the cause");
2. read the pages behind the story (AI writing marks, stale years, invented
   claims, wrong facts, questions instead of answers);
3. decide a few big moves (rewrite the top 15 posts, prune and merge the archive,
   recover the two lost winners, rebuild the regional pages);
4. carry them out with the owner's editorial rules, preview, publish;
5. measure, then start again.

CrawlSEO's detectors produce step-1 fragments ("position fell on query Z") and
step-3 fragments ("align page X with wording Y"), and nothing in between. Grouping
or re-scoring those cards would not have produced the recovery plan. What is
missing is **the analyst**: a monthly run that reads all the evidence together,
writes a diagnosis and picks the few priorities that matter.

This applies to every tenant the same way. It adds no tenant config, flag or
rollout list.

## The one idea

**One board, two zoom levels.** An SEO specialist keeps one backlog. The monthly
review sets strategy, the few initiatives that matter and why. The weekly signals
are tactics: where and how. They are the same work seen from two distances, not
two lanes.

- **Monthly, strategy:** one analyst run per site reads the data pack *and every
  open card*, and writes a diagnosis and 3–5 initiatives. It decides what each
  open card is: part of an initiative (attached), standalone maintenance (kept),
  or noise (closed, with the reason under "Not now").
- **Weekly, tactics:** detectors run as today. A new card that touches an
  initiative's pages or cluster attaches to that initiative automatically; any
  other card stays standalone. The weekly refresh also updates each initiative's
  early numbers.
- **The board:** initiatives at the top, each with its attached cards beneath it.
  Standalone cards sit below. The existing lanes (Timely, Content & business,
  AEO/GEO, Technical) become labels on cards, not separate columns. One
  initiative usually spans several: the Puerto Aventuras recovery was content,
  AEO and internal links together.

The data model change is one optional field: a card can belong to an initiative.

```
weekly detectors ─┐
data pack ────────┴→ monthly analyst → initiatives (+ attached cards) → owner accepts
  → agent task: plan → owner approves → build → preview → publish
  → weekly: new cards attach, early numbers update
  → next month's review measures it first
```

## 1. Data pack (deterministic, extend `monthly-site-evidence`)

The pack is the same for every site. It is computed in code, stored, and read by
the analyst and the owner alike. It reuses data CrawlSEO already collects.

- **Trends:** 16 months of GSC clicks, impressions and top-10 count, by month,
  for the whole site and by segment. A segment is the page type the topic map's
  model already assigned to each page. Code never infers it from the URL
  (AGENTS.md, "AI owns context"); pages without an assigned type are counted as
  "unassigned", and that count is reported.
- **Google updates:** one shared list of core-update dates, laid over the trends.
- **Pages that moved:** the 20 biggest losers and winners, comparing each page's
  last 90 days with its best 90 days, with their top queries then and now.
- **Concentration:** what share of clicks the top 10 pages bring; how many pages
  had no clicks in 12 months.
- **GA4:** landing pages with key events (leads), and sessions from AI referrers
  (ChatGPT, Perplexity, Gemini…).
- **AEO:** last month's observations, including the sentence the brand is named
  in, when it is named.
- **Page text:** the stored `AuditPage.contentText` of the pages in the pack
  (biggest losers and winners, lead pages, top earners), from the crawl inside
  the period. Judging quality is the analyst's job, not code's. Generic AI
  writing, stale facts, leaked internal wording, invented claims and
  "questions instead of answers" are things the model reads for, in the site's
  own language. Code does no word lists.
- **Last month:** the initiatives accepted last month, what was delivered, and
  their numbers since.

## 2. Analyst run (one model run, bounded)

A strong model gets the pack, the site brief, the business knowledge (including
editorial rules) and a small set of read-only tools:

- fetch one of our pages;
- fetch a SERP or a competitor page (capped, from the existing DataForSEO budget
  and `competitor-page-gap` cache);
- slice GSC or GA4 further (page × query, country, device).

It has a fixed budget, for example 40 tool calls and N paid SERP calls, and
writes a review with a fixed shape:

- **Diagnosis:** what happened this month and over the year, and why. Is it us,
  Google, or demand? Every claim cites a number from the pack.
- **Initiatives (3–5):** each has an outcome ("recover the safety post's
  position 1–3 for 'is Puerto Aventuras safe'"), the pages involved, the evidence,
  why this one comes first, what "done" looks like, a success measure and a
  review date, and a size.
- **Not now:** what it considered and rejected, and why (for example "don't chase
  'hospital near me': informational, no business fit").
- **Last month's verdict:** did the accepted initiatives move their measure?

Code checks the shape and that every cited number exists in the pack. A review
that fails the check is stored as failed, not published to the owner.

## 3. Owner accepts, agent executes

- The review's diagnosis appears at the top of the board. Its initiatives sit
  beneath it, each with its attached cards.
- Each initiative has Accept, Park or Reject. This is the existing
  propose → accept rule. Accepting an initiative accepts its attached cards as
  part of the same task, so the owner doesn't have to accept them one by one.
- A standalone card is still accepted on its own, as today.
- An accepted initiative becomes an agent task through the existing `agent-tasks`
  runner. The task first writes its plan (as the Puerto Aventuras recovery plan
  was written), the owner approves it, then the task builds, previews, and
  publishes after confirmation.
- Every task carries the site's **editorial rules** from business knowledge.
  Shared defaults every site gets:
  - give answers, not homework; the site supplies the facts, the visitor their
    preferences;
  - no doubt-creating language; where something can't be confirmed, offer the
    service instead;
  - figures only from trusted sources; no numbers aggregated from catalog data
    that hasn't been released.

  The owner's own rulings are added through the normal knowledge acceptance flow.

## 4. Measure, then repeat

Next month's pack includes each accepted initiative's measure since delivery, and
the analyst writes its verdict first. That is the loop the hand process had and
the board never closed.

## Not doing

- No new lane and no new scoring model. Detectors keep running unchanged; the only
  change is that a card can belong to an initiative.
- No automatic publishing. The owner accepts the initiative and approves the
  task's plan.
- No change to the weekly no-DataForSEO rule. The analyst's paid calls come out
  of the monthly bundle budget, with a cap and a receipt.
- No per-site rules, URL-pattern segments or word lists in code.

## Order

1. The data pack (§1), rendered as a readable monthly report. It is useful on its
   own: the owner sees the trends the board hides.
2. The analyst run (§2), producing reviews that the owner reads but can't accept
   yet.
3. Accept → agent task (§3), with editorial rules.
4. Measurement and verdict (§4).

## How we know it works

**Blind replay on Susi.** Run the pack and the analyst on data as of 2026-12-17,
without access to the December session or its reports. Most of the live site was
rewritten after that date, so in replay "fetch one of our pages" reads the
latest stored crawl on or before 2026-12-17, never the live page. The replay is
read-only: the review is written to a file, not to the tenant's board. It passes
if, unaided, it:

- says posts fell on the Mar and Nov core-update dates, that listings grew, and
  that the migration is not the cause;
- proposes rewriting the top-earning posts with first-hand expertise, and pruning
  and merging the zero-click archive;
- names the Puerto Aventuras safety post and the $100K beachfront post as lost
  winners to recover;
- flags the AI writing marks, stale years and leaked wording;
- keeps the GA4 lead pages safe and rejects "hospital near me";
- does all of this in 3–5 initiatives, and places every open card: attached to
  an initiative, kept as maintenance, or closed with a reason. For example, the
  November "extend the safety guide" card attaches to the Puerto Aventuras
  recovery, and the hospitals card is closed.

Then run it on one other active site, and have a person judge whether the review
is something they would act on.
