import { describe, expect, it } from "vitest";

import { canonicalTarget, decisionView } from "@/lib/opportunities/decision-view";

const proposal = {
  schemaVersion: "phase3-v1",
  source: "phase3-topic-map",
  lane: "content_business",
  kind: "article",
  readiness: "actionable",
  title: "A page about repotting",
  summary: "Nobody answers the repotting question.",
  whyNow: "Competitors answer it.",
  evidenceRefs: [],
  target: { url: null, newAsset: true, section: null },
  action: "Write the repotting page.",
  expectedOutcome: "The query ranks in the top ten.",
  effort: "medium",
  confidence: "high",
  confidenceReason: null,
  expiresAt: null,
  topicSlug: null,
  sources: [],
  critique: null,
};

/** What the reassess lane stores: `change` and `success.measure`, never `action`. */
const assessment = {
  model: "deepseek-chat",
  readiness: "actionable",
  intervention: "update_page",
  change: "Add a hosting scope block to the managed section.",
  success: { measure: "The block is on the page.", instrumentation: "unknown", rationale: "No analytics." },
  targets: [
    { pageId: "page:1", pageUrl: "https://example.test/", sectionId: "section:1", role: "update", rationale: "Names hosting." },
    { pageId: null, pageUrl: "https://example.test/hosting", sectionId: null, role: "new_asset", rationale: "The detail page." },
  ],
  reasons: ["Existing coverage is partial."],
};

/** The older content packet: `action` and `expectedOutcome`, no schema version. */
const packet = {
  kind: "update",
  lane: "content_business",
  title: "Rewrite the Tulum page",
  action: "Rewrite the Tulum city page around the head term.",
  expectedOutcome: "Position moves from 14 to 8.",
  target: { url: "https://example.test/tulum", newAsset: false, section: null },
};

describe("decisionView", () => {
  it("reads the canonical assessment, which has no `action` field at all", () => {
    expect(decisionView(assessment)).toEqual({
      action: "Add a hosting scope block to the managed section.",
      successMeasure: "The block is on the page.",
      rationale: null,
      pageUrl: "https://example.test/",
      newPage: true,
    });
  });

  it("reads the phase3 proposal", () => {
    const view = decisionView(proposal);
    expect(view.action).toBe("Write the repotting page.");
    expect(view.successMeasure).toBe("The query ranks in the top ten.");
    expect(view.rationale).toBe("Competitors answer it.");
    expect(view.pageUrl).toBeNull();
    expect(view.newPage).toBe(true);
  });

  it("reads the older content packet", () => {
    const view = decisionView(packet);
    expect(view.action).toBe("Rewrite the Tulum city page around the head term.");
    expect(view.successMeasure).toBe("Position moves from 14 to 8.");
    expect(view.pageUrl).toBe("https://example.test/tulum");
    expect(view.newPage).toBe(false);
  });

  it("reports nothing rather than guessing when the row predates every contract", () => {
    for (const value of [null, undefined, {}, "decision", 42, []]) {
      expect(decisionView(value)).toEqual({ action: null, successMeasure: null, rationale: null, pageUrl: null, newPage: null });
    }
  });

  it("never treats a relative or non-http page as a URL", () => {
    expect(canonicalTarget({ targets: [{ role: "update", pageUrl: "/tulum" }] }).pageUrl).toBeNull();
    expect(canonicalTarget({ targets: [{ role: "update", pageUrl: "javascript:alert(1)" }] }).pageUrl).toBeNull();
  });

  it("prefers the existing page over the page the work creates", () => {
    expect(canonicalTarget(assessment).pageUrl).toBe("https://example.test/");
    expect(canonicalTarget({ targets: [{ role: "new_asset", pageUrl: "https://example.test/new" }] })).toEqual({
      pageUrl: "https://example.test/new",
      newPage: true,
    });
  });
});
