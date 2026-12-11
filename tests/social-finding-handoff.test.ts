import { describe, expect, it } from "vitest";

import { plannerFindings, type PlannerEvidenceSource } from "@/lib/social/bundle-for-prompt";
import { plannerBrief, type PlannerInput } from "@/lib/social/plan";

const SOURCE: PlannerEvidenceSource = {
  id: "src-1",
  url: "https://example.com/closing-costs",
  title: "Closing costs rise",
  excerpt: "Closing costs rose 4.1% this quarter across the region.",
};

describe("plannerFindings", () => {
  it("carries the plan lens, question and implication into the planner payload", () => {
    const findings = plannerFindings(
      [
        {
          theme: "Closing costs",
          summary: "Closing costs rose this quarter.",
          confidence: 70,
          evidenceSourceIds: ["src-1"],
          lens: "buyer risk",
          questionId: "q-closing",
          implication:
            "Lead with the closing-cost timeline: buyers who wait lose the negotiated credit.",
        },
        {
          theme: "Quiet season",
          summary: "Enquiries slow between October and December.",
          confidence: 40,
          evidenceSourceIds: [],
          lens: null,
          questionId: null,
          implication: null,
        },
      ],
      new Map([[SOURCE.id, SOURCE]]),
      new Map([[SOURCE.id, "Closing costs rose 4.1% this quarter across the region, the association said."]]),
    );

    expect(findings[0]).toMatchObject({
      theme: "Closing costs",
      lens: "buyer risk",
      questionId: "q-closing",
      implication:
        "Lead with the closing-cost timeline: buyers who wait lose the negotiated credit.",
      sourceUrl: SOURCE.url,
      evidence: [
        {
          url: SOURCE.url,
          title: SOURCE.title,
          excerpt: "Closing costs rose 4.1% this quarter across the region, the association said.",
        },
      ],
    });

    // A finding the synthesizer left without an implication keeps it null: the
    // planner must not receive a guessed angle.
    expect(findings[1].implication).toBeNull();
    expect(findings[1].questionId).toBeNull();
    expect(findings[1].lens).toBeNull();
  });

  it("keeps the existing evidence-strength ranking", () => {
    const findings = plannerFindings(
      [
        {
          theme: "No sources",
          summary: "A finding without evidence.",
          confidence: 90,
          evidenceSourceIds: [],
          lens: null,
          questionId: null,
          implication: null,
        },
        {
          theme: "Sourced",
          summary: "Closing costs rose 4.1% this quarter.",
          confidence: 50,
          evidenceSourceIds: ["src-1"],
          lens: "buyer risk",
          questionId: "q-closing",
          implication: "Lead with the closing-cost timeline.",
        },
      ],
      new Map([[SOURCE.id, SOURCE]]),
      new Map(),
    );

    expect(findings.map((finding) => finding.theme)).toEqual(["Sourced", "No sources"]);
  });
});

describe("plannerBrief", () => {
  it("sends the implication and question to the model, and drops nothing for a null one", () => {
    const input: PlannerInput = {
      brand: { name: "A brand", voiceSample: "", tone: [], services: [], topics: [] },
      represented: ["Somewhere"],
      posts: [],
      opportunities: [],
      crawl: [],
      research: [
        {
          theme: "Closing costs",
          summary: "Closing costs rose this quarter.",
          confidence: 70,
          sourceUrl: SOURCE.url,
          lens: "buyer risk",
          questionId: "q-closing",
          implication: "Lead with the closing-cost timeline.",
        },
        {
          theme: "Quiet season",
          summary: "Enquiries slow between October and December.",
          confidence: 40,
          sourceUrl: "",
          implication: null,
        },
      ],
      photos: [],
      locales: ["en"],
      today: "2026-12-11",
    };

    const payload = JSON.parse(plannerBrief(input).user) as {
      research: Array<Record<string, unknown>>;
    };

    expect(payload.research[0]).toMatchObject({
      implication: "Lead with the closing-cost timeline.",
      questionId: "q-closing",
      lens: "buyer risk",
    });
    expect(payload.research[1].implication).toBeNull();

    const system = plannerBrief(input).system.replace(/\s+/g, " ");
    expect(system).toContain('A finding\'s "implication" is the angle or action');
    expect(system).toContain("Never invent an implication when it is null");
  });
});
