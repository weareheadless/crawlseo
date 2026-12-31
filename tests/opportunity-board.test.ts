import { describe, expect, it } from "vitest";

import { readOpportunityBoard, readPageQueries, readWorkBrief } from "@/lib/opportunities/board";

/**
 * The board an external executor reads.
 *
 * Two properties matter more than the field list:
 *
 * 1. **It does not depend on the HelloAda binding.** `listConnectorOpportunities` sits behind
 *    `requireConnectorSite`, which demands an active `ConnectorBinding` for a named executor.
 *    An MCP client is not that executor, so a board tied to the binding would go dark whenever
 *    the binding was transferred or suspended — a working product feature failing for a
 *    reason its user cannot see.
 * 2. **It keeps the product's own order.** Evidence class first, then score. A client that
 *    re-sorted by score alone would put a projection above a measurement, which is exactly
 *    the inversion the evidence class exists to prevent.
 */

function row(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: "op-1",
    title: "Close the gap on 'alex karp height'",
    summary: "The record ranks 68.",
    status: "accepted",
    type: "O2_striking_distance",
    dedupKey: "O2:https://example.test/alex-karp:STRIKING",
    evidenceClass: "measured",
    scoreValue: 53,
    scoreInputs: { worth: { targetPages: ["https://example.test/alex-karp"] } },
    recommendationDecision: { action: "Rewrite the record", successMeasure: "position 10" },
    firstDetectedAt: new Date("2026-11-20T00:00:00Z"),
    updatedAt: new Date("2026-11-25T00:00:00Z"),
    opportunityExecutions: [],
    ...over,
  };
}

function db(
  rows: unknown[],
  executions: unknown[] = [],
  site: unknown = { id: "site-1", domain: "example.test" },
  keyword: unknown = { groupBy: async () => [], findMany: async () => [] }
) {
  return {
    site: { findFirst: async () => site },
    opportunity: { findMany: async () => rows },
    opportunityExecution: { findMany: async () => executions },
    keyword,
  } as never;
}

const filters = { siteId: "site-1", limit: 10 };

describe("the board orders by evidence, then score", () => {
  it("puts a measurement above a larger projection", async () => {
    // The inversion the class exists to prevent: a hub for a page that does not exist scoring
    // 90 must not outrank a measured win at 12.
    const projection = row({ id: "op-2", evidenceClass: "estimated", scoreValue: 90, title: "hub" });
    const measured = row({ id: "op-1", evidenceClass: "measured", scoreValue: 12 });
    const board = await readOpportunityBoard(db([projection, measured]), "p1", filters);
    expect(board.opportunities.map((o) => o.id)).toEqual(["op-1", "op-2"]);
  });

  it("orders within a class by score, then oldest first", async () => {
    const board = await readOpportunityBoard(
      db([
        row({ id: "a", scoreValue: 10, firstDetectedAt: new Date("2026-11-22T00:00:00Z") }),
        row({ id: "b", scoreValue: 40 }),
        row({ id: "c", scoreValue: 10, firstDetectedAt: new Date("2026-11-19T00:00:00Z") }),
      ]),
      "p1",
      filters
    );
    // b wins on score; between the two 10s the older one comes first.
    expect(board.opportunities.map((o) => o.id)).toEqual(["b", "c", "a"]);
  });

  it("sorts extra rows (monthly initiatives) in the same evidence-then-score order", async () => {
    const extra = [
      row({ id: "initiative-high", type: "monthly_initiative", status: "detected", score: 90, evidenceClass: "measured" }),
      row({ id: "initiative-low", type: "monthly_initiative", status: "detected", score: 20, evidenceClass: "measured" }),
    ];
    const board = await readOpportunityBoard(
      db([
        row({ id: "card-high", scoreValue: 81, evidenceClass: "measured" }),
        row({ id: "card-low", scoreValue: 5, evidenceClass: "measured" }),
      ]),
      "p1",
      { ...filters, extraRows: extra as never }
    );
    expect(board.opportunities.map((o) => o.id)).toEqual(["initiative-high", "card-high", "initiative-low", "card-low"]);
  });
});

describe("the board carries what a client needs to act", () => {
  it("gives the page and queries rather than a title to parse", async () => {
    // `Duplicate title on https://…` cannot be split reliably, and splitting it is the
    // deterministic guessing this codebase refuses.
    const board = await readOpportunityBoard(
      db([
        row({
          title: "Duplicate title on https://example.test/x",
          dedupKey: "O7:https://example.test/x:DUPLICATE_TITLE",
          // No `targetPages`: the crawl detector's identity *is* the URL, so the anchor falls
          // through to the dedup key. With targetPages present that wins, which is correct —
          // the score was computed against those pages.
          scoreInputs: {},
        }),
      ]),
      "p1",
      filters
    );
    expect(board.opportunities[0].pageUrl).toBe("https://example.test/x");
  });

  it("carries the measured query behind a row, so 'Measured' is not just a label", async () => {
    const keyword = {
      groupBy: async () => [
        { page: "https://example.test/alex-karp", query: "alex karp height", _sum: { clicks: 12, impressions: 390 } },
        { page: "https://example.test/alex-karp", query: "alex karp net worth", _sum: { clicks: 1, impressions: 90 } },
        { page: "https://example.test/jeffrey-yass", query: "jeff yass", _sum: { clicks: 4, impressions: 14800 } },
      ],
      findMany: async () => [
        { page: "https://example.test/alex-karp", query: "alex karp height", impressions: 390, position: 29 },
        { page: "https://example.test/jeffrey-yass", query: "jeff yass", impressions: 14800, position: 87 },
      ],
    };
    const board = await readOpportunityBoard(
      db(
        [
          row({ id: "a", pageUrl: "https://example.test/alex-karp", scoreInputs: {} }),
          row({
            id: "b",
            pageUrl: "https://example.test/jeffrey-yass",
            dedupKey: "O2:https://example.test/jeffrey-yass:STRIKING",
            scoreInputs: {},
          }),
        ],
        [],
        undefined,
        keyword
      ),
      "p1",
      filters
    );
    const byId = new Map(board.opportunities.map((o) => [o.id, o]));
    expect(byId.get("a")?.evidence).toEqual({
      query: "alex karp height",
      impressions: 390,
      clicks: 12,
      position: 29,
      windowDays: 28,
    });
    expect(byId.get("b")?.evidence?.query).toBe("jeff yass");
  });

  it("says nothing measured rather than inventing a query", async () => {
    const board = await readOpportunityBoard(db([row({ id: "a", pageUrl: null, scoreInputs: {} })]), "p1", filters);
    expect(board.opportunities[0].evidence).toBeNull();
  });

  it("attaches delivery history so 'done' is checkable", async () => {
    const board = await readOpportunityBoard(
      db([row({ id: "op-1" })], [
        {
          id: "e1",
          opportunityId: "op-1",
          executorKind: "external_agent",
          executorId: "mcp:claude-code",
          workKind: "code_change",
          commitSha: "abc1234",
          pullRequestUrl: null,
          deployedUrl: null,
          note: "Rewrote it.",
          resultingStatus: "delivered",
          createdAt: new Date("2026-11-25T10:00:00Z"),
        },
      ]),
      "p1",
      filters
    );
    expect(board.opportunities[0].executions[0].executorId).toBe("mcp:claude-code");
    expect(board.opportunities[0].executions[0].note).toBe("Rewrote it.");
  });

  it("counts the whole project, not just the page", async () => {
    // A client shows "13 to decide / 138 parked" from one call; a count of the filtered page
    // would be a different, useless number.
    const board = await readOpportunityBoard(
      db([row({ id: "a", status: "detected" }), row({ id: "b", status: "parked" }), row({ id: "c", status: "parked" })]),
      "p1",
      { siteId: "site-1", status: "detected", limit: 1 }
    );
    expect(board.counts.total).toBe(3);
    expect(board.counts.byStatus).toEqual({ detected: 1, parked: 2 });
    expect(board.matched).toBe(1);
    expect(board.opportunities).toHaveLength(1);
  });

  it("keeps a projection out of the ready list, and says how many there are", async () => {
    // Ready is a contract check over the whole project, not a status filter: a row whose
    // recommendation never named an action is not something a person can decide on.
    const board = await readOpportunityBoard(
      db([
        row({ id: "projection", evidenceClass: "estimated", scoreValue: 90, recommendationDecision: {} }),
        row({ id: "measured", evidenceClass: "measured", scoreValue: 12 }),
      ]),
      "p1",
      { siteId: "site-1", ready: true, limit: 10 }
    );
    expect(board.opportunities.map((o) => o.id)).toEqual(["measured"]);
    expect(board.counts.ready).toBe(1);
    expect(board.counts.total).toBe(2);
    expect(board.matched).toBe(1);
  });

  it("narrows by one detector's kind without leaving the board's order", async () => {
    const board = await readOpportunityBoard(
      db([
        row({ id: "gap", type: "O3_content_gap", scoreValue: 5 }),
        row({ id: "tech", type: "O7_technical_defect", scoreValue: 90 }),
      ]),
      "p1",
      { siteId: "site-1", type: "O3_content_gap", limit: 10 }
    );
    expect(board.opportunities.map((o) => o.id)).toEqual(["gap"]);
    expect(board.counts.byType).toEqual({ O3_content_gap: 1, O7_technical_defect: 1 });
  });

  it("pages without repeating a row", async () => {
    const rows = [row({ id: "a", scoreValue: 30 }), row({ id: "b", scoreValue: 20 }), row({ id: "c", scoreValue: 10 })];
    const first = await readOpportunityBoard(db(rows), "p1", { siteId: "site-1", limit: 2 });
    expect(first.opportunities.map((o) => o.id)).toEqual(["a", "b"]);
    expect(first.nextCursor).toBe("b");

    const second = await readOpportunityBoard(db(rows), "p1", { siteId: "site-1", limit: 2, cursor: "b" });
    expect(second.opportunities.map((o) => o.id)).toEqual(["c"]);
    expect(second.nextCursor).toBeNull();
  });

  it("refuses a site that is not this project's", async () => {
    const board = readOpportunityBoard(db([], [], null), "p1", filters);
    await expect(board).rejects.toThrow(/site not found/i);
  });
});

describe("the work brief reads the recommendation, not the prose", () => {
  it("gives the action and how success is measured", async () => {
    const brief = await readWorkBrief(
      {
        opportunity: {
          findFirst: async () => ({
            ...row(),
            scoreInputs: { worth: { targetPages: ["https://example.test/alex-karp"], successMeasure: "position 10" } },
            recommendationDecision: { action: "Rewrite the record around the query", successMeasure: "reach position 10" },
          }),
        },
        opportunityExecution: { findMany: async () => [] },
        // The brief now reads the page's measured queries, so a site and the keyword store
        // are part of its dependency. Empty here: these tests are about the decision text.
        site: { findFirst: async () => ({ id: "site-1" }) },
        keyword: { findMany: async () => [] },
      } as never,
      "p1",
      "site-1",
      "op-1"
    );
    expect(brief.action).toBe("Rewrite the record around the query");
    expect(brief.successMeasure).toBe("reach position 10");
    expect(brief.targetPages).toEqual(["https://example.test/alex-karp"]);
  });

  it("says it does not know rather than inventing an action", async () => {
    // A row predating the decision contract has no action. A brief that guessed one would
    // send an executor to change something nobody asked for.
    const brief = await readWorkBrief(
      {
        opportunity: {
          findFirst: async () => ({ ...row(), recommendationDecision: null, scoreInputs: {} }),
        },
        opportunityExecution: { findMany: async () => [] },
        // The brief now reads the page's measured queries, so a site and the keyword store
        // are part of its dependency. Empty here: these tests are about the decision text.
        site: { findFirst: async () => ({ id: "site-1" }) },
        keyword: { findMany: async () => [] },
      } as never,
      "p1",
      "site-1",
      "op-1"
    );
    expect(brief.action).toBeNull();
    expect(brief.successMeasure).toBeNull();
  });
});

describe("a brief names the queries the page is actually seen for", () => {
  /**
   * The defect this closes: a brief said "strengthen the page for its head terms" and listed
   * no terms, so the executor had to guess or redo the research. The queries were a stored
   * fact all along — Search Console recorded each against this page.
   */
  const PAGE = "https://example.test/playa-condos";

  function keywordDb(rows: Array<{ query: string; clicks: number; impressions: number; position: number }>) {
    return { keyword: { findMany: async () => rows } } as never;
  }

  it("returns the page's queries, heaviest first", async () => {
    const { queries } = await readPageQueries(
      keywordDb([
        { query: "small term", clicks: 0, impressions: 5, position: 40 },
        { query: "head term", clicks: 0, impressions: 500, position: 25 },
      ]),
      "site-1",
      PAGE
    );
    expect(queries.map((q) => q.query)).toEqual(["head term", "small term"]);
    expect(queries[0].impressions).toBe(500);
  });

  it("weights position by impressions rather than averaging", async () => {
    // Seen once at 80 and once at 3 is not "position 41.5"; it is a term that is nearly
    // there, and reporting it as hopeless would bury a winnable query.
    const { queries } = await readPageQueries(
      keywordDb([
        { query: "winnable", clicks: 0, impressions: 100, position: 3 },
        { query: "winnable", clicks: 0, impressions: 1, position: 80 },
      ]),
      "site-1",
      PAGE
    );
    expect(queries[0].position).toBeCloseTo(3.76, 1);
  });

  it("says a page has no queries yet instead of inventing them", async () => {
    // A proposal has no URL, so there is nothing measured. Listing guessed queries would be
    // the semantic inference this codebase refuses.
    const { queries, totalQueries } = await readPageQueries(keywordDb([]), "site-1", null);
    expect(queries).toEqual([]);
    expect(totalQueries).toBe(0);
  });

  it("reports the full count when the display list is shorter", async () => {
    const many = Array.from({ length: 40 }, (_, index) => ({
      query: `q${index}`, clicks: 0, impressions: 100 - index, position: 20,
    }));
    const { queries, totalQueries } = await readPageQueries(keywordDb(many), "site-1", PAGE);
    expect(queries).toHaveLength(25);
    expect(totalQueries).toBe(40);
  });
});
