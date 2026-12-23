import { describe, expect, it, vi } from "vitest";

import { buildSiteBrief } from "@/lib/site/brief";
import { businessKnowledgeFields, resolveSiteContext } from "@/lib/site/context";
import { isTrustedKnowledgeFact } from "@/lib/projects/business-knowledge-facts";

const owner = (value: unknown, publicationUse = "approved") => ({
  value,
  provenance: { kind: "owner_input", status: "owner_confirmed", originSystem: "weareheadless", actor: { type: "owner", id: "owner-1" } },
  publicationUse,
});

const observed = (value: unknown, status = "assumed", kind = "ai_observation") => ({
  value,
  provenance: { kind, status, originSystem: "crawlseo", actor: { type: "model", id: "crawler-extractor" } },
  publicationUse: "internal_only",
});

const brandscript = {
  oneLiner: "Handmade stoneware lamps for calm rooms.",
  segments: [{
    key: "remote-investor",
    name: "Design-led homeowner",
    desire: "A lamp that feels made for the room",
    problem: { external: "Rooms look flat", internal: "They worry it will look generic", philosophical: "A home should feel personal" },
    villain: "Mass-produced lighting",
    empathy: "We understand a room should feel like yours.",
    proof: ["Each shade is wheel-thrown in the studio"],
    plan: ["Tell us the room", "Choose the clay and shade", "Receive the lamp made for you"],
    directCta: "Book a studio call",
    transitionalCta: "Read the care guide",
    stakes: "A forgettable room, another showroom piece",
    success: "A room that feels finished and personal",
    searchStages: ["handmade ceramic lamps", "commission a table lamp"],
  }],
};

function fakeDb(fields: Record<string, unknown>, options: { revision?: number; acceptedRevision?: number | null; acceptedFields?: Record<string, unknown> } = {}) {
  const revision = options.revision ?? 1;
  const revisions = options.acceptedRevision != null && options.acceptedFields
    ? [
        { revision, fields },
        { revision: options.acceptedRevision, fields: options.acceptedFields },
      ]
    : [{ revision, fields }];
  const profile = { language: "en", topics: ["ceramic lamps"], audience: "Design-led homeowners", constraints: {} };
  return {
    site: { findUnique: vi.fn(async () => ({ id: "site-1", projectId: "proj-1", domain: "studio.example" })) },
    siteProfile: { findUnique: vi.fn(async () => profile) },
    researchPolicy: { findUnique: vi.fn(async () => ({ goals: ["more studio calls"] })) },
    businessKnowledgeDocument: {
      findUnique: vi.fn(async () => ({
        id: "doc-1",
        logicalId: "business-proj-1",
        revision,
        acceptedRevision: options.acceptedRevision ?? null,
        revisions,
      })),
    },
  };
}

describe("site brief trusted/unconfirmed split", () => {
  it("keeps an owner_confirmed fact trusted and an ai_observation fact in the unconfirmed block, dropping prohibited fields", async () => {
    const db = fakeDb({
      services: owner(["Handmade stoneware lamps"], "internal_only"),
      differentiators: observed(["Small-batch glazes"]),
      concerns: observed(["Does the lamp arrive assembled?"], "advised", "research_observation"),
      prohibitedClaims: owner(["Never promise a guarantee"], "prohibited"),
    });

    const brief = await buildSiteBrief(db as never, "site-1");

    expect(brief.facts).toEqual([
      expect.objectContaining({ field: "services", value: "Handmade stoneware lamps", status: "owner_confirmed", kind: "owner_input" }),
    ]);
    expect(brief.unconfirmedFacts).toEqual([
      expect.objectContaining({ field: "differentiators", value: "Small-batch glazes", status: "assumed", kind: "ai_observation" }),
      expect.objectContaining({ field: "concerns", value: "Does the lamp arrive assembled?", status: "advised", kind: "research_observation" }),
    ]);
    expect(brief.withheldFields).toEqual(["prohibitedClaims"]);
    expect(brief.facts.map((fact) => fact.field)).not.toContain("differentiators");
    expect(brief.unconfirmedFacts.map((fact) => fact.field)).not.toContain("prohibitedClaims");
  });

  it("treats every fact in the accepted revision as trusted, even when its provenance is an AI observation", async () => {
    const accepted = {
      services: observed(["Handmade stoneware lamps"], "assumed", "ai_observation"),
      location: observed(["Lyon"], "assumed", "ai_observation"),
    };
    const latest = {
      ...accepted,
      differentiators: observed(["Small-batch glazes"]),
    };
    const db = fakeDb(latest, { revision: 2, acceptedRevision: 1, acceptedFields: accepted });

    const brief = await buildSiteBrief(db as never, "site-1");

    expect(brief.facts.map((fact) => fact.field)).toEqual(["services", "location"]);
    expect(brief.unconfirmedFacts.map((fact) => fact.field)).toEqual(["differentiators"]);
  });

  it("keeps the accepted value trusted when a later working value is unconfirmed", async () => {
    const accepted = { services: observed(["Handmade stoneware lamps"]) };
    const latest = { services: observed(["AI guess: lamps and mirrors"], "advised", "research_observation") };
    const db = fakeDb(latest, { revision: 2, acceptedRevision: 1, acceptedFields: accepted });

    const brief = await buildSiteBrief(db as never, "site-1");

    expect(brief.facts).toEqual([expect.objectContaining({ field: "services", value: "Handmade stoneware lamps" })]);
    expect(brief.unconfirmedFacts).toEqual([expect.objectContaining({ field: "services", value: "AI guess: lamps and mirrors" })]);
  });

  it("renders a trusted brandscript compactly in the brief rather than as object text", async () => {
    const db = fakeDb({ brandscript: owner(brandscript) });

    const brief = await buildSiteBrief(db as never, "site-1");

    const fact = brief.facts.find((entry) => entry.field === "brandscript");
    expect(fact).toBeTruthy();
    expect(fact!.value).toContain("Handmade stoneware lamps for calm rooms.");
    expect(fact!.value).toContain("Design-led homeowner (remote-investor)");
    expect(fact!.value).toContain("plan: Tell us the room -> Choose the clay and shade -> Receive the lamp made for you");
    expect(fact!.value).not.toContain("[object Object]");
  });
});

describe("trusted knowledge reads", () => {
  it("returns only trusted fields from businessKnowledgeFields and ignores unconfirmed context values", async () => {
    const db = fakeDb({
      services: owner(["Handmade stoneware lamps"]),
      market: observed(["Unconfirmed market"]),
      location: owner(["Paris"]),
      differentiators: observed(["Small-batch glazes"]),
    });

    expect(Object.keys(await businessKnowledgeFields(db as never, "proj-1"))).toEqual(["services", "location"]);
    const context = await resolveSiteContext(db as never, "site-1");
    expect(context.location).toBe("Paris");
    expect(context.market).toBeNull();
  });

  it("trusts owner input and owner_confirmed provenance even outside an accepted revision", () => {
    expect(isTrustedKnowledgeFact(owner("Owner statement"))).toBe(true);
    expect(isTrustedKnowledgeFact(observed(["AI observation"]))).toBe(false);
    expect(isTrustedKnowledgeFact(observed(["Research proposal"], "advised", "research_observation"))).toBe(false);
    expect(isTrustedKnowledgeFact({
      value: "Platform declaration",
      provenance: { kind: "intake", status: "owner_confirmed", originSystem: "weareheadless", actor: { type: "service", id: "platform" } },
      publicationUse: "approved",
    })).toBe(true);
  });
});
