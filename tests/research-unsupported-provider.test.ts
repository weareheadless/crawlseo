import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  researchRun: { findUnique: vi.fn(), count: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  researchPolicy: { findUnique: vi.fn() },
  $transaction: vi.fn(),
  $queryRaw: vi.fn(),
  researchFinding: { findMany: vi.fn() },
  researchAction: { findMany: vi.fn(), update: vi.fn() },
  evidenceRecord: { findMany: vi.fn() },
  saveResearchSources: vi.fn(),
  fetchGoogleNewsRssSearch: vi.fn(),
  fetchBuyerVoiceSources: vi.fn(),
  fetchDataForSeoCompetitorSources: vi.fn(),
  resolveDataForSeoLocale: vi.fn(),
  reusableResearchSources: vi.fn(),
  claimResearchDispatch: vi.fn(),
  releaseResearchDispatch: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ db: {
  $transaction: mocks.$transaction,
  $queryRaw: mocks.$queryRaw,
  researchPolicy: mocks.researchPolicy,
  researchRun: mocks.researchRun,
  researchFinding: mocks.researchFinding,
  researchAction: mocks.researchAction,
  evidenceRecord: mocks.evidenceRecord,
  researchSource: { findMany: vi.fn(async () => []) },
  crawl: { findFirst: vi.fn() },
  auditPage: { findMany: vi.fn() },
  site: { findUnique: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]) },
} }));
vi.mock("@/lib/research/providers/google-news-rss", () => ({ fetchGoogleNewsRssSearch: mocks.fetchGoogleNewsRssSearch }));
vi.mock("@/lib/research/providers/buyer-voice", () => ({ fetchBuyerVoiceSources: mocks.fetchBuyerVoiceSources }));
vi.mock("@/lib/research/providers/dataforseo-competitor", () => ({ fetchDataForSeoCompetitorSources: mocks.fetchDataForSeoCompetitorSources }));
vi.mock("@/lib/dataforseo/client", () => ({ resolveDataForSeoLocale: mocks.resolveDataForSeoLocale }));
vi.mock("@/lib/research/service", () => ({
  createResearchAction: vi.fn(),
  createResearchFinding: vi.fn(),
  researchMonthBounds: vi.fn(() => ({ start: new Date("2026-10-01T00:00:00Z"), end: new Date("2026-11-01T00:00:00Z") })),
  saveResearchSources: mocks.saveResearchSources,
  reusableResearchSources: mocks.reusableResearchSources,
  claimResearchDispatch: mocks.claimResearchDispatch,
  releaseResearchDispatch: mocks.releaseResearchDispatch,
}));
vi.mock("@/lib/research/knowledge-proposal", () => ({ proposeKnowledgeFromResearch: vi.fn(async () => null) }));
vi.mock("@/lib/research/finding-evidence", () => ({ bridgeFindingsToEvidence: vi.fn(async () => null) }));
vi.mock("@/lib/recommendation/reassess", () => ({ reassessProjectRecommendations: vi.fn(async () => null) }));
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
    market: null, audienceMarket: "United States", audienceCountry: "US", audience: null,
    topics: [], goals: [], facts: [], unconfirmedFacts: [], withheldFields: [],
  })),
}));

import { runResearchRun } from "@/lib/research/runner";

const runFixture = {
  id: "run-web-only", status: "QUEUED", kind: "MARKET", trigger: "MANUAL",
  siteId: "site-1", policyRevision: 4,
  providerSet: ["web", "competitor"], recencyDays: 30, topics: ["topic"], brief: { language: "en" },
  // Stored plan skips the plan model. These tests exercise collection and reporting.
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
};

describe("research provider capability reporting", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.researchRun.findUnique.mockResolvedValue(runFixture);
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
    mocks.fetchBuyerVoiceSources.mockResolvedValue({ sources: [], notes: [] });
    mocks.resolveDataForSeoLocale.mockResolvedValue(null);
    mocks.fetchDataForSeoCompetitorSources.mockResolvedValue([]);
    mocks.evidenceRecord.findMany.mockReset().mockResolvedValue([]);
    mocks.reusableResearchSources.mockResolvedValue([]);
    mocks.claimResearchDispatch.mockResolvedValue("owner");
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

  it.each(["QUEUED", "RUNNING"])("defers missing scheduled competitor coverage without paid dispatch from %s", async (status) => {
    mocks.researchRun.findUnique.mockResolvedValue({
      ...runFixture, trigger: "SCHEDULED", status, projectId: "project-1", providerSet: ["competitor", "news", "voice"],
      plan: {
        ...runFixture.plan,
        questions: runFixture.plan.questions.map((question) => question.id === "q3"
          ? { ...question, lens: "voice", sources: ["community", "news"] }
          : question),
      },
    });

    await runResearchRun(runFixture.id);

    expect(mocks.resolveDataForSeoLocale).not.toHaveBeenCalled();
    expect(mocks.fetchDataForSeoCompetitorSources).not.toHaveBeenCalled();
    expect(mocks.fetchGoogleNewsRssSearch).toHaveBeenCalledOnce();
    expect(mocks.fetchBuyerVoiceSources).toHaveBeenCalledOnce();
    expect(mocks.reusableResearchSources).toHaveBeenCalledWith(expect.objectContaining({ projectId: "project-1", siteId: "site-1" }));
    expect(mocks.researchRun.update).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        status: "PARTIAL",
        report: expect.objectContaining({
          competitor_coverage: {
            locale: "en:2840", reused: [], no_competitor_ahead: [],
            deferred: [{ query: "competitor query", reason: expect.stringContaining("no fresh, attributable") }],
          },
        }),
      }),
    }));
  });

  it("reuses only attributable, fresh rows from the site's exact locale and reports measured zero separately", async () => {
    const observedAt = new Date(Date.now() - 86_400_000);
    const rank = {
      id: "rank-1", siteId: "site-1", projectId: "project-1", kind: "competitor_rank", observedAt,
      rawResponseId: "raw-1",
      dimensions: { query: "COMPETITOR  QUERY", locale: "en:2840", domain: "ranked.example", url: "https://ranked.example/page", rankAbsolute: 2 },
    };
    const rows = [
      rank,
      { ...rank, id: "sibling", siteId: "site-2" },
      { ...rank, id: "other-project", projectId: "project-2" },
      { ...rank, id: "other-market", dimensions: { ...rank.dimensions, locale: "en:2826", query: "unmeasured query" } },
      { ...rank, id: "other-language", dimensions: { ...rank.dimensions, locale: "es:2840" } },
      { ...rank, id: "old", observedAt: new Date(0) },
      { ...rank, id: "wrapper", dimensions: { ...rank.dimensions, domain: "google.com", url: "https://google.com/goto" } },
      { ...rank, id: "own", dimensions: { ...rank.dimensions, domain: "shop.example.com", url: "https://shop.example.com/" } },
      { ...rank, id: "zero", kind: "serp_snapshot", dimensions: { query: "no-one ahead", locale: "en:2840", competitorCovered: "false" } },
      { ...rank, id: "empty-serp", kind: "serp_snapshot", dimensions: { query: "unmeasured query", locale: "en:2840" } },
    ];
    mocks.evidenceRecord.findMany.mockImplementation(async ({ where }) => rows.filter((row) =>
      row.siteId === where.siteId && row.projectId === where.projectId &&
      row.dimensions.locale === where.dimensions.equals && row.observedAt >= where.observedAt.gte));
    mocks.researchRun.findUnique.mockResolvedValue({
      ...runFixture, trigger: "SCHEDULED", projectId: "project-1", providerSet: ["competitor"],
      plan: { ...runFixture.plan, questions: runFixture.plan.questions.map((q) => q.id === "q2"
        ? { ...q, queries: ["competitor query", "no-one ahead", "unmeasured query"] } : q) },
    });
    mocks.researchFinding.findMany.mockResolvedValue([{ id: "already-synthesized" }]);
    mocks.saveResearchSources.mockImplementation(async (_runId, sources) => sources);

    await runResearchRun(runFixture.id);

    expect(mocks.evidenceRecord.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      siteId: "site-1", projectId: "project-1", supersededById: null,
      dimensions: { path: ["locale"], equals: "en:2840" },
      rawResponse: { is: { provider: "dataforseo", product: "serp", status: "succeeded", locale: "en:2840" } },
    }) }));
    expect(mocks.resolveDataForSeoLocale).not.toHaveBeenCalled();
    expect(mocks.fetchDataForSeoCompetitorSources).not.toHaveBeenCalled();
    expect(mocks.saveResearchSources).toHaveBeenCalledWith(runFixture.id, [expect.objectContaining({
      url: "https://ranked.example/page", publishedAt: observedAt.toISOString(),
      metadata: expect.objectContaining({ evidence_id: "rank-1", raw_response_id: "raw-1", reused: true }),
    })]);
    expect(mocks.researchRun.update).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "PARTIAL", report: expect.objectContaining({
        competitor_coverage: {
          locale: "en:2840", reused: ["competitor query"],
          no_competitor_ahead: [{ query: "no-one ahead", evidence_ids: ["zero"] }],
          deferred: [{ query: "unmeasured query", reason: expect.stringContaining("no fresh, attributable") }],
        },
      }) }),
    }));
  });

  it("preserves direct locale resolution and collection for an explicit manual competitor run", async () => {
    mocks.researchRun.findUnique.mockResolvedValue({ ...runFixture, projectId: "project-1", providerSet: ["competitor"] });
    mocks.resolveDataForSeoLocale.mockResolvedValue({ languageCode: "en", locationCode: 2840 });

    await runResearchRun(runFixture.id);

    expect(mocks.resolveDataForSeoLocale).toHaveBeenCalledWith("project-1", "en", "US");
    expect(mocks.fetchDataForSeoCompetitorSources).toHaveBeenCalledWith(expect.objectContaining({
      projectId: "project-1", queries: ["competitor query"], languageCode: "en", locationCode: 2840,
    }));
    expect(mocks.evidenceRecord.findMany).not.toHaveBeenCalled();
  });
});
