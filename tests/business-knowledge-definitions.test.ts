import { describe, expect, it } from "vitest";

import { BUSINESS_KNOWLEDGE_FIELD_MEANINGS, businessKnowledgeFieldDefinitions } from "@/lib/projects/business-knowledge";

const EXPECTED_FIELDS = [
  "audienceLanguages",
  "audienceMarket",
  "audienceMarkets",
  "audienceMotivations",
  "brandscript",
  "businessName",
  "concerns",
  "conversionGoals",
  "differentiators",
  "location",
  "mapsPoints",
  "market",
  "ownerStatements",
  "prohibitedClaims",
  "serviceArea",
  "services",
  "verifiedTrustEvidence",
  "voice",
];

describe("business knowledge field meanings", () => {
  it("defines every schema field in one shared place", () => {
    expect(Object.keys(BUSINESS_KNOWLEDGE_FIELD_MEANINGS).sort()).toEqual(EXPECTED_FIELDS);
    for (const field of EXPECTED_FIELDS) {
      expect(BUSINESS_KNOWLEDGE_FIELD_MEANINGS[field as keyof typeof BUSINESS_KNOWLEDGE_FIELD_MEANINGS]).toBeTruthy();
    }
  });

  it("states the customer-voice boundaries the research proposal kept crossing", () => {
    expect(BUSINESS_KNOWLEDGE_FIELD_MEANINGS.audienceMotivations).toMatch(/Why a customer buys, in their own words/);
    expect(BUSINESS_KNOWLEDGE_FIELD_MEANINGS.audienceMotivations).toMatch(/not search queries or keywords/);
    expect(BUSINESS_KNOWLEDGE_FIELD_MEANINGS.concerns).toMatch(/worries or objections before buying/);
    expect(BUSINESS_KNOWLEDGE_FIELD_MEANINGS.concerns).toMatch(/not analyst notes/);
  });

  it("formats only the requested field definitions for a prompt", () => {
    const text = businessKnowledgeFieldDefinitions(["audienceMotivations", "concerns"]);
    expect(text).toContain("- audienceMotivations:");
    expect(text).toContain("- concerns:");
    expect(text).not.toContain("- services:");
  });
});
