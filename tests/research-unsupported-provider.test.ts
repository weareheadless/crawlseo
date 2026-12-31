import { beforeEach, describe, expect, it, vi } from "vitest";
import { ResearchDispatchError } from "@/lib/research/dispatch-authority";

const mocks = vi.hoisted(() => ({
  researchRun: { findUnique: vi.fn(), count: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  researchPolicy: { findUnique: vi.fn() },
  $transaction: vi.fn(),
  $queryRaw: vi.fn(),
  researchFinding: { findMany: vi.fn() },
  researchSource: { findMany: vi.fn() },
  researchAction: { findMany: vi.fn(), update: vi.fn() },
  evidenceRecord: { findMany: vi.fn() },
  saveResearchSources: vi.fn(),
  fetchGoogleNewsRssSearch: vi.fn(),
  fetchBuyerVoiceSources: vi.fn(),
  fetchDataForSeoCompetitorSources: vi.fn(),
  resolveDataForSeoLocale: vi.fn(),
  reusableResearchSources: vi.fn(),
  bridgeFindingsToEvidence: vi.fn(),
  reassessProjectRecommendations: vi.fn(),
  synthesizeResearch: vi.fn(),
  synthesizeNewsTakes: vi.fn(),
  claimResearchDispatch: vi.fn(),
  releaseResearchDispatch: vi.fn(),
  txResearchRunCount: vi.fn(),
  txJobFindUnique: vi.fn(),
  loadResearchPlanInput: vi.fn(),
  buildResearchPlan: vi.fn(),
}));

vi.mock("@/lib/research/plan-context", () => ({ loadResearchPlanInput: mocks.loadResearchPlanInput }));
vi.mock("@/lib/research/plan", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/research/plan")>(),
  buildResearchPlan: mocks.buildResearchPlan,
}));
vi.mock("@/lib/db", () => ({ db: {
  $transaction: mocks.$transaction,
  $queryRaw: mocks.$queryRaw,
  researchPolicy: mocks.researchPolicy,
  researchRun: mocks.researchRun,
  researchFinding: mocks.researchFinding,
  researchAction: mocks.researchAction,
  evidenceRecord: mocks.evidenceRecord,
  researchSource: mocks.researchSource,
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
  saveResearchSources: mocks.saveResearchSources,
  reusableResearchSources: mocks.reusableResearchSources,
  claimResearchDispatch: mocks.claimResearchDispatch,
  releaseResearchDispatch: mocks.releaseResearchDispatch,
}));
vi.mock("@/lib/research/knowledge-proposal", () => ({ proposeKnowledgeFromResearch: vi.fn(async () => null) }));
vi.mock("@/lib/research/finding-evidence", () => ({ bridgeFindingsToEvidence: mocks.bridgeFindingsToEvidence }));
vi.mock("@/lib/recommendation/reassess", () => ({ reassessProjectRecommendations: mocks.reassessProjectRecommendations }));
vi.mock("@/lib/agent-tasks/service", () => ({ createAgentTaskForAction: vi.fn() }));
vi.mock("@/lib/research/content", () => ({ generateDraftForAction: vi.fn() }));
vi.mock("@/lib/research/automation", () => ({ autoAgentDecision: vi.fn() }));
vi.mock("@/lib/research/synthesizer", () => ({
  synthesizeResearch: mocks.synthesizeResearch,
  synthesizeNewsTakes: mocks.synthesizeNewsTakes,
  collectNewsTakeCandidates: vi.fn(() => ({ candidates: [], alreadyWritten: 0 })),
}));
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
  createdAt: new Date("2026-12-01T00:00:00Z"), promptVersion: "research-v1",
  siteId: "site-1", projectId: "project-1", policyRevision: 4,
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
    mocks.researchPolicy.findUnique.mockResolvedValue(runFixture.site.researchPolicy);
    mocks.$transaction.mockImplementation(async (callback) => callback({
      $queryRaw: mocks.$queryRaw,
      site: { findUnique: vi.fn().mockResolvedValue({ projectId: runFixture.projectId, retiredAt: null }) },
      researchPolicy: mocks.researchPolicy,
      researchRun: { ...mocks.researchRun, count: mocks.txResearchRunCount },
      job: { findUnique: mocks.txJobFindUnique },
    }));
    mocks.researchFinding.findMany.mockResolvedValue([]);
    mocks.researchSource.findMany.mockResolvedValue([]);
    mocks.researchAction.findMany.mockResolvedValue([]);
    mocks.saveResearchSources.mockResolvedValue([]);
    mocks.fetchGoogleNewsRssSearch.mockResolvedValue([]);
    mocks.fetchBuyerVoiceSources.mockResolvedValue({ sources: [], notes: [] });
    mocks.resolveDataForSeoLocale.mockResolvedValue(null);
    mocks.fetchDataForSeoCompetitorSources.mockResolvedValue([]);
    mocks.evidenceRecord.findMany.mockReset().mockResolvedValue([]);
    mocks.reusableResearchSources.mockResolvedValue([]);
    mocks.claimResearchDispatch.mockResolvedValue("owner");
    mocks.releaseResearchDispatch.mockResolvedValue(undefined);
    mocks.bridgeFindingsToEvidence.mockResolvedValue({
      findings: 1, stored: 1, actionable: 0, assessed: 0, assessmentFailures: [],
    });
    mocks.reassessProjectRecommendations.mockResolvedValue(null);
    mocks.synthesizeResearch.mockResolvedValue({
      findings: [], actions: [], rejected: [], droppedDemandQueries: [], briefs: {}, unplannedFindings: [],
      truncations: {},
    });
    mocks.synthesizeNewsTakes.mockResolvedValue({ takes: [], failed: [], dropped: 0 });
    mocks.txResearchRunCount.mockResolvedValue(0);
    mocks.txJobFindUnique.mockResolvedValue({ id: "job-1" });
  });

  it("reports unimplemented providers without substituting news RSS", async () => {
    await runResearchRun("run-web-only");

    expect(mocks.researchRun.update).toHaveBeenLastCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "run-web-only", status: "RUNNING", dispatchAttempt: 0, dispatchJobKey: null }),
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

  it("keeps the original plan model, excluded inputs and search coverage across two interrupted workers", async () => {
    const run = { ...runFixture, plan: null, providerSet: ["news"] };
    const plan = {
      ...runFixture.plan,
      questions: runFixture.plan.questions.map(q => q.id === "q1" ? { ...q, sources: ["news"] } : q),
    };
    mocks.researchRun.findUnique.mockResolvedValue(run);
    mocks.loadResearchPlanInput.mockResolvedValueOnce({
      signals: {
        topQueries: [], topQueryCount: 4, topPages: [], topPageCount: 0, priorFindings: [],
        searchObservations: {
          items: [{ surface: "people_also_ask" }],
          coverage: { rows: 11, excludedRows: 1, invalidItems: 0, omitted: { people_also_ask: 2, google_ai_overview: 7 } },
        },
      },
    });
    const investigation = { reads: [{ tool: "gsc", ids: ["query"] }], inference: [{ costMicros: 0 }] };
    mocks.buildResearchPlan.mockResolvedValueOnce({ plan, investigation, model: "planner-1", dropped: ["duplicate question"] });
    const lease = { jobId: "job-1", workerId: "worker-1", attempt: 1 };
    mocks.researchRun.update.mockImplementationOnce(async ({ data }) => {
      mocks.researchRun.findUnique.mockResolvedValue(null);
      return data;
    });
    await expect(runResearchRun(run.id, { lease })).rejects.toThrow("RESEARCH_RUN_DISPATCH_LOST");
    expect(mocks.fetchGoogleNewsRssSearch).not.toHaveBeenCalled();
    const planned = mocks.researchRun.update.mock.calls[0][0].data;
    const coverage = ["plan: 11 search evidence rows; 1 excluded, 0 invalid items; 1 People Also Ask questions (2 omitted), 0 AI Overviews (7 omitted)."];
    const planning = { investigation, model: "planner-1", dropped_by_model: ["duplicate question"], coverage };
    const truncations = { plan_queries: 4, plan_people_also_ask: 2, plan_ai_overviews: 7 };
    expect(planned).toMatchObject({ stage: "planned", plan, report: { checkpoint: "planned", plan: planning, truncations } });

    const running = { ...run, ...planned, status: "RUNNING", dispatchAttempt: 1 };
    mocks.researchRun.findUnique.mockResolvedValue(running);
    const saved = { id: "stored", provider: "google_news_rss", contentHash: "stored-hash" };
    mocks.saveResearchSources.mockResolvedValueOnce([saved]);
    mocks.researchRun.update.mockImplementation(async ({ data }) => {
      if (data.report?.checkpoint === "synthesized") mocks.researchRun.findUnique.mockResolvedValue(null);
      return data;
    });
    await expect(runResearchRun(run.id, { lease: { ...lease, workerId: "worker-2", attempt: 2 } }))
      .rejects.toThrow("RESEARCH_RUN_DISPATCH_LOST");
    expect(mocks.saveResearchSources.mock.calls[0][3]).toMatchObject({
      checkpoint: "collected", plan: planning, provider_notes: coverage, truncations,
    });
    const synthesized = mocks.researchRun.update.mock.calls.at(-1)![0].data.report;
    expect(synthesized).toMatchObject({ checkpoint: "synthesized", plan: planning, provider_notes: coverage, truncations });
    mocks.researchRun.findUnique.mockResolvedValue({ ...running, dispatchAttempt: 2, report: synthesized });
    mocks.researchSource.findMany.mockResolvedValueOnce([saved]);
    await runResearchRun(run.id, { lease: { ...lease, workerId: "worker-3", attempt: 3 } });
    expect(mocks.researchRun.update.mock.calls.at(-1)![0].data.report).toMatchObject({
      plan: { ...planning, origin: "stored" }, truncations, provider_notes: [...coverage, expect.stringContaining("Recovery reused")],
    });
    expect(mocks.loadResearchPlanInput).toHaveBeenCalledOnce();
    expect(mocks.buildResearchPlan).toHaveBeenCalledOnce();
    expect(mocks.fetchGoogleNewsRssSearch).toHaveBeenCalledOnce();
    expect(mocks.synthesizeResearch).toHaveBeenCalledOnce();
  });

  it("uses the checkpoint under the claim lock when the initial read missed a same-millisecond update", async () => {
    const running = { ...runFixture, providerSet: ["competitor"], status: "RUNNING", dispatchAttempt: 1, updatedAt: new Date() };
    mocks.researchRun.findUnique.mockResolvedValueOnce({ ...running, plan: null, report: null }).mockResolvedValue({
      ...running, report: { checkpoint: "synthesized", synthesis: { findings: [] }, plan: { model: "saved" } },
    });
    mocks.researchSource.findMany.mockResolvedValueOnce([{ id: "saved", provider: "dataforseo_serp" }]);
    await runResearchRun(running.id, { lease: { jobId: "job-1", workerId: "worker-2", attempt: 2 } });
    expect(mocks.buildResearchPlan).not.toHaveBeenCalled();
    expect(mocks.fetchDataForSeoCompetitorSources).not.toHaveBeenCalled();
    expect(mocks.synthesizeResearch).not.toHaveBeenCalled();
    expect(mocks.researchRun.update.mock.calls.at(-1)![0].data.report).toMatchObject({
      plan: { origin: "stored", model: "saved" }, synthesis: { findings: [] },
    });
  });

  it("repairs the finding bridge on a takeover with saved findings and sources without recollecting or synthesizing", async () => {
    const savedSource = {
      id: "saved-source-1",
      runId: runFixture.id,
      provider: "buyer_voice",
      url: "https://forum.example.com/thread",
      title: "Saved buyer discussion",
      author: null,
      community: null,
      publishedAt: new Date("2026-12-10T00:00:00.000Z"),
      excerpt: "Previously collected source excerpt.",
      contentHash: "saved-source-hash",
      language: "en",
      metadata: { query: "topic" },
      takeaway: null,
    };
    const dispatch = { lease: { jobId: "job-1", workerId: "worker-1", attempt: 2 } };
    mocks.researchRun.findUnique.mockResolvedValue({
      ...runFixture,
      status: "RUNNING",
      dispatchAttempt: 1,
      providerSet: ["news", "voice", "competitor"],
      findings: [{ id: "saved-finding-1" }],
      plan: {
        ...runFixture.plan,
        questions: runFixture.plan.questions.map((question) => question.id === "q1"
          ? { ...question, sources: ["news"], queries: ["saved news query"] }
          : question.id === "q2"
            ? { ...question, sources: ["competitor"], queries: ["saved competitor query"] }
            : { ...question, lens: "voice", sources: ["community"], queries: ["saved voice query"] }),
      },
    });
    mocks.researchFinding.findMany.mockResolvedValue([{ id: "saved-finding-1" }]);
    mocks.researchSource.findMany.mockImplementation(async ({ where }: { where?: { provider?: string } }) =>
      where?.provider === "google_news_rss" ? [] : [savedSource]
    );
    await runResearchRun(runFixture.id, dispatch);

    expect(mocks.bridgeFindingsToEvidence).toHaveBeenCalledOnce();
    expect(mocks.bridgeFindingsToEvidence).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      runId: runFixture.id,
      projectId: runFixture.projectId,
      siteId: runFixture.siteId,
      dispatch: expect.objectContaining({
        runId: runFixture.id,
        projectId: runFixture.projectId,
        siteId: runFixture.siteId,
        lease: dispatch.lease,
      }),
    }));
    expect(mocks.synthesizeResearch).not.toHaveBeenCalled();
    expect(mocks.synthesizeNewsTakes).not.toHaveBeenCalled();
    expect(mocks.fetchBuyerVoiceSources).not.toHaveBeenCalled();
    expect(mocks.fetchGoogleNewsRssSearch).not.toHaveBeenCalled();
    expect(mocks.fetchDataForSeoCompetitorSources).not.toHaveBeenCalled();
    expect(mocks.resolveDataForSeoLocale).not.toHaveBeenCalled();
    expect(mocks.saveResearchSources).not.toHaveBeenCalled();
    expect(mocks.researchRun.update).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        status: "COMPLETED",
        report: expect.objectContaining({
          source_count: 1,
          source_quality: null,
          providers: ["buyer_voice"],
          provider_notes: expect.arrayContaining([expect.stringContaining("Original collection coverage unavailable")]),
          finding_bridge: expect.objectContaining({ findings: 1, stored: 1 }),
        }),
      }),
    }));
  });

  it.each(["collected", "synthesized"])("preserves the %s receipt, including prior failures and valid empty findings", async (checkpoint) => {
    const saved = { id: "stored", provider: "dataforseo_serp", url: "https://ranked.example/", contentHash: "stored-hash",
      metadata: { query: "original", raw_response_id: "raw-1", rank_absolute: 4 } };
    const receipt = {
      checkpoint,
      provider_notes: ["original coverage"],
      source_errors: ["news: provider unavailable"],
      source_quality: { collected: 3, saved: 1, capped_by_max_sources: 2 },
      locale: { languageCode: "en", locationCode: 2840, fallback: null },
      truncations: { news: 2 },
      ...(checkpoint === "synthesized" && { synthesis: { model: "original", findings: [] } }),
    };
    mocks.researchRun.findUnique.mockResolvedValue({
      ...runFixture, status: "RUNNING", dispatchAttempt: 1, providerSet: ["competitor", "news"], report: receipt,
    });
    mocks.researchSource.findMany.mockResolvedValueOnce([saved]);
    await runResearchRun(runFixture.id, { lease: { jobId: "job-1", workerId: "worker-1", attempt: 2 } });
    expect(mocks.resolveDataForSeoLocale).not.toHaveBeenCalled();
    expect(mocks.saveResearchSources).not.toHaveBeenCalled();
    expect(mocks.synthesizeResearch).toHaveBeenCalledTimes(checkpoint === "collected" ? 1 : 0);
    expect(mocks.researchSource.findMany).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({ metadata: true }),
    }));
    if (checkpoint === "collected") expect(mocks.synthesizeResearch.mock.calls[0][0].sources).toEqual([saved]);
    expect(mocks.researchRun.update).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        status: "PARTIAL",
        report: expect.objectContaining({
          source_count: 1, source_quality: receipt.source_quality, locale: receipt.locale,
          truncations: receipt.truncations, source_errors: receipt.source_errors,
          provider_notes: expect.arrayContaining(receipt.provider_notes),
          ...(checkpoint === "synthesized" && { synthesis: receipt.synthesis }),
        }),
      }),
    }));
  });

  it.each([
    ["bridge", "findings: evidence bridge failed"],
    ["repair", "findings: evidence repair failed"],
    ["reassessment", "findings: recommendation reassessment failed"],
  ])("keeps the %s failure when another worker finishes the run", async (stage, message) => {
    const saved = { id: "stored", provider: "buyer_voice", contentHash: "stored-hash" };
    const receipt = {
      checkpoint: stage === "bridge" ? "collected" : "synthesized",
      providers: ["buyer_voice", "google_news_rss"], source_quality: { saved: 1 },
      truncations: { news: 2 }, synthesis: { findings: [] },
    };
    const running = { ...runFixture, providerSet: ["voice", "news"], status: "RUNNING", dispatchAttempt: 1 };
    mocks.researchRun.findUnique.mockResolvedValue({ ...running, report: receipt });
    mocks.researchSource.findMany.mockImplementation(async ({ where }) => where.provider ? [] : [saved]);
    if (stage === "repair") mocks.researchFinding.findMany.mockResolvedValue([{ id: "finding" }]);
    const failing = stage === "reassessment" ? mocks.reassessProjectRecommendations : mocks.bridgeFindingsToEvidence;
    failing.mockRejectedValueOnce(new Error("interrupted operation"));
    let persisted: unknown;
    mocks.researchRun.update.mockImplementation(async ({ data }) => {
      if (data.report?.source_errors?.includes(message) && !data.status) {
        persisted = structuredClone(data.report);
        mocks.researchRun.findUnique.mockResolvedValue(null);
      }
      return data;
    });
    const lease = { jobId: "job-1", workerId: "worker-2", attempt: 2 };
    await expect(runResearchRun(runFixture.id, { lease })).rejects.toThrow("RESEARCH_RUN_DISPATCH_LOST");
    expect(persisted).toMatchObject({ ...receipt, checkpoint: "synthesized", source_errors: [message] });
    expect(mocks.researchRun.update.mock.calls.some(([{ data }]) => data.status)).toBe(false);

    mocks.researchRun.findUnique.mockResolvedValue({ ...running, dispatchAttempt: 2, report: persisted });
    await runResearchRun(runFixture.id, { lease: { ...lease, workerId: "worker-3", attempt: 3 } });
    expect(mocks.synthesizeResearch).toHaveBeenCalledTimes(stage === "bridge" ? 1 : 0);
    expect(mocks.saveResearchSources).not.toHaveBeenCalled();
    expect(mocks.researchRun.update).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        status: "PARTIAL",
        report: expect.objectContaining({ providers: receipt.providers, source_errors: [message] }),
      }),
    }));
  });

  it("reports incomplete assessments even when both passes return normally", async () => {
    mocks.researchRun.findUnique.mockResolvedValue({
      ...runFixture, providerSet: ["voice"], status: "RUNNING", dispatchAttempt: 1, report: { checkpoint: "synthesized" },
    });
    mocks.researchSource.findMany.mockResolvedValueOnce([{ id: "stored", provider: "buyer_voice" }]);
    mocks.researchFinding.findMany.mockResolvedValue([{ id: "finding" }]);
    mocks.bridgeFindingsToEvidence.mockResolvedValueOnce({ assessmentFailures: [{ reason: "invalid output" }] });
    mocks.reassessProjectRecommendations.mockResolvedValueOnce({ failed: 2 });
    await runResearchRun(runFixture.id, { lease: { jobId: "job-1", workerId: "worker-2", attempt: 2 } });
    expect(mocks.researchRun.update).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        status: "PARTIAL",
        report: expect.objectContaining({ source_errors: [
          "findings: 1 incomplete assessment(s) during evidence repair",
          "findings: 2 recommendation reassessment(s) failed",
        ] }),
      }),
    }));
  });

  it.each(["QUEUED", "RUNNING"])("defers missing scheduled competitor coverage without paid dispatch from %s", async (status) => {
    mocks.researchRun.findUnique.mockResolvedValue({
      ...runFixture, trigger: "SCHEDULED", status,
      ...(status === "RUNNING" ? { dispatchAttempt: 1 } : {}),
      projectId: "project-1", providerSet: ["competitor", "news", "voice"],
      plan: {
        ...runFixture.plan,
        questions: runFixture.plan.questions.map((question) => question.id === "q3"
          ? { ...question, lens: "voice", sources: ["community", "news"] }
          : question),
      },
    });

    await runResearchRun(runFixture.id, status === "RUNNING"
      ? { lease: { jobId: "job-1", workerId: "worker-1", attempt: 2 } }
      : undefined);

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
    })], expect.objectContaining({ runId: runFixture.id, siteId: "site-1", projectId: "project-1" }),
    expect.objectContaining({ checkpoint: "collected", source_quality: expect.objectContaining({ saved: 1 }) }));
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

    expect(mocks.resolveDataForSeoLocale).toHaveBeenCalledWith("project-1", "en", "US", expect.any(Function));
    expect(mocks.fetchDataForSeoCompetitorSources).toHaveBeenCalledWith(expect.objectContaining({
      projectId: "project-1", queries: ["competitor query"], languageCode: "en", locationCode: 2840,
    }));
    expect(mocks.evidenceRecord.findMany).not.toHaveBeenCalled();
  });

  it("reports paid collection failures alongside the sources that succeeded, without dispatching an unrequested provider", async () => {
    const plan = { ...runFixture.plan, questions: runFixture.plan.questions.map(q =>
      q.id === "q3" ? { ...q, lens: "voice", sources: ["community"] } : q) };
    mocks.researchRun.findUnique.mockResolvedValue({ ...runFixture, plan, providerSet: ["competitor"] });
    mocks.resolveDataForSeoLocale.mockResolvedValue({ languageCode: "en", locationCode: 2840 });
    mocks.fetchDataForSeoCompetitorSources.mockImplementationOnce(async ({ onFailure }) => {
      onFailure("Labs unavailable");
      return [{ provider: "dataforseo_serp", url: "https://ranked.example/page",
        contentHash: "stored", publishedAt: new Date().toISOString() }];
    });
    mocks.saveResearchSources.mockImplementationOnce(async (_runId, sources) => sources);
    await runResearchRun(runFixture.id);
    expect(mocks.fetchBuyerVoiceSources).not.toHaveBeenCalled();
    expect(mocks.researchRun.update.mock.calls.at(-1)![0].data).toMatchObject({
      status: "PARTIAL", report: {
        providers: ["dataforseo_serp"], source_count: 1, source_errors: ["competitor: Labs unavailable"],
        provider_notes: [expect.stringContaining("buyer_voice:")],
      },
    });
  });

  it.each([true, false])("records only safe competitor errors when all calls fail (callback: %s)", async (reported) => {
    mocks.researchRun.findUnique.mockResolvedValue({ ...runFixture, providerSet: ["competitor"] });
    mocks.resolveDataForSeoLocale.mockResolvedValue({ languageCode: "en", locationCode: 2840 });
    mocks.fetchDataForSeoCompetitorSources.mockImplementationOnce(async ({ onFailure }) => {
      if (reported) {
        onFailure("SERP unavailable");
        onFailure("Labs unavailable");
      }
      throw new Error("private request body");
    });
    await runResearchRun(runFixture.id);
    const expected = reported
      ? ["competitor: SERP unavailable", "competitor: Labs unavailable"]
      : ["competitor: DataForSEO competitor lookup failed"];
    const saved = mocks.saveResearchSources.mock.calls[0][3];
    const terminal = mocks.researchRun.update.mock.calls.at(-1)![0].data;
    expect(terminal.status).toBe("PARTIAL");
    for (const report of [saved, terminal.report]) {
      expect(report.source_errors.filter((message: string) => message.startsWith("competitor:"))).toEqual(expected);
      expect(JSON.stringify(report)).not.toContain("private request body");
    }
  });

  it("stops after a provider wraps dispatch loss, without committing partial results", async () => {
    mocks.researchRun.findUnique.mockResolvedValue({ ...runFixture, providerSet: ["competitor"] });
    mocks.resolveDataForSeoLocale.mockResolvedValue({ languageCode: "en", locationCode: 2840 });
    mocks.fetchDataForSeoCompetitorSources.mockRejectedValueOnce(new Error("transport", { cause: new ResearchDispatchError() }));
    await expect(runResearchRun(runFixture.id, {
      lease: { jobId: "job-1", workerId: "worker-1", attempt: 1 },
    })).rejects.toThrow("RESEARCH_RUN_DISPATCH_LOST");
    expect(mocks.saveResearchSources).not.toHaveBeenCalled();
    expect(mocks.synthesizeResearch).not.toHaveBeenCalled();
    expect(mocks.researchRun.update.mock.calls.some(([args]) => args.data.status)).toBe(false);
  });

  it("aborts on a lost lease at locale dispatch even if the next authority read would succeed", async () => {
    mocks.resolveDataForSeoLocale.mockImplementationOnce(async (_projectId, _language, _country, check) => {
      mocks.researchRun.findUnique.mockResolvedValueOnce(null);
      await check();
      return { languageCode: "en", locationCode: 2840 };
    });
    await expect(runResearchRun(runFixture.id, {
      lease: { jobId: "job-1", workerId: "worker-1", attempt: 1 },
    })).rejects.toThrow("RESEARCH_RUN_DISPATCH_LOST");
    expect(mocks.fetchDataForSeoCompetitorSources).not.toHaveBeenCalled();
    expect(mocks.saveResearchSources).not.toHaveBeenCalled();
    expect(mocks.researchRun.updateMany).toHaveBeenCalledTimes(1); // initial claim only
  });

  it("releases a claimed news query when source persistence fails", async () => {
    const plan = {
      ...runFixture.plan,
      questions: runFixture.plan.questions.map((question) => question.id === "q1"
        ? { ...question, sources: ["news"], queries: ["news query"] }
        : question),
    };
    mocks.researchRun.findUnique.mockResolvedValue({ ...runFixture, providerSet: ["news"], plan });
    mocks.saveResearchSources.mockRejectedValue(new Error("source write failed"));

    await expect(runResearchRun(runFixture.id)).rejects.toThrow("source write failed");

    expect(mocks.claimResearchDispatch).toHaveBeenCalledWith(
      "project-1", "site-1", "google_news_rss", "news query",
    );
    expect(mocks.releaseResearchDispatch).toHaveBeenCalledWith(
      "project-1", "site-1", "google_news_rss", "news query", "owner",
    );
  });
});
