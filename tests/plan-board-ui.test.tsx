import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { PlanCardView, PlanItemView, PlanReadResult } from "@/lib/plan/types";

vi.mock("@/components/funnel/plan-item-decision-bar", async () => {
  const React = await import("react");
  return {
    PlanItemDecisionBar: ({ status, keyName }: { status: string; keyName?: string }) =>
      status === "proposed" || status === "accepted"
        ? React.createElement("div", { "data-decision-bar": keyName }, "Approve / Not this")
        : null,
  };
});

import { PlanBoard } from "@/components/funnel/plan-board";

function item(overrides: Partial<PlanItemView> & { key: string }): PlanItemView {
  return {
    id: overrides.key,
    hole: "not_ranking",
    source: "hole",
    segment: "alpha",
    segmentName: "Alpha buyers",
    role: "offer",
    targetUrl: null,
    newPage: false,
    jobSlug: overrides.key.includes(":job:") ? overrides.key.split(":job:")[1]! : null,
    pages: [{ url: "https://example.test/a", path: "/a", title: "A page", pageType: "product", job: "job-a" }],
    measure: "not_ranking_pages",
    measureLabel: "Not-ranking pages",
    baseline: { value: 2, window: { start: "2026-12-24", end: "2026-12-24" }, source: "crawl:c1" },
    currentValue: 2,
    doneWhen: "0 not-ranking pages",
    status: "proposed",
    decidedBy: null,
    decidedAt: null,
    demand: { value: 120, label: "measured", source: "search_console" },
    urgency: 5,
    createdAt: "2026-12-24T00:00:00.000Z",
    updatedAt: "2026-12-24T00:00:00.000Z",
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
    linkCoverage: { pagesWithSegments: 10, complete: 4, linksNotStored: 3, linksOutsideCrawl: 3 },
    storySegments: [{ key: "alpha", name: "Alpha buyers" }],
    jobs: [
      { slug: "job-a", name: "Job A", statement: "I want A", stage: "buy", page: "/a", pageTitle: "A page", segments: ["alpha"] },
      { slug: "job-b", name: "Job B", statement: "I want B", stage: "buy", page: "/b", pageTitle: "B page", segments: ["alpha"] },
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

describe("plan board UI", () => {
  it("renders one list grouped by segment: next task, progress line, evidence, done when and Approve", () => {
    const findable = item({
      key: "unlinked_product:job:job-a",
      hole: "unlinked_product",
      measure: "unlinked_product_pages",
      measureLabel: "Product pages not indexable or not linked",
      doneWhen: "every product page is indexable and linked from its job hub",
      currentValue: 2,
      pages: [
        { url: "https://example.test/amares", path: "/amares", title: "Amares", pageType: "product", job: "job-a", reason: "not linked from your A page" },
        { url: "https://example.test/duna", path: "/duna", title: "Duna", pageType: "product", job: "job-a", reason: "not linked from your A page" },
      ],
      jobSlug: "job-a",
    });
    const ranks = item({ key: "not_ranking:job:job-a", jobSlug: "job-a", pages: [{ url: "https://example.test/a", path: "/a", job: "job-a" }] });
    const doneItem = item({ key: "not_ranking:job:job-c", jobSlug: "job-c", status: "done", decidedBy: "Alice", decidedAt: "2026-12-24T09:00:00.000Z" });
    const closedItem = item({ key: "not_ranking:job:job-d", jobSlug: "job-d", status: "closed" });
    const outside = item({
      key: "off_story:https://example.test/hospitals",
      hole: "off_story",
      segment: null,
      segmentName: null,
      targetUrl: "https://example.test/hospitals",
      jobSlug: null,
      pages: [{ url: "https://example.test/hospitals", path: "/hospitals", status: "off_story", reason: "Travellers looking for a hospital." }],
      measure: "off_story_clicks_28d",
      measureLabel: "Page clicks (28d)",
      currentValue: 12,
    });
    const cards: PlanCardView[] = [
      {
        id: "keeper",
        title: "Rewrite the product page",
        summary: "The page answers the wrong query.",
        type: "O3_content_gap",
        status: "accepted",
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
        mergedCardIds: ["dup"],
        flags: ["no longer reproduced"],
        expiresAt: null,
        reasons: [],
      },
      {
        id: "dup",
        title: "Duplicate product update",
        type: "O3_content_gap",
        status: "detected",
        placement: "job",
        state: "duplicate",
        jobSlug: "job-a",
        segment: "alpha",
        targetUrl: "https://example.test/a",
        targetPath: "/a",
        actionKind: "update",
        summary: null,
        step: "ranks",
        question: null,
        duplicateOf: "keeper",
        mergedCardIds: [],
        flags: ["expired"],
        expiresAt: "2026-12-01",
        reasons: [],
      },
      {
        id: "outside-card",
        title: "Update the rental page",
        summary: null,
        type: "O2_striking_distance",
        status: "detected",
        placement: "outside",
        state: "outside",
        jobSlug: null,
        segment: null,
        targetUrl: "https://example.test/rentals",
        targetPath: "/rentals",
        actionKind: "update",
        step: "ranks",
        question: null,
        duplicateOf: null,
        mergedCardIds: [],
        flags: [],
        expiresAt: null,
        reasons: ["target page is off story: rental searches serve no segment"],
      },
    ];
    const html = renderToStaticMarkup(
      <PlanBoard
        siteId="site-1"
        plan={plan({
          items: [findable, ranks, doneItem, closedItem, outside],
          plan: [findable, ranks, doneItem, closedItem],
          outside: [outside],
          cards,
          jobs: [
            { slug: "job-a", name: "Job A", statement: "I want A", stage: "buy", page: "/a", pageTitle: "A page", segments: ["alpha"] },
            { slug: "job-c", name: "Job C", statement: "I want C", stage: "buy", page: "/c", pageTitle: "C page", segments: ["alpha"] },
            { slug: "job-d", name: "Job D", statement: "I want D", stage: "buy", page: "/d", pageTitle: "D page", segments: ["alpha"] },
          ],
        })}
      />
    );
    expect(html).toContain("Alpha buyers");
    expect(html).toContain("Job A");
    expect(html).toContain("“I want A”");
    expect(html).toContain("Your page:");
    expect(html).toContain("This month");
    expect(html).toContain("120 searches in the last 28 days");
    expect(html).toContain("Next: Link two listings from your A page");
    expect(html).toContain("Amares and Duna are live, but your A page doesn&#x27;t link to them");
    expect(html).toContain("Who does it:");
    expect(html).toContain("the site agent adds the links; you check them before they go live.");
    expect(html).toContain("Done when:");
    expect(html).toContain("Both listings are linked (checked by the next crawl).");
    expect(html).toContain("2 left.");
    expect(html).toContain("Can be found");
    expect(html).toContain("Has a page");
    expect(html).toContain("Leads to contact");
    expect(html).toContain("Ranks");
    expect(html).toContain("Approve / Not this");
    // Old owner-facing noise is gone.
    expect(html).not.toContain("Details for agents");
    expect(html).not.toContain("Other steps");
    expect(html).not.toContain("What is counted");
    expect(html).not.toContain("When added");
    expect(html).not.toContain("Accepting records");
    expect(html).not.toContain("Link check:");
    expect(html).not.toContain("Open opportunities for this job");
    // Closed-only Job D is not shown; finished Job C is under Done.
    expect(html).toContain("Done · 1");
    expect(html).not.toContain("Job D");
    // Outside the plan folded as Not for your customers with no buttons.
    expect(html).toContain("Not for your customers · 2");
    expect(html).toContain("Travellers looking for a hospital.");
    expect(html).toContain("Update the rental page");
  });

  it("shows the evidence folded on the ranks task for a job-only card", () => {
    const html = renderToStaticMarkup(
      <PlanBoard
        siteId="site-1"
        plan={plan({
          cards: [
            {
              id: "rank-card",
              title: "Winnable rank: ohai at position 6",
              summary: "Positions 1-10 are reachable.",
              type: "O1_winnable_rank",
              status: "detected",
              placement: "job",
              state: "attached",
              jobSlug: "job-b",
              segment: "alpha",
              targetUrl: "https://example.test/b",
              targetPath: "/b",
              actionKind: "update",
              step: "ranks",
              question: null,
              duplicateOf: null,
              mergedCardIds: [],
              flags: [],
              expiresAt: null,
              reasons: [],
            },
          ],
        })}
      />
    );
    expect(html).toContain("Job B");
    expect(html).toContain("Winnable rank: ohai at position 6");
    expect(html).toContain("Positions 1-10 are reachable.");
    expect(html).toContain("Approve / Not this");
    expect(html).toContain("an editorial brief updates the page; you confirm it before it goes live.");
  });

  it("shows the no-story prompt", () => {
    const html = renderToStaticMarkup(
      <PlanBoard
        siteId="site-1"
        plan={plan({
          reasonCode: "no_trusted_story",
          reason: "No trusted story: the owner has not accepted a story in Settings, so no plan is proposed",
        })}
      />
    );
    expect(html).toContain("Your story is not accepted yet");
    expect(html).toContain("Accept your story in WAH Settings to build the plan.");
    expect(html).not.toContain("Not for your customers");
  });
});
