import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  researchAction: { findUnique: vi.fn() },
  crawl: { findFirst: vi.fn() },
  auditPage: { findMany: vi.fn() },
  businessKnowledgeDocument: { findUnique: vi.fn() },
  siteProfile: { findUnique: vi.fn() },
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

function storyMapFor(url: string, role = "guide", segments = ["heritage-owners"]) {
  const stage = role === "guide" ? "compare" : role === "action" ? "buy" : "buy";
  return {
    version: 1,
    proposedBy: "ai",
    model: "fixture",
    generatedAt: "2026-12-22T10:00:00.000Z",
    jobs: [{
      slug: "fixture-job",
      statement: "I want the page the fixture describes",
      who: "buyer",
      stage,
      language: "fr",
      market: { scope: "national", places: ["France"] },
      businessFit: "serves",
      topic: {
        name: "Fixture topic",
        kind: "market",
        intent: "commercial",
        relevance: "high",
        coverageKind: "service",
        offerKey: "Fixture offer",
        needTerms: ["fixture"],
        localIntent: [],
        actionHint: "",
      },
      queries: [],
      page: url,
      segments,
      reason: "fixture job",
    }],
    verdicts: [],
    summary: null,
    pageTypeRules: [],
    excludePaths: [],
    pageJobs: [],
    newsQueries: [],
    counts: { queries: 0, sent: 0, assigned: 0, unassigned: 0, deferred: 0, judged: 0, carried: 0 },
  };
}

function fillAction() {
  mocks.siteProfile.findUnique.mockResolvedValue(null);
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

  function brandscriptValue() {
    return {
      oneLiner: "Retapisser un fauteuil pour lui redonner sa place.",
      segments: [
        {
          key: "heritage-owners",
          name: "Propriétaires attachés à leur mobilier",
          desire: "Garder un fauteuil qui a une histoire",
          problem: { external: "Le tissu est usé", internal: "Je crains de devoir m'en séparer", philosophical: "Un meuble ancien mérite d'être sauvé" },
          empathy: "Nous comprenons l'attachement à un meuble de famille.",
          proof: ["Chaque siège est retapissé à la main dans l'atelier [ownerStatements:0]"],
          plan: ["Décrire le siège", "Choisir le tissu", "Récupérer le fauteuil restauré"],
          directCta: "Demander un devis",
          transitionalCta: "Lire le guide des tissus",
          stakes: "Un fauteuil oublié au grenier",
          success: "Un fauteuil qui se transmet encore",
          searchStages: ["retapisser un fauteuil"],
        },
      ],
    };
  }

  it("carries the matched segment slice from the story map, direct CTA, trusted proof pool, prohibited claims and checklist", async () => {
    fillAction();
    mocks.siteProfile.findUnique.mockResolvedValue({
      constraints: { jobMap: storyMapFor("https://atelier.example/post/retapisser-un-fauteuil") },
    });
    mocks.businessKnowledgeDocument.findUnique.mockResolvedValue(knowledge({
      brandscript: ownerFact(brandscriptValue()),
      ownerStatements: ownerFact(["Chaque siège est retapissé à la main dans l'atelier."]),
      verifiedTrustEvidence: ownerFact(["Atelier ouvert depuis 1988"]),
      prohibitedClaims: { value: ["Ne jamais promettre un délai garanti"], provenance: { kind: "owner_input", status: "owner_confirmed" }, publicationUse: "prohibited" },
      services: ownerFact(["Restauration de siège"]),
    }));

    const { brief } = await buildEditorialBrief({ actionId: "action-1" });
    const brandscript = brief.brandscript as Record<string, unknown>;

    expect(brandscript).toMatchObject({
      status: "trusted",
      label: "owner-accepted brandscript (trusted)",
      segmentKey: "heritage-owners",
      matchedBy: "page-map",
      cta: { kind: "direct", text: "Demander un devis" },
      prohibitedClaims: ["Ne jamais promettre un délai garanti"],
    });
    expect(brandscript.proofPool).toEqual([
      "Atelier ouvert depuis 1988",
      "Chaque siège est retapissé à la main dans l'atelier.",
      "Chaque siège est retapissé à la main dans l'atelier [ownerStatements:0]",
    ]);
    expect((brandscript.segment as Record<string, unknown>).directCta).toBe("Demander un devis");
    expect((brandscript.checklist as unknown[]).length).toBe(7);
  });

  it("gives an answer-first AEO article only guide proof and the transitional CTA", async () => {
    fillAction();
    mocks.siteProfile.findUnique.mockResolvedValue({
      constraints: { jobMap: storyMapFor("https://atelier.example/post/retapisser-un-fauteuil") },
    });
    mocks.researchAction.findUnique.mockResolvedValue({
      id: "action-1",
      revision: 1,
      kind: "create_article",
      format: "article",
      primaryQuery: "retapisser un fauteuil",
      title: "Retapisser un fauteuil",
      recommendation: "Expliquer les étapes du retapissage.",
      targetUrl: "/post/retapisser-un-fauteuil",
      evidence: { intent: "informational" },
      site: {
        id: "site-1",
        domain: "atelier.example",
        projectId: "proj-1",
        siteProfile: { language: "fr", country: "France", audience: "Particuliers", topics: ["tissage"], services: [] },
        siteDeliveryConfig: { bridgeAlias: "atelier-fr", adapters: ["wix_blog"], enabled: true },
      },
    });
    mocks.businessKnowledgeDocument.findUnique.mockResolvedValue(knowledge({
      brandscript: ownerFact(brandscriptValue()),
      ownerStatements: ownerFact(["Chaque siège est retapissé à la main dans l'atelier."]),
      verifiedTrustEvidence: ownerFact(["Atelier ouvert depuis 1988"]),
    }));

    const { brief } = await buildEditorialBrief({ actionId: "action-1" });
    const brandscript = brief.brandscript as Record<string, unknown>;
    expect(brandscript).toMatchObject({
      answerFirst: true,
      cta: { kind: "transitional", text: "Lire le guide des tissus" },
    });
    expect(brandscript.segment).toEqual({
      key: "heritage-owners",
      name: "Propriétaires attachés à leur mobilier",
      proof: ["Chaque siège est retapissé à la main dans l'atelier [ownerStatements:0]"],
      transitionalCta: "Lire le guide des tissus",
    });
    expect(brandscript.proofPool).toContain("Chaque siège est retapissé à la main dans l'atelier.");
  });

  it("gives no segment when no story map places the page", async () => {
    fillAction();
    mocks.researchAction.findUnique.mockResolvedValue({
      id: "action-1",
      revision: 1,
      primaryQuery: null,
      title: "Strengthen the luxury page",
      recommendation: "Ajouter des preuves locales.",
      targetUrl: "https://atelier.example/maison-de-luxe",
      evidence: {},
      site: {
        id: "site-1",
        domain: "atelier.example",
        projectId: "proj-1",
        siteProfile: { language: "fr", country: "France", audience: "Particuliers", topics: ["tissage"], services: [] },
        siteDeliveryConfig: { bridgeAlias: "atelier-fr", adapters: ["wix_blog"], enabled: true },
      },
    });
    mocks.businessKnowledgeDocument.findUnique.mockResolvedValue(knowledge({
      brandscript: ownerFact(brandscriptValue()),
    }));

    const { brief } = await buildEditorialBrief({ actionId: "action-1" });
    expect(brief.brandscript).toMatchObject({
      segmentKey: null,
      segment: null,
      cta: null,
      matchedBy: "none",
    });
  });

  it("labels an AI brandscript draft unconfirmed and keeps its proof lines out of the trusted pool", async () => {
    fillAction();
    mocks.businessKnowledgeDocument.findUnique.mockResolvedValue(knowledge({
      brandscript: observedFact(brandscriptValue()),
      ownerStatements: ownerFact(["Chaque siège est retapissé à la main dans l'atelier."]),
      verifiedTrustEvidence: ownerFact(["Atelier ouvert depuis 1988"]),
    }));

    const { brief } = await buildEditorialBrief({ actionId: "action-1" });
    const brandscript = brief.brandscript as Record<string, unknown>;
    expect(brandscript).toMatchObject({
      status: "unconfirmed",
      label: "draft story, unconfirmed",
      segmentKey: null,
      segment: null,
      matchedBy: "none",
    });
    expect(brandscript.proofPool).toEqual([
      "Atelier ouvert depuis 1988",
      "Chaque siège est retapissé à la main dans l'atelier.",
    ]);
  });
});
