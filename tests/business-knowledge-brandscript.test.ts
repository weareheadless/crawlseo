import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Ajv from "ajv";
import { describe, expect, it } from "vitest";

import { businessKnowledgeFieldsSchema } from "@/lib/projects/business-knowledge";
import { profileValue } from "@/lib/projects/business-profile-view";

const contract = JSON.parse(readFileSync(resolve(process.cwd(), "contracts/business-knowledge-v1.schema.json"), "utf8"));
const validateContract = new Ajv({ allErrors: true }).compile(contract);

const provenance = {
  kind: "owner_input",
  sourceId: "owner-profile",
  originSystem: "weareheadless",
  originRecordId: "profile-1",
  originRevision: 1,
  actor: { type: "owner", id: "owner-1" },
  status: "owner_confirmed",
  recordedAt: "2026-12-22T10:00:00.000Z",
  observedAt: "2026-12-22T10:00:00.000Z",
  evidenceUri: "https://studio.example/owner-profile",
};

const fact = (value: unknown) => ({ value, provenance, publicationUse: "approved" });

const segment = {
  key: "remote-investor",
  name: "Design-led homeowner",
  desire: "A lamp made for my room",
  problem: {
    external: "Rooms look flat",
    internal: "I worry it will look generic",
    philosophical: "A home should feel personal",
  },
  villain: "Mass-produced lighting",
  empathy: "We understand a room should feel like yours.",
  proof: ["Every shade is wheel-thrown in the studio"],
  plan: ["Tell us the room", "Choose the clay and shade", "Receive the lamp made for you"],
  directCta: "Book a studio call",
  transitionalCta: "Read the care guide",
  stakes: "A forgettable room",
  success: "A room that feels finished and personal",
  searchStages: ["handmade ceramic lamps", "commission a table lamp"],
};

const brandscript = {
  oneLiner: "Handmade stoneware lamps for calm rooms.",
  segments: [segment],
};

const allFields = {
  businessName: fact("Atelier Harmonie"),
  services: fact(["Handmade stoneware lamps"]),
  location: fact("Lyon"),
  serviceArea: fact(["France"]),
  differentiators: fact(["Small-batch glazes"]),
  verifiedTrustEvidence: fact(["Studio visits by appointment"]),
  audienceMotivations: fact(["They want a room that feels personal"]),
  concerns: fact(["Will the lamp arrive assembled?"]),
  conversionGoals: fact(["Book a studio call"]),
  voice: fact("Warm and concrete."),
  prohibitedClaims: fact(["Never promise a guaranteed delivery date"]),
  market: fact("France"),
  audienceMarket: fact("France"),
  audienceMarkets: fact(["France"]),
  audienceLanguages: fact(["fr"]),
  ownerStatements: fact(["Every shade is turned by hand in our Lyon studio."]),
  brandscript: fact(brandscript),
};

const document = {
  schemaVersion: "business-knowledge/1",
  kind: "business_document",
  workspaceId: "workspace-1",
  projectId: "project-1",
  documentId: "business-profile",
  revision: 1,
  state: "working",
  updatedAt: "2026-12-22T10:00:00.000Z",
  acceptedRevision: null,
  fields: allFields,
};

describe("ownerStatements and brandscript fields", () => {
  it("accepts all 17 fields in both the strict schema and the published contract", () => {
    expect(businessKnowledgeFieldsSchema.parse(allFields)).toEqual(allFields);
    expect(validateContract(document), JSON.stringify(validateContract.errors)).toBe(true);
  });

  it("rejects a brandscript with a plan that is not exactly three steps in both schema and contract", () => {
    const badPlan = { ...allFields, brandscript: fact({ ...brandscript, segments: [{ ...segment, plan: ["One", "Two"] }] }) };
    expect(businessKnowledgeFieldsSchema.safeParse(badPlan).success).toBe(false);
    expect(validateContract({ ...document, fields: badPlan })).toBe(false);
  });

  it("accepts four segments and rejects five segments and extra nested properties", () => {
    const fourSegments = { ...allFields, brandscript: fact({ ...brandscript, segments: [segment, { ...segment, key: "s2" }, { ...segment, key: "s3" }, { ...segment, key: "s4" }] }) };
    expect(businessKnowledgeFieldsSchema.safeParse(fourSegments).success).toBe(true);
    expect(validateContract({ ...document, fields: fourSegments })).toBe(true);

    const fiveSegments = { ...allFields, brandscript: fact({ ...brandscript, segments: [segment, { ...segment, key: "s2" }, { ...segment, key: "s3" }, { ...segment, key: "s4" }, { ...segment, key: "s5" }] }) };
    expect(businessKnowledgeFieldsSchema.safeParse(fiveSegments).success).toBe(false);
    expect(validateContract({ ...document, fields: fiveSegments })).toBe(false);

    const extraKey = { ...allFields, brandscript: fact({ ...brandscript, segments: [{ ...segment, invented: true }] }) };
    expect(businessKnowledgeFieldsSchema.safeParse(extraKey).success).toBe(false);
    expect(validateContract({ ...document, fields: extraKey })).toBe(false);
  });

  it("keeps ownerStatements on the shared list-fact caps", () => {
    const tooMany = fact(Array.from({ length: 31 }, (_, index) => `Statement ${index}`));
    expect(businessKnowledgeFieldsSchema.safeParse({ ...allFields, ownerStatements: tooMany }).success).toBe(false);
    expect(validateContract({ ...document, fields: { ...allFields, ownerStatements: tooMany } })).toBe(false);
  });

  it("renders a nested brandscript readably on the business page", () => {
    const rendered = profileValue(brandscript);
    expect(rendered).toContain("One-liner: Handmade stoneware lamps for calm rooms.");
    expect(rendered).toContain("Segment 1: Design-led homeowner (remote-investor)");
    expect(rendered).toContain("desire: A lamp made for my room");
    expect(rendered).toContain("plan: Tell us the room -> Choose the clay and shade -> Receive the lamp made for you");
    expect(rendered).not.toContain("[object Object]");
  });
});
