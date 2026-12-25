import { describe, expect, it } from "vitest";

import {
  buildAcceptedPlanQueue,
  buildPlanBoard,
  MONTHLY_FOCUS_MAX_JOBS,
  PLAN_HOLE_STEP,
  PLAN_LADDER,
  planStepForHole,
  selectThisMonthJobs,
} from "@/lib/plan/board";
import type {
  PlanCardView,
  PlanItemView,
  PlanReadResult,
} from "@/lib/plan/types";

function item(overrides: Partial<PlanItemView> & { key: string }): PlanItemView {
  const jobSlug = overrides.jobSlug ?? (overrides.key.includes(":job:") ? overrides.key.split(":job:")[1]! : null);
  return {
    id: `id-${overrides.key}`,
    hole: "not_ranking",
    source: "hole",
    segment: "alpha",
    segmentName: "Alpha",
    role: "offer",
    targetUrl: null,
    newPage: false,
    jobSlug,
    pages: [],
    measure: "not_ranking_pages",
    measureLabel: "Not-ranking pages",
    baseline: { value: 2, window: { start: "2026-12-24", end: "2026-12-24" }, source: "crawl:c1" },
    currentValue: 2,
    doneWhen: "0 not-ranking pages",
    status: "proposed",
    decidedBy: null,
    decidedAt: null,
    demand: { value: 100, label: "measured", source: "search_console" },
    urgency: 0,
    createdAt: "2026-12-24T00:00:00.000Z",
    updatedAt: "2026-12-24T00:00:00.000Z",
    ...overrides,
  };
}

function card(overrides: Partial<PlanCardView> & { id: string }): PlanCardView {
  return {
    title: "A card",
    type: "O3_content_gap",
    status: "detected",
    placement: "job",
    state: "attached",
    jobSlug: "job-a",
    segment: "alpha",
    targetUrl: "https://example.test/a",
    targetPath: "/a",
    actionKind: "update",
    duplicateOf: null,
    mergedCardIds: [],
    flags: [],
    expiresAt: null,
    reasons: ["target page is owned by job job-a"],
    ...overrides,
  };
}

function plan(overrides: Partial<PlanReadResult> = {}): PlanReadResult {
  return {
    reason: null,
    reasonCode: null,
    items: [],
    plan: [],
    outside: [],
    cards: [],
    slots: [],
    linkCoverage: { pagesWithSegments: 10, complete: 8, linksNotStored: 1, linksOutsideCrawl: 1 },
    storySegments: [
      { key: "alpha", name: "Alpha buyers" },
      { key: "beta", name: "Beta buyers" },
    ],
    jobs: [
      { slug: "job-a", name: "Job A", statement: "I want A", stage: "buy", page: "/a", segments: ["alpha"] },
      { slug: "job-b", name: "Job B", statement: "I want B", stage: "buy", page: "/b", segments: ["alpha"] },
      { slug: "job-c", name: "Job C", statement: "I want C", stage: "buy", page: "/c", segments: ["beta"] },
    ],
    meta: {
      hasSearchConsole: true,
      current28: { start: "2026-11-25", end: "2026-12-22" },
      previous28: null,
      evidence90: null,
      crawlId: "crawl-1",
      crawlDate: "2026-12-24",
    },
    generatedAt: "2026-12-24T00:00:00.000Z",
    ...overrides,
  };
}

describe("board ladder and order", () => {
  it("maps every existing hole onto the fixed ladder", () => {
    expect(PLAN_HOLE_STEP).toEqual({
      unlinked_product: "findable",
      missing_page: "exists",
      wrong_audience: "right_audience",
      no_next_step: "leads_to_offer",
      not_ranking: "ranks",
    });
    expect(planStepForHole("unlinked_product")).toBe("findable");
    expect(planStepForHole("missing_page")).toBe("exists");
    expect(planStepForHole("wrong_audience")).toBe("right_audience");
    expect(planStepForHole("no_next_step")).toBe("leads_to_offer");
    expect(planStepForHole("not_ranking")).toBe("ranks");
    expect(planStepForHole("off_story")).toBeNull();
    for (const step of Object.values(PLAN_LADDER)) {
      expect(step.actionType).toMatch(/^[a-z_]+$/);
      expect(step.ownerAction.length).toBeGreaterThan(10);
    }
  });

  it("keeps board order equal to plan order and never re-ranks by demand", () => {
    // Plan order: job-b (higher demand second), segment missing page, job-a.
    // The board must preserve exactly that order even though job-a has lower
    // demand, and jobs with two items must appear at their first plan position.
    const items = [
      item({ key: "not_ranking:job:job-b", jobSlug: "job-b", demand: { value: 999, label: "measured", source: "search_console" } }),
      item({ key: "missing_page:segment:alpha", hole: "missing_page", segment: "alpha", jobSlug: null, newPage: true, demand: { value: 500, label: "measured", source: "search_console" } }),
      item({ key: "not_ranking:job:job-a", jobSlug: "job-a", demand: { value: 1, label: "measured", source: "search_console" } }),
      item({ key: "unlinked_product:job:job-a", hole: "unlinked_product", jobSlug: "job-a", demand: { value: 1, label: "measured", source: "search_console" } }),
    ];
    const board = buildPlanBoard(plan({ items, plan: items }));
    const expectedOrder: string[] = [];
    for (const entry of items) {
      const key = entry.key.startsWith("missing_page:segment:") ? "segment:alpha" : `job:${entry.jobSlug}`;
      if (!expectedOrder.includes(key)) expectedOrder.push(key);
    }
    expect(board.cards.map((entry) => entry.key)).toEqual(expectedOrder);
    expect(board.cards.map((entry) => entry.key)).toEqual([
      "job:job-b",
      "segment:alpha",
      "job:job-a",
    ]);
    // The plan's own item order inside a card is preserved.
    const jobA = board.cards.find((entry) => entry.key === "job:job-a")!;
    expect(jobA.items.map((entry) => entry.key)).toEqual([
      "not_ranking:job:job-a",
      "unlinked_product:job:job-a",
    ]);
    // The active step is the first unfinished rung, later steps are folded.
    expect(jobA.activeStep?.key).toBe("findable");
    expect(jobA.otherSteps.map((step) => step.key)).toEqual(["ranks"]);
  });

  it("shows only the first unfinished ladder step, collapsing later steps under the card", () => {
    const items = [
      item({ key: "not_ranking:job:job-a", jobSlug: "job-a", status: "proposed" }),
      item({ key: "no_next_step:job:job-a", hole: "no_next_step", jobSlug: "job-a", status: "done" }),
      item({ key: "unlinked_product:job:job-a", hole: "unlinked_product", jobSlug: "job-a", status: "dismissed" }),
    ];
    const board = buildPlanBoard(plan({ items, plan: items }));
    const job = board.cards.find((entry) => entry.key === "job:job-a")!;
    // findable is dismissed (not open), leads_to_offer is done, ranks is open.
    expect(job.activeStep?.key).toBe("ranks");
    expect(job.otherSteps.map((step) => step.key)).toEqual(["findable", "leads_to_offer"]);
    expect(job.open).toBe(true);

    const accepted = item({ key: "not_ranking:job:job-b", jobSlug: "job-b", status: "accepted" });
    const missing = item({ key: "missing_page:job:job-b", hole: "missing_page", jobSlug: "job-b", newPage: true, status: "proposed" });
    const board2 = buildPlanBoard(plan({ items: [accepted, missing], plan: [accepted, missing] }));
    const jobB = board2.cards.find((entry) => entry.key === "job:job-b")!;
    expect(jobB.activeStep?.key).toBe("exists");
    expect(jobB.otherSteps.map((step) => step.key)).toEqual(["ranks"]);
  });

  it("picks This month as the first 3-5 open jobs in board order and folds the rest", () => {
    const items = [
      item({ key: "not_ranking:job:done-first", jobSlug: "done-first", status: "done" }),
      ...["one", "two", "three", "four", "five", "six"].map((slug) =>
        item({ key: `not_ranking:job:${slug}`, jobSlug: slug })
      ),
    ];
    const board = buildPlanBoard(plan({ items, plan: items }));
    expect(board.thisMonth).toHaveLength(MONTHLY_FOCUS_MAX_JOBS);
    expect(board.thisMonth.map((entry) => entry.jobSlug)).toEqual(["one", "two", "three", "four", "five"]);
    expect(board.rest.map((entry) => entry.jobSlug)).toEqual(["six"]);
    expect(board.finished.map((entry) => entry.jobSlug)).toEqual(["done-first"]);
    for (const picked of board.thisMonth) {
      expect(picked.thisMonthWhy).toContain("first open jobs in plan order");
      expect(picked.thisMonthWhy).toContain("monthly review");
    }
    // Selection is a pure slice of board order, never a re-rank.
    expect(selectThisMonthJobs(board.cards).map((entry) => entry.jobSlug)).toEqual(
      board.thisMonth.map((entry) => entry.jobSlug)
    );
  });

  it("places Opportunity cards under their job, folds duplicates and shows flags and outside work folded", () => {
    const items = [
      item({ key: "not_ranking:job:job-a", jobSlug: "job-a" }),
      item({
        key: "off_story:https://example.test/hospitals",
        hole: "off_story",
        segment: null,
        segmentName: null,
        targetUrl: "https://example.test/hospitals",
        jobSlug: null,
        pages: [{ url: "https://example.test/hospitals", path: "/hospitals", status: "off_story", reason: "Travellers looking for a hospital." }],
      }),
    ];
    const cards = [
      card({ id: "keeper", title: "Rewrite A", mergedCardIds: ["dup-1", "dup-2"], flags: ["no longer reproduced"] }),
      card({ id: "dup-1", title: "Rewrite A again", state: "duplicate", duplicateOf: "keeper" }),
      card({ id: "dup-2", title: "Rewrite A third", state: "duplicate", duplicateOf: "keeper", flags: ["expired"] }),
      card({ id: "job-b-card", jobSlug: "job-b", status: "accepted", mergedCardIds: ["dup-b"] }),
      card({ id: "dup-b", jobSlug: "job-b", state: "duplicate", duplicateOf: "job-b-card" }),
      card({
        id: "outside-keeper",
        jobSlug: null,
        segment: null,
        placement: "outside",
        state: "outside",
        targetPath: "/rentals",
        reasons: ["target page is off story: rental searches serve no segment"],
      }),
      card({ id: "outside-dup", jobSlug: null, segment: null, placement: "outside", state: "duplicate", duplicateOf: "outside-keeper", targetPath: "/rentals" }),
      card({ id: "dropped", title: null, placement: "dropped", state: "dropped", jobSlug: null, segment: null }),
    ];
    const board = buildPlanBoard(plan({ items, plan: [items[0]!], outside: [items[1]!], cards }));

    const jobA = board.cards.find((entry) => entry.key === "job:job-a")!;
    expect(jobA.opportunities).toHaveLength(1);
    expect(jobA.opportunities[0]!.keeper.id).toBe("keeper");
    expect(jobA.opportunities[0]!.keeper.flags).toEqual(["no longer reproduced"]);
    expect(jobA.opportunities[0]!.duplicates.map((entry) => entry.id)).toEqual(["dup-1", "dup-2"]);
    expect(jobA.opportunities[0]!.duplicates[1]!.flags).toEqual(["expired"]);
    // No duplicate or dropped card is shown as a survivor anywhere.
    expect(board.cards.flatMap((entry) => entry.opportunities.map((group) => group.keeper.id))).not.toContain("dup-1");
    expect(board.cards.flatMap((entry) => entry.opportunities.map((group) => group.keeper.id))).not.toContain("dropped");

    // A job with only an attached card still gets a card, with no active step.
    const jobB = board.cards.find((entry) => entry.key === "job:job-b")!;
    expect(jobB.activeStep).toBeNull();
    expect(jobB.opportunities[0]!.keeper.id).toBe("job-b-card");
    expect(jobB.opportunities[0]!.duplicates.map((entry) => entry.id)).toEqual(["dup-b"]);
    expect(jobB.opportunities[0]!.keeper.status).toBe("accepted");

    expect(board.outside.map((entry) => entry.key)).toEqual(["off_story:https://example.test/hospitals"]);
    expect(board.outside[0]!.pages[0]!.reason).toBe("Travellers looking for a hospital.");
    expect(board.outsideCards).toHaveLength(1);
    expect(board.outsideCards[0]!.keeper.id).toBe("outside-keeper");
    expect(board.outsideCards[0]!.duplicates.map((entry) => entry.id)).toEqual(["outside-dup"]);
  });

  it("shows the no-story prompt when the story is not trusted", () => {
    const board = buildPlanBoard(
      plan({
        reasonCode: "no_trusted_story",
        reason: "No trusted story: the owner has not accepted a story in Settings, so no plan is proposed",
      })
    );
    expect(board.reasonCode).toBe("no_trusted_story");
    expect(board.cards).toEqual([]);
    expect(board.thisMonth).toEqual([]);
  });
});

describe("agent queue", () => {
  it("lists only accepted cards in board order with action type, target and done check", () => {
    const items = [
      item({ id: "item-b-rank", key: "not_ranking:job:job-b", jobSlug: "job-b", status: "accepted", decidedBy: "Alice", decidedAt: "2026-12-24T10:00:00.000Z" }),
      item({ id: "item-a-find", key: "unlinked_product:job:job-a", hole: "unlinked_product", jobSlug: "job-a", status: "accepted", decidedBy: "Alice", decidedAt: "2026-12-24T10:00:00.000Z", pages: [{ url: "https://example.test/a", path: "/a", job: "job-a" }] }),
      item({ id: "item-a-rank", key: "not_ranking:job:job-a", jobSlug: "job-a", status: "accepted" }),
      item({ id: "item-a-proposed", key: "no_next_step:job:job-a", hole: "no_next_step", jobSlug: "job-a", status: "proposed" }),
      item({ id: "item-c-missing", key: "missing_page:segment:alpha", hole: "missing_page", segment: "alpha", jobSlug: null, newPage: true, status: "accepted", doneWhen: "at least 1 offer page serves the segment" }),
      item({ id: "item-d-proposed", key: "not_ranking:job:job-d", jobSlug: "job-d", status: "proposed" }),
    ];
    const board = buildPlanBoard(plan({ items, plan: items }));
    const queue = buildAcceptedPlanQueue(board);
    // Board order: job-b, job-a, segment alpha, job-d. Only accepted active steps.
    expect(queue.entries.map((entry) => entry.cardKey)).toEqual([
      "job:job-b",
      "job:job-a",
      "segment:alpha",
    ]);
    expect(queue.entries.map((entry) => entry.order)).toEqual([0, 1, 2]);
    const first = queue.entries[0]!;
    expect(first).toMatchObject({
      cardKey: "job:job-b",
      jobSlug: "job-b",
      step: "ranks",
      actionType: "improve_ranking",
      status: "accepted",
      acceptedBy: "Alice",
    });
    expect(first.target).toEqual({
      planItemKey: "not_ranking:job:job-b",
      jobSlug: "job-b",
      targetUrl: null,
      newPage: false,
      pagePaths: [],
    });
    expect(first.doneCheck).toMatchObject({
      measure: "not_ranking_pages",
      doneWhen: "0 not-ranking pages",
      currentValue: 2,
      baseline: { value: 2, source: "crawl:c1" },
    });
    expect(first.doneCheck.plain).toContain("Done when none of these pages are left as ranking problems");
    expect(first.doneCheck.plain).toContain("Now: 2; when added: 2");
    const second = queue.entries[1]!;
    expect(second.step).toBe("findable");
    expect(second.actionType).toBe("make_findable");
    expect(second.target.pagePaths).toEqual(["/a"]);
    // A collapsed later accepted step on the same card is not in the queue.
    expect(queue.entries.some((entry) => entry.target.planItemKey === "not_ranking:job:job-a")).toBe(false);
    expect(queue.entries[2]!.step).toBe("exists");
    expect(queue.entries[2]!.actionType).toBe("create_page");
    // Proposed-only cards are excluded.
    expect(queue.entries.some((entry) => entry.cardKey === "job:job-d")).toBe(false);
  });
});
