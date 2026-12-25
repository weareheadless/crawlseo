import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { PlanCardView, PlanItemView, PlanReadResult } from "@/lib/plan/types";

vi.mock("@/components/funnel/plan-item-decision-bar", async () => {
  const React = await import("react");
  return {
    PlanItemDecisionBar: ({ status, keyName }: { status: string; keyName?: string }) =>
      status === "proposed" || status === "accepted"
        ? React.createElement("div", { "data-decision-bar": keyName }, `Accept / Dismiss (${status})`)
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
    pages: [{ url: "https://example.test/a", path: "/a", job: "job-a" }],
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
    jobs: [{ slug: "job-a", name: "Job A", statement: "I want A", stage: "buy", page: "/a", segments: ["alpha"] }],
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
  it("renders This month, active step, folded later steps, folded rest, finished and outside with cards", () => {
    const findable = item({
      key: "unlinked_product:job:job-a",
      hole: "unlinked_product",
      measure: "unlinked_product_pages",
      measureLabel: "Product pages not indexable or not linked",
      doneWhen: "every product page is indexable and linked from its job hub",
      currentValue: 1,
    });
    const ranks = item({ key: "not_ranking:job:job-a", jobSlug: "job-a", pages: [{ url: "https://example.test/a", path: "/a", job: "job-a" }] });
    const restItem = item({ key: "not_ranking:job:job-b", jobSlug: "job-b", segment: "alpha", segmentName: "Alpha buyers" });
    const restItems = ["job-e", "job-f", "job-g", "job-h"].map((slug) =>
      item({ key: `not_ranking:job:${slug}`, jobSlug: slug })
    );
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
        type: "O3_content_gap",
        status: "accepted",
        placement: "job",
        state: "attached",
        jobSlug: "job-a",
        segment: "alpha",
        targetUrl: "https://example.test/a",
        targetPath: "/a",
        actionKind: "update",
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
        duplicateOf: "keeper",
        mergedCardIds: [],
        flags: ["expired"],
        expiresAt: "2026-12-01",
        reasons: [],
      },
      {
        id: "outside-card",
        title: "Update the rental page",
        type: "O2_striking_distance",
        status: "detected",
        placement: "outside",
        state: "outside",
        jobSlug: null,
        segment: null,
        targetUrl: "https://example.test/rentals",
        targetPath: "/rentals",
        actionKind: "update",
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
          items: [findable, ranks, restItem, ...restItems, doneItem, closedItem, outside],
          plan: [findable, ranks, restItem, ...restItems, doneItem, closedItem],
          outside: [outside],
          cards,
          jobs: [
            { slug: "job-a", name: "Job A", statement: "I want A", stage: "buy", page: "/a", segments: ["alpha"] },
            { slug: "job-b", name: "Job B", statement: "I want B", stage: "buy", page: "/b", segments: ["alpha"] },
            { slug: "job-c", name: "Job C", statement: "I want C", stage: "buy", page: "/c", segments: ["alpha"] },
            { slug: "job-d", name: "Job D", statement: "I want D", stage: "buy", page: "/d", segments: ["alpha"] },
          ],
        })}
      />
    );
    expect(html).toContain("This month");
    expect(html).toContain("Job A");
    expect(html).toContain("Can be found and reached");
    expect(html).toContain("What to do:");
    expect(html).toContain("Make sure the page can appear in Google and link to it from the job&#x27;s main page.");
    expect(html).toContain("Done when every product page can be found and is linked from the job&#x27;s main page.");
    expect(html).toContain("Now: 1 · When added: 2");
    expect(html).toContain("What is counted: Product pages not reachable from the job&#x27;s main page");
    expect(html).toContain("Why this month:");
    expect(html).toContain("One of the first open jobs in plan order");
    expect(html).toContain("monthly review");
    expect(html).toContain("Details for agents");
    // Later step (ranks) is collapsed under the card, not the active step.
    expect(html).toContain("Other steps · 1");
    expect(html).toContain("Accept / Dismiss (proposed)");
    // The rest of the board is folded, not in This month's open list first.
    expect(html.indexOf("This month")).toBeLessThan(html.indexOf("Rest of the board"));
    expect(html).toContain("Rest of the board · 1");
    expect(html).toContain("Job B");
    expect(html).toContain("job-h");
    expect(html).toContain("Done, closed or dismissed · 2");
    expect(html).toContain("Closed — no longer seen");
    expect(html).toContain("Done");
    // Opportunity cards sit under their job; duplicates folded with flags in
    // plain owner words, machine codes behind Details for agents.
    expect(html).toContain("Open opportunities for this job · 1");
    expect(html).toContain("Rewrite the product page");
    expect(html).toContain("No longer seen in the latest crawl");
    expect(html).toContain("1 duplicate folded under this one");
    expect(html).toContain("Duplicate product update");
    expect(html).toContain("Expired");
    expect(html).not.toContain("Open Opportunity cards");
    // Owner-facing part of the first card (up to Details for agents) has no
    // machine codes; the structured fields stay inside the collapsed details.
    const firstCard = html.slice(html.indexOf("Job A"), html.indexOf("Details for agents"));
    for (const machine of ["make_findable", "unlinked_product:job:job-a", "job:job-a", "O3_content_gap", "crawl:c1", "role offer"]) {
      expect(firstCard).not.toContain(machine);
    }
    const detailsStart = html.indexOf("Details for agents");
    const detailsEnd = html.indexOf("</details>", detailsStart);
    const details = html.slice(detailsStart, detailsEnd);
    expect(details).toContain("make_findable");
    expect(details).toContain("unlinked_product:job:job-a");
    expect(details).toContain("O3_content_gap");
    expect(details).toContain("crawl:c1");
    expect(details).toContain("&quot;role&quot;: &quot;offer&quot;");
    // Outside the plan is folded with off-story reasons and outside cards.
    expect(html).toContain("Outside the plan · 2");
    expect(html).toContain("Travellers looking for a hospital.");
    expect(html).toContain("Update the rental page");
    expect(html).toContain("rental searches serve no segment");
    expect(html).toContain("Link check: 10 pages in the plan");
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
    expect(html).not.toContain("Outside the plan");
  });
});
