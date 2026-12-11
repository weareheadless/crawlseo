import { describe, expect, it } from "vitest";

import { buildResearchPlanPrompt } from "@/lib/research/plan";
import { RESEARCH_SMOKE_CHARTERS, type ResearchSmokeCharter } from "@/lib/research/smoke-charters";

/**
 * The smoke charters are fixtures, not customers. These tests hold the
 * properties the smoke depends on: three distinct businesses, each prompt
 * about only its own business, with enough specificity in the fixture itself
 * that a plan which ignores it is visibly generic.
 *
 * The model is not called here. What it answers is the lead's read of the
 * smoke output, not something a unit test can assert.
 */

const BUSINESS_NAME_FIELD = "business_name";

function businessName(charter: ResearchSmokeCharter): string {
  const fact = charter.input.brief.facts.find((entry) => entry.field === BUSINESS_NAME_FIELD);
  if (!fact) throw new Error(`${charter.key} has no ${BUSINESS_NAME_FIELD} fact`);
  return fact.value;
}

const charters = RESEARCH_SMOKE_CHARTERS.map((charter) => ({
  key: charter.key,
  name: businessName(charter),
  charter,
  prompt: buildResearchPlanPrompt(charter.input).user,
}));

describe("research smoke charters", () => {
  it("has exactly three fixtures with unique keys and .example domains", () => {
    expect(RESEARCH_SMOKE_CHARTERS).toHaveLength(3);
    const keys = RESEARCH_SMOKE_CHARTERS.map((charter) => charter.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const charter of RESEARCH_SMOKE_CHARTERS) {
      expect(charter.input.brief.domain.endsWith(".example")).toBe(true);
      expect(charter.input.brief.domain.startsWith("http")).toBe(false);
    }
  });

  it("names only its own business in each prompt", () => {
    for (const current of charters) {
      expect(current.prompt).toContain(current.name);
      for (const other of charters) {
        if (other.key === current.key) continue;
        expect(current.prompt).not.toContain(other.name);
        expect(current.prompt).not.toContain(other.charter.input.brief.domain);
      }
    }
  });

  it("keeps the local plumber's prices in the prompt", () => {
    const local = charters.find((entry) => entry.key === "local-plumber");
    expect(local).toBeDefined();
    expect(local?.prompt).toContain("$95");
    expect(local?.prompt).toContain("$1,800");
    expect(local?.prompt).toContain("water-heater");
  });

  it("keeps the B2B charter national, with no city service area", () => {
    const b2b = charters.find((entry) => entry.key === "b2b-consultancy");
    expect(b2b?.charter.input.context.location).toBeNull();
    expect(b2b?.prompt).toContain("Location: not stated");
    expect(b2b?.prompt).toContain("no local service area");
    for (const place of ["Austin", "Tulum", "Playa del Carmen", "Bacalar"]) {
      expect(b2b?.prompt).not.toContain(place);
    }
  });

  it("freezes every fixture at the same date so the prompt is stable", () => {
    for (const charter of RESEARCH_SMOKE_CHARTERS) {
      expect(charter.input.signals.now.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    }
  });
});
