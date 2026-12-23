import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  researchAction: { findUnique: vi.fn() },
  crawl: { findFirst: vi.fn() },
  auditPage: { findMany: vi.fn() },
  businessKnowledgeDocument: { findUnique: vi.fn() },
}));

vi.mock("@/lib/db", () => ({ db: mocks }));

import { buildEditorialBrief } from "@/lib/editorial-service/brief";

const ownerFact = (value: unknown) => ({
  value,
  provenance: { kind: "owner_input", status: "owner_confirmed", originSystem: "weareheadless", actor: { type: "owner", id: "owner-1" } },
  publicationUse: "approved",
});

const observedFact = (value: unknown) => ({
  value,
  provenance: { kind: "ai_observation", status: "assumed", originSystem: "crawlseo", actor: { type: "model", id: "extractor" } },
  publicationUse: "internal_only",
});

function fillAction() {
  mocks.researchAction.findUnique.mockResolvedValue({
    id: "action-1",
    revision: 1,
    primaryQuery: "retapisser un fauteuil",
    title: "Retapisser un fauteuil",
    recommendation: "Expliquer les étapes du retapissage.",
    targetUrl: "/post/retapisser-un-fauteuil",
    evidence: {},
    site: {
      id: "site-1",
      domain: "atelier.example",
      projectId: "proj-1",
      siteProfile: {
        language: "fr",
        country: "France",
        audience: "Particuliers",
        topics: ["tissage"],
        services: ["Service du profil"],
      },
      siteDeliveryConfig: { bridgeAlias: "atelier-fr", adapters: ["wix_blog"], enabled: true },
    },
  });
  mocks.crawl.findFirst.mockResolvedValue({ id: "crawl-1", finishedAt: new Date("2026-12-01T00:00:00Z") });
  mocks.auditPage.findMany.mockResolvedValue([
    { url: "https://atelier.example/", title: "Atelier", wordCount: 800, statusCode: 200 },
    { url: "https://atelier.example/post/retapisser-un-fauteuil", title: "Retapisser un fauteuil", wordCount: 1200, statusCode: 200 },
    { url: "https://atelier.example/les-tissus", title: "Les tissus", wordCount: 700, statusCode: 200 },
  ]);
}

function knowledge(fields: Record<string, unknown>) {
  return { revision: 1, acceptedRevision: null, revisions: [{ revision: 1, fields }] };
}

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("editorial brief business knowledge", () => {
  it("prefers trusted knowledge services and voice over the site profile and env", async () => {
    fillAction();
    vi.stubEnv("EDITORIAL_VOICE", "Env voice");
    mocks.businessKnowledgeDocument.findUnique.mockResolvedValue(knowledge({
      businessName: ownerFact("Atelier Harmonie"),
      services: ownerFact(["Restauration de siège", "Restauration d'abat-jour"]),
      voice: ownerFact("Chaleureux et précis."),
      differentiators: observedFact(["Fait main"]),
    }));

    const { brief } = await buildEditorialBrief({ actionId: "action-1" });

    expect(brief.voice).toBe("Chaleureux et précis.");
    expect(brief.business).toMatchObject({
      name: "Atelier Harmonie",
      services: ["Restauration de siège", "Restauration d'abat-jour"],
    });
  });

  it("falls back to SiteProfile services and EDITORIAL_VOICE when knowledge holds only unconfirmed observations", async () => {
    fillAction();
    vi.stubEnv("EDITORIAL_VOICE", "Env voice");
    mocks.businessKnowledgeDocument.findUnique.mockResolvedValue(knowledge({
      services: observedFact(["Service proposé par l'IA"]),
      voice: observedFact("Voix devinée"),
    }));

    const { brief } = await buildEditorialBrief({ actionId: "action-1" });

    expect(brief.voice).toBe("Env voice");
    expect(brief.business).toMatchObject({ services: ["Service du profil"] });
  });
});
