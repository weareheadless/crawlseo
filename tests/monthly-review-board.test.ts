import { describe, expect, it, vi } from "vitest";

import { loadMonthlyReviewBoard } from "@/lib/reports/monthly-review-board";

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

function makeDb(options: { review?: Row | null; closedRows?: Row[] } = {}) {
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
        const ids: string[] = args.where?.id?.in ?? [];
        const status = args.where?.status;
        return (options.closedRows ?? []).filter(
          (row) => ids.includes(row.id) && (status ? row.status === status : true)
        );
      }),
    },
  };
  // The tests that mutate the document only exist for the non-null fixture; the
  // empty-board test passes a null and never destructures this.
  return { db, review: review as Row };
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
    });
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
});
