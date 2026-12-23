import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  researchRun: { findUnique: vi.fn(), count: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  researchPolicy: { findUnique: vi.fn() },
  $transaction: vi.fn(),
  $queryRaw: vi.fn(),
  researchFinding: { findMany: vi.fn() },
  researchAction: { findMany: vi.fn(), update: vi.fn() },
  saveResearchSources: vi.fn(),
  fetchGoogleNewsRssSearch: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ db: {
  $transaction: mocks.$transaction,
  $queryRaw: mocks.$queryRaw,
  researchPolicy: mocks.researchPolicy,
  researchRun: mocks.researchRun,
  researchFinding: mocks.researchFinding,
  researchAction: mocks.researchAction,
  crawl: { findFirst: vi.fn() },
  auditPage: { findMany: vi.fn() },
  site: { findUnique: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]) },
} }));
vi.mock("@/lib/research/providers/google-news-rss", () => ({ fetchGoogleNewsRssSearch: mocks.fetchGoogleNewsRssSearch }));
vi.mock("@/lib/research/service", () => ({
  createResearchAction: vi.fn(),
  createResearchFinding: vi.fn(),
  researchMonthBounds: vi.fn(() => ({ start: new Date("2026-10-01T00:00:00Z"), end: new Date("2026-11-01T00:00:00Z") })),
  saveResearchSources: mocks.saveResearchSources,
}));
vi.mock("@/lib/agent-tasks/service", () => ({ createAgentTaskForAction: vi.fn() }));
vi.mock("@/lib/research/content", () => ({ generateDraftForAction: vi.fn() }));
vi.mock("@/lib/research/automation", () => ({ autoAgentDecision: vi.fn() }));
vi.mock("@/lib/research/synthesizer", () => ({ synthesizeResearch: vi.fn() }));
vi.mock("@/lib/site/context", () => ({
  countryFromText: vi.fn(() => null),
  resolveSiteContext: vi.fn(async () => ({
    siteId: "site-1", projectId: "project-1", domain: "example.com",
    language: "en", country: "US", market: null, location: null,
    topics: [], audience: null,
    source: { language: "site_profile", country: "language", location: "unknown" },
  })),
}));
vi.mock("@/lib/connectors/events", () => ({ emitConnectorEvent: vi.fn() }));
vi.mock("@/lib/projects/business-knowledge-extract", () => ({
  ensureBusinessKnowledge: vi.fn(async () => ({ state: "existing", documentId: "business-1", revision: 1, extracted: [], contentLanguage: null })),
}));
vi.mock("@/lib/site/brief", () => ({
  buildSiteBrief: vi.fn(async () => ({
    siteId: "site-1", projectId: "project-1", domain: "example.com", language: "en", country: "US",
    market: null, audienceMarket: null, audienceCountry: null, audience: null,
    topics: [], goals: [], facts: [], unconfirmedFacts: [], withheldFields: [],
  })),
}));

import { runResearchRun } from "@/lib/research/runner";

describe("research provider capability reporting", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.researchRun.findUnique.mockResolvedValue({
      id: "run-web-only", status: "QUEUED", siteId: "site-1", policyRevision: 4,
      providerSet: ["web", "competitor"], recencyDays: 30, topics: ["topic"], brief: { language: "en" },
      // A stored plan skips the plan model call: this test is about how a run
      // reports the providers it was given, not about planning.
      plan: {
        schemaVersion: "research-plan/1", siteId: "site-1", domain: "example.com",
        generatedAt: "2026-12-01T00:00:00.000Z", language: "en", market: null, audience: null,
        questions: [
          { id: "q1", lens: "demand", question: "Where is demand moving?", whyNow: "High season starts",
            segment: null, horizon: "90d", sources: ["first_party"], queries: ["topic"], competitors: [],
            decision: "Publish the pre-season page", successMeasure: "Page live in December" },
          { id: "q2", lens: "competitor", question: "Who ranks for the query set?", whyNow: "Competitors moved",
            segment: null, horizon: "90d", sources: ["competitor"], queries: ["competitor query"], competitors: [],
            decision: "Choose the gap to close", successMeasure: "One gap page published" },
          { id: "q3", lens: "offer", question: "Which offer fits the demand?", whyNow: "Buying season starts",
            segment: null, horizon: "90d", sources: ["first_party"], queries: ["who fixes my site"], competitors: [],
            decision: "Answer the first objection", successMeasure: "Objection answered on the page" },
        ],
        exclusions: [], notes: null,
      },
      site: { id: "site-1", domain: "example.com", projectId: "project-1",
        project: { researchBudgetTimeZone: "UTC" }, connectorBinding: null,
        siteProfile: { constraints: {} },
        researchPolicy: { revision: 4, enabled: true, providers: ["web", "competitor"], monthlyBudget: 9,
          maxSources: 30, recencyDays: 30, autoDraft: false, autoAgent: false } },
      findings: [],
    });
    mocks.researchRun.count.mockResolvedValue(1);
    mocks.researchRun.updateMany.mockResolvedValue({ count: 1 });
    mocks.researchRun.update.mockResolvedValue({});
    mocks.researchPolicy.findUnique.mockResolvedValue({ enabled: true });
    mocks.$transaction.mockImplementation(async (callback) => callback({
      $queryRaw: mocks.$queryRaw,
      researchPolicy: mocks.researchPolicy,
      researchRun: mocks.researchRun,
    }));
    mocks.researchFinding.findMany.mockResolvedValue([]);
    mocks.researchAction.findMany.mockResolvedValue([]);
    mocks.saveResearchSources.mockResolvedValue([]);
    mocks.fetchGoogleNewsRssSearch.mockResolvedValue([]);
  });

  it("reports unimplemented providers without substituting news RSS", async () => {
    await runResearchRun("run-web-only");

    expect(mocks.researchRun.update).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { id: "run-web-only" },
      data: expect.objectContaining({
        status: "PARTIAL",
        report: expect.objectContaining({
          providers: [],
          requested_providers: ["web", "competitor"],
          // competitor is implemented now; only web remains unsupported.
          unsupported_providers: ["web"],
          source_errors: expect.arrayContaining([
            expect.stringContaining("web: general web search is not implemented"),
            expect.stringContaining("competitor: DataForSEO locale could not be resolved"),
            expect.stringContaining("quality: no sources passed"),
          ]),
        }),
      }),
    }));
    expect(mocks.fetchGoogleNewsRssSearch).not.toHaveBeenCalled();
  });
});
