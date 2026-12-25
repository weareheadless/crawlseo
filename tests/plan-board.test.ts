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
    summary: null,
    type: "O3_content_gap",
    status: "detected",
    placement: "job",
    state: "attached",
    jobSlug: "job-a",
    segment: "alpha",
    targetUrl: "https://example.test/a",
    targetPath: "/a",
    actionKind: "update",
    step: "ranks",
    question: null,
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
      { slug: "job-a", name: "Job A", statement: "I want A", stage: "buy", page: "/a", pageTitle: "A page", segments: ["alpha"] },
      { slug: "job-b", name: "Job B", statement: "I want B", stage: "buy", page: "/b", pageTitle: "B page", segments: ["alpha"] },
      { slug: "job-c", name: "Job C", statement: "I want C", stage: "buy", page: "/c", pageTitle: "C page", segments: ["beta"] },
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
  it("maps every existing hole onto the fixed ladder and names who prepares each step", () => {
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
    expect(PLAN_LADDER.findable.lane).toBe("site_agent");
    expect(PLAN_LADDER.leads_to_offer.lane).toBe("site_agent");
    expect(PLAN_LADDER.exists.lane).toBe("editorial");
    expect(PLAN_LADDER.right_audience.lane).toBe("editorial");
    expect(PLAN_LADDER.ranks.lane).toBe("editorial");
    for (const step of Object.values(PLAN_LADDER)) {
      expect(step.actionType).toMatch(/^[a-z_]+$/);
      expect(step.ownerAction.length).toBeGreaterThan(10);
      expect(step.who.length).toBeGreaterThan(10);
    }
  });

  it("keeps board order equal to plan order and never re-ranks by demand", () => {
    const items = [
      item({ key: "not_ranking:job:job-b", jobSlug: "job-b", demand: { value: 999, label: "measured", source: "search_console" } }),
      item({ key: "missing_page:segment:alpha", hole: "missing_page", segment: "alpha", jobSlug: null, newPage: true, demand: { value: 500, label: "measured", source: "search_console" } }),
      item({ key: "not_ranking:job:job-a", jobSlug: "job-a", demand: { value: 1, label: "measured", source: "search_console" } }),
      item({ key: "unlinked_product:job:job-a", hole: "unlinked_product", jobSlug: "job-a", demand: { value: 1, label: "measured", source: "search_console" } }),
    ];
    const board = buildPlanBoard(plan({ items, plan: items }));
    expect(board.cards.map((entry) => entry.key)).toEqual([
      "job:job-b",
      "segment:alpha",
      "job:job-a",
    ]);
    const jobA = board.cards.find((entry) => entry.key === "job:job-a")!;
    expect(jobA.items.map((entry) => entry.key)).toEqual([
      "not_ranking:job:job-a",
      "unlinked_product:job:job-a",
    ]);
    // One task: the first unfinished rung. The other rungs are progress only.
    expect(jobA.task?.step).toBe("findable");
    expect(jobA.progress.find((entry) => entry.key === "findable")?.state).toBe("current");
    expect(jobA.progress.find((entry) => entry.key === "ranks")?.state).toBe("open");
    expect("otherSteps" in jobA).toBe(false);
  });

  it("shows one task per job and shows the later steps only as progress", () => {
    const items = [
      item({ key: "not_ranking:job:job-a", jobSlug: "job-a", status: "proposed" }),
      item({ key: "no_next_step:job:job-a", hole: "no_next_step", jobSlug: "job-a", status: "done" }),
      item({ key: "unlinked_product:job:job-a", hole: "unlinked_product", jobSlug: "job-a", status: "dismissed" }),
    ];
    const board = buildPlanBoard(plan({ items, plan: items }));
    const job = board.cards.find((entry) => entry.key === "job:job-a")!;
    expect(job.task?.step).toBe("ranks");
    expect(job.progress).toEqual([
      { key: "findable", title: "Can be found", state: "done" },
      { key: "exists", title: "Has a page", state: "done" },
      { key: "right_audience", title: "Right audience", state: "done" },
      { key: "leads_to_offer", title: "Leads to contact", state: "done" },
      { key: "ranks", title: "Ranks", state: "current" },
    ]);
    expect(job.open).toBe(true);
    expect(job.items).toHaveLength(3);

    const accepted = item({ key: "not_ranking:job:job-b", jobSlug: "job-b", status: "accepted" });
    const missing = item({ key: "missing_page:job:job-b", hole: "missing_page", jobSlug: "job-b", newPage: true, status: "proposed" });
    const board2 = buildPlanBoard(plan({ items: [accepted, missing], plan: [accepted, missing] }));
    const jobB = board2.cards.find((entry) => entry.key === "job:job-b")!;
    expect(jobB.task?.step).toBe("exists");
  });

  it("picks This month as the first 3-5 open jobs in board order with a demand reason and no apology", () => {
    const items = [
      item({ key: "not_ranking:job:done-first", jobSlug: "done-first", status: "done", decidedBy: "Alice" }),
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
      expect(picked.thisMonthWhy).toContain("100 searches in the last 28 days");
      expect(picked.thisMonthWhy).not.toContain("monthly review");
    }
    expect(selectThisMonthJobs(board.cards).map((entry) => entry.jobSlug)).toEqual(
      board.thisMonth.map((entry) => entry.jobSlug)
    );
  });

  it("lets the review picks select plan items for This month and ignores initiatives that name no item", () => {
    const items = ["one", "two"].map((slug) => item({ key: `not_ranking:job:${slug}`, jobSlug: slug }));
    const board = buildPlanBoard(
      plan({
        items,
        plan: items,
        thisMonthPicks: [
          { planItemId: null, planItemKey: "not_ranking:job:two", why: "Named by the review as the month's lead." },
          { planItemId: null, planItemKey: null, why: "outside_plan" },
        ],
        thisMonthSource: "review",
      })
    );
    expect(board.thisMonth.map((entry) => entry.jobSlug)).toEqual(["two"]);
    expect(board.thisMonth[0]?.thisMonthWhy).toBe("Named by the review as the month's lead.");
  });

  it("folds opportunities onto the matching step's task as evidence and keeps outside cards folded without buttons", () => {
    const items = [
      item({ key: "not_ranking:job:job-a", jobSlug: "job-a", pages: [{ url: "https://example.test/a", path: "/a", job: "job-a" }] }),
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
      card({ id: "keeper", title: "Rewrite A", mergedCardIds: ["dup-1", "dup-2"], flags: ["no longer reproduced"], step: "ranks" }),
      card({ id: "dup-1", title: "Rewrite A again", state: "duplicate", duplicateOf: "keeper", step: "ranks" }),
      card({ id: "dup-2", title: "Rewrite A third", state: "duplicate", duplicateOf: "keeper", flags: ["expired"], step: "ranks" }),
      card({ id: "job-b-card", jobSlug: "job-b", status: "accepted", step: "ranks" }),
      card({ id: "dup-b", jobSlug: "job-b", state: "duplicate", duplicateOf: "job-b-card", step: "ranks" }),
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
    expect(jobA.task?.evidence).toHaveLength(1);
    expect(jobA.task?.evidence[0]!.keeper.id).toBe("keeper");
    expect(jobA.task?.evidence[0]!.keeper.flags).toEqual(["no longer reproduced"]);
    expect(jobA.task?.evidence[0]!.duplicates.map((entry) => entry.id)).toEqual(["dup-1", "dup-2"]);
    expect(jobA.task?.opportunityIds).toEqual(["keeper", "dup-1", "dup-2"]);
    expect("opportunities" in jobA).toBe(false);

    // A job with only an attached card still gets one task on the mapped step.
    const jobB = board.cards.find((entry) => entry.key === "job:job-b")!;
    expect(jobB.task?.step).toBe("ranks");
    expect(jobB.task?.opportunityOnly).toBe(true);
    expect(jobB.task?.evidence[0]!.keeper.id).toBe("job-b-card");
    expect(jobB.task?.evidence[0]!.duplicates.map((entry) => entry.id)).toEqual(["dup-b"]);

    expect(board.outside.map((entry) => entry.key)).toEqual(["off_story:https://example.test/hospitals"]);
    expect(board.outside[0]!.pages[0]!.reason).toBe("Travellers looking for a hospital.");
    expect(board.outsideCards).toHaveLength(1);
    expect(board.outsideCards[0]!.keeper.id).toBe("outside-keeper");
    expect(board.outsideCards[0]!.duplicates.map((entry) => entry.id)).toEqual(["outside-dup"]);
  });

  it("drops auto-closed-only cards from the owner board and keeps only done or dismissed cards in finished", () => {
    const closedOnly = item({ key: "not_ranking:job:job-c", jobSlug: "job-c", status: "closed" });
    const done = item({ key: "not_ranking:job:job-d", jobSlug: "job-d", status: "done", decidedBy: "Alice" });
    const dismissed = item({ key: "not_ranking:job:job-e", jobSlug: "job-e", status: "dismissed", decidedBy: "Alice" });
    const board = buildPlanBoard(plan({ items: [closedOnly, done, dismissed], plan: [closedOnly, done, dismissed] }));
    expect(board.cards.map((entry) => entry.key)).not.toContain("job:job-c");
    expect(board.finished.map((entry) => entry.key).sort()).toEqual(["job:job-d", "job:job-e"]);
    expect(board.finished.every((entry) => entry.status === "done" || entry.status === "dismissed")).toBe(true);
  });

  it("groups the open list by segment in plan order", () => {
    const items = [
      item({ key: "not_ranking:job:job-c", jobSlug: "job-c", segment: "beta", segmentName: "Beta buyers" }),
      item({ key: "not_ranking:job:job-a", jobSlug: "job-a", segment: "alpha", segmentName: "Alpha buyers" }),
      item({ key: "not_ranking:job:job-b", jobSlug: "job-b", segment: "alpha", segmentName: "Alpha buyers" }),
    ];
    const board = buildPlanBoard(plan({ items, plan: items }));
    // Sections follow story segment order; inside each segment the plan's own card order is kept.
    expect(board.sections.map((section) => section.segmentName)).toEqual(["Alpha buyers", "Beta buyers"]);
    expect(board.cards.map((entry) => entry.jobSlug)).toEqual(["job-c", "job-a", "job-b"]);
    expect(board.sections[0]!.cards.map((entry) => entry.jobSlug)).toEqual(["job-a", "job-b"]);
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
    expect(first.doneCheck.plain).toContain("Done when the pages rank for the searches this job is about");
    expect(first.doneCheck.plain).toContain("Was 2 when added, now 2");
    const second = queue.entries[1]!;
    expect(second.step).toBe("findable");
    expect(second.actionType).toBe("make_findable");
    expect(second.target.pagePaths).toEqual(["/a"]);
    expect(queue.entries.some((entry) => entry.target.planItemKey === "not_ranking:job:job-a")).toBe(false);
    expect(queue.entries[2]!.step).toBe("exists");
    expect(queue.entries[2]!.actionType).toBe("create_page");
    expect(queue.entries.some((entry) => entry.cardKey === "job:job-d")).toBe(false);
  });
});
