import { describe, expect, it } from "vitest";

import {
  plannedQueries,
  readStoredResearchPlan,
  RESEARCH_PLAN_SCHEMA_VERSION,
  type ResearchPlan,
  type ResearchQuestion,
} from "@/lib/research/plan";

function question(overrides: Partial<ResearchQuestion> & Pick<ResearchQuestion, "id">): ResearchQuestion {
  return {
    id: overrides.id,
    lens: overrides.lens ?? "demand",
    question: overrides.question ?? `Question ${overrides.id}?`,
    whyNow: overrides.whyNow ?? "High season starts next month",
    segment: overrides.segment ?? null,
    horizon: overrides.horizon ?? "90d",
    sources: overrides.sources ?? ["news"],
    queries: overrides.queries ?? [],
    competitors: overrides.competitors ?? [],
    decision: overrides.decision ?? "Publish the pre-season page this month",
    successMeasure: overrides.successMeasure ?? "Landing page live before December",
  };
}

function plan(questions: ResearchQuestion[]): ResearchPlan {
  return {
    schemaVersion: RESEARCH_PLAN_SCHEMA_VERSION,
    siteId: "site-1",
    domain: "example.com",
    generatedAt: "2026-12-11T12:00:00.000Z",
    language: "en",
    market: "Mexico",
    audience: "owners",
    questions,
    exclusions: [],
    notes: null,
  };
}

describe("planned queries", () => {
  it("keeps question provenance and deduplicates a shared phrase", () => {
    const result = plannedQueries(plan([
      question({ id: "q1", lens: "demand", sources: ["news"], queries: ["web design tulum", "web design tulum"] }),
      question({ id: "q2", lens: "voice", sources: ["community"], queries: ["web design tulum", "wix site not found"] }),
    ]));

    expect(result.queries).toEqual([
      { query: "web design tulum", questionId: "q1", lens: "demand", sources: ["news"] },
      { query: "wix site not found", questionId: "q2", lens: "voice", sources: ["community"] },
    ]);
    expect(result.dropped).toEqual([]);
  });

  it("drops an excluded term at a word boundary and reports it", () => {
    const result = plannedQueries(plan([
      question({ id: "q1", queries: ["medical tourism", "dental clinics"] }),
    ]), ["medical"]);

    expect(result.queries.map((item) => item.query)).toEqual(["dental clinics"]);
    expect(result.dropped).toEqual(['q1: "medical tourism" matches an exclusion']);
  });

  it("names every query beyond the contract cap", () => {
    const queries = Array.from({ length: 14 }, (_, index) => `query ${index + 1}`);
    const result = plannedQueries(plan([question({ id: "q1", queries })]));

    expect(result.queries).toHaveLength(12);
    expect(result.dropped).toEqual([
      'q1: "query 13" exceeds the 12-query cap',
      'q1: "query 14" exceeds the 12-query cap',
    ]);
  });
});

describe("stored research plan", () => {
  it("reads a plan this code wrote", () => {
    const original = plan([
      question({ id: "q1", queries: ["web design tulum"] }),
      question({ id: "q2", lens: "voice" }),
      question({ id: "q3", lens: "competitor" }),
    ]);

    expect(readStoredResearchPlan(JSON.parse(JSON.stringify(original)))).toEqual(original);
  });

  it("refuses another schema version and a malformed question instead of using a guess", () => {
    const valid = plan([
      question({ id: "q1" }),
      question({ id: "q2" }),
      question({ id: "q3" }),
    ]);

    expect(readStoredResearchPlan({ ...valid, schemaVersion: "research-plan/0" })).toBeNull();
    expect(readStoredResearchPlan({
      ...valid,
      questions: [{ ...valid.questions[0], lens: "invented" }, valid.questions[1], valid.questions[2]],
    })).toBeNull();
    expect(readStoredResearchPlan({ ...valid, questions: [] })).toBeNull();
  });

  it("restores a focused two-question plan without adding another lens", () => {
    const focused = plan([question({ id: "q1" }), question({ id: "q2" })]);
    expect(readStoredResearchPlan(focused)).toEqual(focused);
  });
});
