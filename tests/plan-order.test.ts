import { describe, expect, it } from "vitest";

import { reorderStorySegments } from "@/lib/plan/context";
import { comparePlanItems, sortPlanItems } from "@/lib/plan/order";
import type { PlanDemandLabel, PlanItemView } from "@/lib/plan/types";

function item(overrides: Partial<PlanItemView> & { key: string }): PlanItemView {
  const demandValue = overrides.demand?.value ?? null;
  const demandLabel: PlanDemandLabel = overrides.demand?.label ?? (demandValue === null ? "absent" : "measured");
  return {
    id: null,
    hole: "not_ranking",
    source: "hole",
    segment: "alpha",
    segmentName: "Alpha",
    role: "offer",
    targetUrl: "https://example.test/a",
    newPage: false,
    jobSlug: null,
    pages: [],
    measure: "not_ranking_pages",
    measureLabel: "Not-ranking pages",
    baseline: { value: 1, window: { start: "2026-12-24", end: "2026-12-24" }, source: "crawl:c1" },
    currentValue: 1,
    doneWhen: "0",
    status: "proposed",
    decidedBy: null,
    decidedAt: null,
    demand: { value: demandValue, label: demandLabel, source: demandValue === null ? "none" : "search_console" },
    urgency: 0,
    createdAt: null,
    updatedAt: null,
    ...overrides,
  };
}

const order = new Map([
  ["alpha", 0],
  ["beta", 1],
]);

describe("plan slot order", () => {
  it("orders by segment, then role action/offer/guide/entry, then demand desc, urgency desc and key", () => {
    const rows = [
      item({ key: "beta-offer", segment: "beta", role: "offer", demand: { value: 100, label: "measured", source: "search_console" } }),
      item({ key: "alpha-entry", role: "entry", demand: { value: 999, label: "measured", source: "search_console" } }),
      item({ key: "alpha-guide", role: "guide", demand: { value: 500, label: "measured", source: "search_console" } }),
      item({ key: "alpha-offer-low", role: "offer", demand: { value: 50, label: "measured", source: "search_console" } }),
      item({ key: "alpha-offer-missing", role: "offer", demand: { value: null, label: "absent", source: "none" } }),
      item({ key: "alpha-offer-urgent", role: "offer", demand: { value: 50, label: "measured", source: "search_console" }, urgency: 8 }),
      item({ key: "alpha-offer-zero", role: "offer", demand: { value: 0, label: "measured", source: "search_console" } }),
      item({ key: "alpha-action", role: "action", demand: { value: 1, label: "measured", source: "search_console" } }),
      item({ key: "outside", segment: null, role: "action", demand: { value: 9999, label: "measured", source: "search_console" } }),
    ];
    const sorted = sortPlanItems(rows, order).map((row) => row.key);
    expect(sorted).toEqual([
      "alpha-action",
      "alpha-offer-urgent",
      "alpha-offer-low",
      "alpha-offer-zero",
      "alpha-offer-missing",
      "alpha-guide",
      "alpha-entry",
      "beta-offer",
      "outside",
    ]);
  });

  it("moves other segments' items to the top when the story order is reversed", () => {
    const rows = [
      item({ key: "alpha-first", segment: "alpha", role: "offer", demand: { value: 100, label: "measured", source: "search_console" } }),
      item({ key: "beta-second", segment: "beta", role: "offer", demand: { value: 10, label: "measured", source: "search_console" } }),
    ];
    expect(sortPlanItems(rows, order).map((row) => row.key)).toEqual(["alpha-first", "beta-second"]);
    const reversed = new Map([
      ["beta", 0],
      ["alpha", 1],
    ]);
    expect(sortPlanItems(rows, reversed).map((row) => row.key)).toEqual(["beta-second", "alpha-first"]);
  });

  it("sorts estimates and measured demand by the same number, with absent last", () => {
    const estimated = item({ key: "estimate", demand: { value: 60, label: "estimate", source: "keyword_volume" } });
    const measured = item({ key: "measured", demand: { value: 50, label: "measured", source: "search_console" } });
    const absent = item({ key: "absent", demand: { value: null, label: "absent", source: "none" } });
    expect([estimated, measured, absent].sort((a, b) => comparePlanItems(a, b, order)).map((row) => row.key)).toEqual([
      "estimate",
      "measured",
      "absent",
    ]);
  });
});

describe("segment order override", () => {
  it("reorders in memory and appends any unmentioned segment in its original order", () => {
    const segments = [
      { key: "alpha", name: "Alpha" },
      { key: "beta", name: "Beta" },
      { key: "gamma", name: "Gamma" },
    ];
    expect(reorderStorySegments(segments, ["gamma", "alpha"]).map((segment) => segment.key)).toEqual([
      "gamma",
      "alpha",
      "beta",
    ]);
    expect(() => reorderStorySegments(segments, ["unknown"])).toThrow(/unknown segment key/);
    expect(() => reorderStorySegments(segments, ["alpha", "alpha"])).toThrow(/duplicate segment key/);
  });
});
