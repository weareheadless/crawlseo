import { describe, expect, it, vi } from "vitest";

import { loadMonthlyReviewBoard } from "@/lib/reports/monthly-review-board";
import { buildMonthlyInterventionDecision } from "@/lib/reports/monthly-intervention-store";
import type { MonthlyIntervention } from "@/lib/reports/monthly-interventions";

const PROJECT = "proj-1";
const SITE = "site-1";

// Stored payloads are read loosely in these fixtures: the shapes are built
// dynamically, and every field the test depends on is asserted by name.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

function initiative(overrides: Row = {}): Row {
  return {
    id: "init-1",
    key: "recover-commercial-pages",
    title: "Recover the commercial pages",
    outcome: "Each buying page answers its own query.",
    pages: ["/guides/puerto-aventuras"],
    evidence: [],
    priority: "high",
    doneWhen: "The guide answers the query in its first two paragraphs.",
    successMeasure: "Non-brand clicks to the guide rise.",
    reviewDate: new Date("2027-01-15T00:00:00Z"),
    size: "medium",
    decision: "pending",
    decidedAt: null,
    decidedBy: null,
    decisionReason: null,
    agentTaskId: null,
    ...overrides,
  };
}

function makeDb(
  options: { review?: Row | null; closedRows?: Row[]; monthlyCards?: Row[]; supportingCards?: Row[] } = {}
) {
  const review =
    options.review === null
      ? null
      : options.review ?? {
          id: "review-1",
          cutoff: new Date("2026-12-17T00:00:00Z"),
          periodStart: new Date("2026-11-01T00:00:00Z"),
          periodEnd: new Date("2026-11-30T00:00:00Z"),
          review: {
            diagnosis: { summary: "The site ranks for the wrong intent.", claims: [] },
            not_now: [{ idea: "Spanish translations", reason: "Not before the pages convert." }],
            last_month_verdict: "The rewrite shipped; clicks moved in week three.",
            card_placements: [],
            initiatives: [{ key: "recover-commercial-pages" }],
          },
          initiatives: [initiative()],
        };
  const db: Row = {
    monthlySiteReview: { findFirst: vi.fn(async () => review) },
    monthlyInitiative: { findMany: vi.fn(async () => []) },
    opportunity: {
      findMany: vi.fn(async (args: Row) => {
        const ids: string[] | undefined = args.where?.id?.in;
        if (Array.isArray(ids)) {
          const pool = [...(options.closedRows ?? []), ...(options.supportingCards ?? [])];
          const status = args.where?.status;
          return pool.filter(
            (row) => ids.includes(row.id) && (status ? row.status === status : true)
          );
        }
        if (args.where?.detectedBy === "monthly-review") {
          return (options.monthlyCards ?? []).filter((row) => {
            const initiativeIds: string[] = args.where?.initiativeId?.in ?? [];
            return initiativeIds.length === 0 || initiativeIds.includes(row.initiativeId);
          });
        }
        return [];
      }),
    },
  };
  // The tests that mutate the document only exist for the non-null fixture; the
  // empty-board test passes a null and never destructures this.
  return { db, review: review as Row };
}

function intervention(overrides: Partial<MonthlyIntervention> = {}): MonthlyIntervention {
  return {
    initiative_key: "recover-commercial-pages",
    target_page: "/guides/puerto-aventuras",
    card_ids: ["card-support"],
    disposition: "implement",
    change: "Rewrite the opening to answer the safety question with a dated source.",
    question: undefined,
    title: "Rewrite the safety guide opening",
    type: "O1_winnable_rank",
    dimension: "content",
    evidence_class: "measured",
    rationale: {
      statement: "The page earned 5 clicks in the current window.",
      cite: "movers.losers[url=https://example.test/guides/puerto-aventuras].current_clicks",
      value: 5,
    },
    done_when: "The first screen answers the question and cites a dated source.",
    measure: "Clicks to /guides/puerto-aventuras from non-brand queries over 90 days.",
    baseline: {
      cite: "movers.losers[url=https://example.test/guides/puerto-aventuras].current_clicks",
      value: 5,
      window: "2026-09-18..2026-12-17",
    },
    missing_facts: [],
    ...overrides,
  };
}

describe("reading the monthly review as a board", () => {
  it("returns an empty board when the site has no valid review", async () => {
    const { db } = makeDb({ review: null });

    const board = await loadMonthlyReviewBoard(db as never, { siteId: SITE, projectId: PROJECT });

    expect(board).toEqual({
      reviewId: null,
      cutoff: null,
      periodStart: null,
      periodEnd: null,
      diagnosis: null,
      notNow: [],
      lastMonthVerdict: null,
      initiatives: [],
      closed: [],
      legacy: false,
    });
  });

  it("reads the diagnosis, the verdict and the not-now ideas from the stored document", async () => {
    const { db } = makeDb();

    const board = await loadMonthlyReviewBoard(db as never, { siteId: SITE, projectId: PROJECT });

    expect(board.reviewId).toBe("review-1");
    expect(board.diagnosis).toMatchObject({ summary: "The site ranks for the wrong intent." });
    expect(board.lastMonthVerdict).toBe("The rewrite shipped; clicks moved in week three.");
    expect(board.notNow).toEqual([
      { idea: "Spanish translations", reason: "Not before the pages convert." },
    ]);
    expect(board.initiatives).toHaveLength(1);
    expect(board.initiatives[0]).toMatchObject({
      key: "recover-commercial-pages",
      priority: "high",
      decision: "pending",
      legacy: true,
      interventions: [],
    });
    expect(board.legacy).toBe(true);
  });

  it("keeps the order the analysis chose, not the order the rows were written", async () => {
    const { db, review } = makeDb();
    review.initiatives = [
      initiative({ id: "init-b", key: "listing-truth", title: "Listing truth" }),
      initiative({ id: "init-a", key: "recover-commercial-pages" }),
      initiative({ id: "init-x", key: "not-in-the-document" }),
    ];
    review.review.initiatives = [
      { key: "recover-commercial-pages" },
      { key: "listing-truth" },
    ];

    const board = await loadMonthlyReviewBoard(db as never, { siteId: SITE, projectId: PROJECT });

    // An initiative the document does not name is not dropped; it sorts last.
    expect(board.initiatives.map((row) => row.key)).toEqual([
      "recover-commercial-pages",
      "listing-truth",
      "not-in-the-document",
    ]);
  });

  it("shows a closed card under Not now with the reason the review recorded", async () => {
    const { db, review } = makeDb({
      closedRows: [
        { id: "card-1", title: "Rewrite the About page", summary: "It says nothing measurable.", parkReason: null, status: "parked" },
        { id: "card-2", title: "Add a sitemap", summary: "The crawl found none.", parkReason: "The platform generates it.", status: "parked" },
      ],
    });
    review.review.card_placements = [
      { card_id: "card-1", placement: "closed", reason: "Not this quarter." },
      { card_id: "card-2", placement: "closed", reason: "Stale finding." },
      { card_id: "card-3", placement: "attached", reason: "Part of the buying-page initiative.", initiative_key: "recover-commercial-pages" },
    ];

    const board = await loadMonthlyReviewBoard(db as never, { siteId: SITE, projectId: PROJECT });

    expect(board.closed).toEqual([
      { id: "card-1", title: "Rewrite the About page", summary: "It says nothing measurable.", reason: "Not this quarter." },
      { id: "card-2", title: "Add a sitemap", summary: "The crawl found none.", reason: "The platform generates it." },
    ]);
  });

  it("does not show a closed card that came back as a live row", async () => {
    const { db, review } = makeDb({
      // The row is no longer parked: a later detector re-opened the same work.
      closedRows: [{ id: "card-1", title: "Rewrite the About page", summary: "", parkReason: null, status: "detected" }],
    });
    review.review.card_placements = [{ card_id: "card-1", placement: "closed", reason: "Not this quarter." }];

    const board = await loadMonthlyReviewBoard(db as never, { siteId: SITE, projectId: PROJECT });

    expect(board.closed).toEqual([]);
  });

  it("survives a stored document that is not the shape it expects", async () => {
    const { db, review } = makeDb();
    review.review = { diagnosis: "not an object", not_now: "nope", card_placements: [{ nope: true }] };

    const board = await loadMonthlyReviewBoard(db as never, { siteId: SITE, projectId: PROJECT });

    // The prose degrades to empty; the table rows still render, so a malformed
    // document cannot hide the initiatives the owner has to decide on.
    expect(board.diagnosis).toBeNull();
    expect(board.notNow).toEqual([]);
    expect(board.closed).toEqual([]);
    expect(board.initiatives).toHaveLength(1);
  });

  it("projects implement, investigate and monitor interventions per initiative with their supporting signals", async () => {
    const implement = intervention();
    const investigate = intervention({
      target_page: "/guides/puerto-aventuras#safety",
      card_ids: ["card-support-2"],
      disposition: "investigate",
      change: undefined,
      title: undefined,
      type: undefined,
      dimension: undefined,
      evidence_class: undefined,
      question: "Does the current copy still mention last year's prices?",
      rationale: {
        statement: "Impressions fell over the last month.",
        cite: "trends.site.14.impressions",
        value: 270,
      },
      done_when: "The current stored copy is checked for the stale price.",
      measure: "Days until the verification answer is recorded.",
      baseline: {
        cite: "trends.site.14.impressions",
        value: 270,
        window: "2026-11-01..2026-12-17",
      },
      missing_facts: ["current stored copy of the page"],
    });
    const monitor = intervention({
      target_page: "/guides/monitor-only",
      card_ids: [],
      disposition: "monitor",
      change: undefined,
      title: undefined,
      type: undefined,
      dimension: undefined,
      evidence_class: undefined,
      question: "Do clicks recover once the update is recrawled?",
      done_when: "A second 28-day window is available.",
      measure: "Clicks in the next window.",
      baseline: {
        cite: "trends.site.14.clicks",
        value: 21,
        window: "2026-11-01..2026-12-17",
      },
      missing_facts: [],
    });

    const { db, review } = makeDb({
      supportingCards: [
        { id: "card-support", title: "Old rank detector card", status: "parked" },
        { id: "card-support-2", title: "Freshness detector card", status: "detected" },
      ],
      monthlyCards: [
        {
          id: "opp-impl",
          initiativeId: "init-1",
          status: "detected",
          title: implement.title,
          recommendationDecision: buildMonthlyInterventionDecision({
            intervention: implement,
            targetUrl: "https://example.test/guides/puerto-aventuras",
            reviewId: "review-1",
            reviewCutoff: new Date("2026-12-17T00:00:00Z"),
            initiativeKey: "recover-commercial-pages",
          }),
        },
      ],
    });
    review.review.interventions = [implement, investigate, monitor];
    review.initiatives = [
      initiative({
        pages: ["/guides/puerto-aventuras", "/guides/puerto-aventuras#safety", "/guides/monitor-only"],
      }),
    ];

    const board = await loadMonthlyReviewBoard(db as never, { siteId: SITE, projectId: PROJECT });

    expect(board.legacy).toBe(false);
    const projected = board.initiatives[0]!;
    expect(projected.legacy).toBe(false);
    expect(projected.interventions).toHaveLength(3);

    expect(projected.interventions[0]).toMatchObject({
      initiativeKey: "recover-commercial-pages",
      targetPage: "/guides/puerto-aventuras",
      disposition: "implement",
      executable: true,
      cardIds: ["card-support"],
      change: implement.change,
      question: null,
      title: "Rewrite the safety guide opening",
      type: "O1_winnable_rank",
      opportunityId: "opp-impl",
      opportunityStatus: "detected",
      missingFacts: [],
      supportingSignals: [{ id: "card-support", title: "Old rank detector card", status: "parked" }],
    });
    expect(projected.interventions[0]!.rationale).toEqual(implement.rationale);
    expect(projected.interventions[0]!.baseline).toEqual(implement.baseline);

    expect(projected.interventions[1]).toMatchObject({
      targetPage: "/guides/puerto-aventuras#safety",
      disposition: "investigate",
      executable: false,
      change: null,
      title: null,
      question: "Does the current copy still mention last year's prices?",
      missingFacts: ["current stored copy of the page"],
      opportunityId: null,
      opportunityStatus: null,
      supportingSignals: [{ id: "card-support-2", title: "Freshness detector card", status: "detected" }],
    });
    expect(projected.interventions[1]!.baseline).toMatchObject({ window: "2026-11-01..2026-12-17", value: 270 });

    expect(projected.interventions[2]).toMatchObject({
      targetPage: "/guides/monitor-only",
      disposition: "monitor",
      executable: false,
      question: "Do clicks recover once the update is recrawled?",
      missingFacts: [],
      supportingSignals: [],
    });
  });

  it("projects each intervention's segment, SB7 element and money-page checklist score", async () => {
    const implement = intervention({
      segment_key: "families",
      sb7_element: "hero_clear",
      card_ids: [],
    });
    const investigate = intervention({
      target_page: "/guides/puerto-aventuras#safety",
      disposition: "investigate",
      change: undefined,
      title: undefined,
      type: undefined,
      dimension: undefined,
      evidence_class: undefined,
      segment_key: "families",
      sb7_element: "stakes",
      card_ids: [],
      question: "Does the copy still name what is at stake?",
    });
    const { db, review } = makeDb();
    review.review.interventions = [implement, investigate];
    review.review.money_page_checklist = [
      {
        page: "/guides/puerto-aventuras",
        score: 4,
        rows: [
          { element: "hero_clear", passed: true, note: "Clear hero." },
          { element: "internal_problem_named", passed: true, note: "Named." },
          { element: "empathy_and_proof", passed: true, note: "Proof present." },
          { element: "three_step_plan", passed: false, note: "No plan." },
          { element: "one_direct_cta", passed: true, note: "One CTA." },
          { element: "stakes", passed: false, note: "No stakes." },
          { element: "success", passed: false, note: "No success." },
        ],
      },
    ];

    const board = await loadMonthlyReviewBoard(db as never, { siteId: SITE, projectId: PROJECT });
    const projected = board.initiatives[0]!.interventions;
    expect(projected).toHaveLength(2);
    expect(projected[0]).toMatchObject({
      segmentKey: "families",
      sb7Element: "hero_clear",
      checklistScore: 4,
    });
    // The fragment is folded by the shared page identity, so the same page's
    // checklist score lands on the nested-target intervention.
    expect(projected[1]).toMatchObject({
      segmentKey: "families",
      sb7Element: "stakes",
      checklistScore: 4,
    });
  });

  it("keeps a legacy review's initiatives as history without inventing interventions", async () => {
    const { db } = makeDb();

    const board = await loadMonthlyReviewBoard(db as never, { siteId: SITE, projectId: PROJECT });

    expect(board.legacy).toBe(true);
    expect(board.initiatives[0]!.legacy).toBe(true);
    expect(board.initiatives[0]!.interventions).toEqual([]);
  });

  it("skips malformed intervention entries instead of failing the board", async () => {
    const { db, review } = makeDb();
    review.review.interventions = [
      null,
      { initiative_key: "recover-commercial-pages", disposition: "implement" },
      { initiative_key: "recover-commercial-pages", target_page: "/ok", disposition: "bogus" },
      intervention({ target_page: "/guides/puerto-aventuras", card_ids: ["card-support", "card-support"] }),
    ];

    const board = await loadMonthlyReviewBoard(db as never, { siteId: SITE, projectId: PROJECT });

    expect(board.legacy).toBe(false);
    expect(board.initiatives[0]!.interventions).toHaveLength(1);
    expect(board.initiatives[0]!.interventions[0]!.cardIds).toEqual(["card-support"]);
  });
});
