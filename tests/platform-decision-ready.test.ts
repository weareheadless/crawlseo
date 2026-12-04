import { describe, expect, it } from "vitest";

import { decisionReady } from "@/lib/platform/decision-ready";

describe("decision readiness", () => {
  const full = {
    status: "accepted",
    pageUrl: "https://example.com/a",
    newPage: false,
    action: "Rewrite the intro",
    successMeasure: "Position improves by 3 places",
  };

  it("accepts a row that has an actionable status, a page, an action and a measure", () => {
    expect(decisionReady(full)).toBe(true);
    expect(decisionReady({ ...full, status: "detected", pageUrl: null, newPage: true })).toBe(true);
  });

  it("refuses a row a prompt would have to invent a field for", () => {
    expect(decisionReady({ ...full, successMeasure: "  " })).toBe(false);
    expect(decisionReady({ ...full, action: null })).toBe(false);
    expect(decisionReady({ ...full, pageUrl: null, newPage: false })).toBe(false);
    expect(decisionReady({ ...full, status: "closed" })).toBe(false);
    expect(decisionReady({ ...full, status: "parked" })).toBe(false);
  });
});
