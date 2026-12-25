import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { PlanItemView, PlanReadResult } from "@/lib/plan/types";

vi.mock("@/components/funnel/plan-item-decision-bar", async () => {
  const React = await import("react");
  return {
    PlanItemDecisionBar: ({ status, keyName }: { status: string; keyName?: string }) =>
      status === "proposed" || status === "accepted"
        ? React.createElement("div", { "data-decision-bar": keyName }, `Accept / Dismiss (${status})`)
        : null,
  };
});

import { PlanSection } from "@/components/funnel/plan-section";

function planItem(overrides: Partial<PlanItemView> & { key: string }): PlanItemView {
  return {
    id: overrides.key,
    hole: "not_ranking",
    source: "hole",
    segment: "budget-condo-buyers",
    segmentName: "Budget condo buyers",
    role: "offer",
    targetUrl: null,
    newPage: false,
    jobSlug: "buy-condo",
    pages: [
      { url: "https://example.test/condos", path: "/condos", role: "offer", status: "not_ranking" },
    ],
    measure: "not_ranking_pages",
    measureLabel: "Not-ranking pages (action pages excluded)",
    baseline: { value: 2, window: { start: "2026-12-24", end: "2026-12-24" }, source: "crawl:crawl-1" },
    currentValue: 2,
    doneWhen: "0 not-ranking pages (action pages excluded)",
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
    storySegments: [{ key: "budget-condo-buyers", name: "Budget condo buyers" }],
    jobs: [],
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

describe("plan section UI", () => {
  it("lists items in plan order with measure, dated baseline, current value, estimate label and open decisions", () => {
    const first = planItem({
      key: "missing_page:segment:budget-condo-buyers",
      hole: "missing_page",
      newPage: true,
      jobSlug: null,
      role: "offer",
      pages: [],
      demand: { value: 80, label: "estimate", source: "keyword_volume" },
      baseline: { value: 0, window: { start: "2026-12-24", end: "2026-12-24" }, source: "crawl:crawl-1" },
      currentValue: 0,
    });
    const second = planItem({ key: "not_ranking:job:buy-condo" });
    const outside = planItem({
      key: "off_story:https://example.test/hospitals",
      hole: "off_story",
      segment: null,
      segmentName: null,
      role: "entry",
      jobSlug: null,
      targetUrl: "https://example.test/hospitals",
      pages: [
        {
          url: "https://example.test/hospitals",
          path: "/hospitals",
          role: "entry",
          status: "off_story",
          reason: "Travellers looking for a hospital, not buyers.",
        },
      ],
      measure: "off_story_clicks_28d",
      measureLabel: "Page clicks (28d)",
      baseline: { value: 12, window: { start: "2026-11-25", end: "2026-12-22" }, source: "search_console:page" },
      currentValue: 12,
      doneWhen: "page status is not off_story or page is gone from the crawl",
      demand: { value: 12, label: "measured", source: "search_console" },
    });
    const html = renderToStaticMarkup(
      <PlanSection
        siteId="site-1"
        plan={plan({ items: [first, second, outside], plan: [first, second], outside: [outside] })}
      />
    );
    expect(html).toContain("Plan");
    expect(html).toContain("Accepting records the decision only; it creates no task.");
    expect(html).toContain("Link coverage: 10 pages with segments");
    expect(html).toContain("4 complete");
    expect(html).toContain("3 links not stored");
    expect(html).toContain("3 links to pages outside the crawl");
    expect(html).toContain("segment Budget condo buyers");
    expect(html).toContain("new page");
    expect(html).toContain("Not-ranking pages (action pages excluded)");
    expect(html).toContain("2026-12-24");
    expect(html).toContain("80 (estimate)");
    expect(html).toContain("120 (measured)");
    expect(html).toContain("Accept / Dismiss (proposed)");
    expect(html).toContain("Outside the plan · 1");
    expect(html).toContain("Travellers looking for a hospital, not buyers.");
    // The outside item stays collapsed under its count after the planned items.
    expect(html.indexOf("missing_page:segment")).toBeLessThan(html.indexOf("Outside the plan · 1"));
    expect(html.indexOf("Outside the plan · 1")).toBeLessThan(html.indexOf("off_story:https://example.test/hospitals"));
  });

  it("shows open cards attached to jobs and cards outside the plan, with flags", () => {
    const attached = {
      id: "card-1",
      title: "Rewrite the condos page",
      type: "O3_content_gap",
      status: "detected",
      placement: "job" as const,
      state: "attached" as const,
      jobSlug: "buy-condo",
      segment: "budget-condo-buyers",
      targetUrl: "https://example.test/condos",
      targetPath: "/condos",
      actionKind: "update",
      duplicateOf: null,
      mergedCardIds: ["card-1b"],
      flags: ["no longer reproduced" as const],
      expiresAt: null,
      reasons: ["target page is owned by job buy-condo"],
    };
    const outside = {
      ...attached,
      id: "card-2",
      title: "Update the rental page",
      placement: "outside" as const,
      state: "outside" as const,
      jobSlug: null,
      segment: null,
      targetPath: "/rentals",
      mergedCardIds: [],
      flags: [],
      reasons: ["target page is off story: rental searches serve no segment"],
    };
    const html = renderToStaticMarkup(
      <PlanSection siteId="site-1" plan={plan({ cards: [attached, outside] })} />
    );
    expect(html).toContain("Open cards attached to jobs · 1");
    expect(html).toContain("Rewrite the condos page");
    expect(html).toContain("job buy-condo");
    expect(html).toContain("1 duplicate collapsed");
    expect(html).toContain("no longer reproduced");
    expect(html).toContain("Outside the plan · 1");
    expect(html).toContain("Update the rental page");
    expect(html).toContain("rental searches serve no segment");
  });

  it("shows the reason and no plan items when there is no trusted story", () => {
    const html = renderToStaticMarkup(
      <PlanSection
        siteId="site-1"
        plan={plan({
          reason: "No trusted story: the owner has not accepted a story in Settings, so no plan is proposed",
          reasonCode: "no_trusted_story",
        })}
      />
    );
    expect(html).toContain("No trusted story");
    expect(html).not.toContain("Outside the plan");
    expect(html).not.toContain("Accept / Dismiss");
  });
});
