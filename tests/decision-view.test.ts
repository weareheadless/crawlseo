import { describe, expect, it } from "vitest";

import { canonicalTarget, decisionExecutable, decisionView } from "@/lib/opportunities/decision-view";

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

  it("marks an unresolved critique drop or revise as not executable", () => {
    for (const verdict of ["drop", "revise"] as const) {
      const reviewed = { ...proposal, critique: { verdict, reason: "Wrong target." } };
      expect(decisionExecutable(reviewed)).toBe(false);
    }
  });

  it("still exposes an executable proposal whose critique said keep", () => {
    const reviewed = { ...proposal, critique: { verdict: "keep", reason: "Grounded." } };
    expect(decisionExecutable(reviewed)).toBe(true);
    expect(decisionView(reviewed).action).toBe(proposal.action);
    expect(decisionView(reviewed).successMeasure).toBe(proposal.expectedOutcome);
  });

  it("marks investigation or monitoring decisions as not executable", () => {
    const investigations = [
      { ...proposal, readiness: "needs_investigation" },
      { ...proposal, kind: "business", readiness: "needs_investigation" },
      {
        ...assessment,
        readiness: "needs_investigation",
        intervention: "investigate",
        change: "Investigate the claim on the page.",
        investigation: { kind: "owner_input", question: "Is this claim approved?", inspect: [], decisionCriteria: [], deliverable: "Answer" },
      },
      { ...assessment, readiness: "needs_investigation", intervention: "investigate", change: "Check the claim." },
      { ...assessment, readiness: "research_backlog", intervention: "maintain", change: "Park for later." },
      { ...assessment, readiness: "no_action", intervention: "maintain", change: "Leave as-is." },
      { ...assessment, readiness: "rejected", intervention: "maintain", change: "Rejected." },
      {
        ...packet,
        disposition: "investigate",
        change: "Check the claim.",
      },
      {
        ...packet,
        disposition: "monitor",
        change: "Watch the query.",
      },
    ];
    for (const decision of investigations) {
      expect(decisionExecutable(decision)).toBe(false);
    }
  });

  it("allows an explicit implement disposition and keeps its action and measure", () => {
    const implement = {
      disposition: "implement",
      change: "Rewrite the opening paragraph.",
      measure: "The paragraph answers the query.",
      target: { url: "https://example.test/guide", newAsset: false, section: null },
    };
    expect(decisionExecutable(implement)).toBe(true);
    expect(decisionView(implement)).toMatchObject({
      action: "Rewrite the opening paragraph.",
      successMeasure: "The paragraph answers the query.",
    });

    const monthlyImplement = {
      schemaVersion: "monthly-intervention/1",
      disposition: "implement",
      readiness: "actionable",
      change: "Replace the price table.",
      action: "Replace the price table.",
      success: { measure: "The table shows current prices." },
      target: { url: "https://example.test/prices", newAsset: false, section: null },
      targets: [{ pageUrl: "https://example.test/prices", role: "update" }],
    };
    expect(decisionExecutable(monthlyImplement)).toBe(true);
    expect(decisionView(monthlyImplement)).toMatchObject({
      action: "Replace the price table.",
      successMeasure: "The table shows current prices.",
      pageUrl: "https://example.test/prices",
      newPage: false,
    });
  });

  it("reads explicit investigation markers from the legacy score inputs too", () => {
    expect(decisionExecutable(null, { worth: { readiness: "needs_investigation" } })).toBe(false);
    expect(decisionExecutable(null, { worth: { intervention: "investigate" } })).toBe(false);
    expect(decisionExecutable(null, { worth: { disposition: "monitor" } })).toBe(false);
    expect(decisionExecutable(null, { worth: { readiness: "actionable", intervention: "update_page" } })).toBe(true);
  });
});
