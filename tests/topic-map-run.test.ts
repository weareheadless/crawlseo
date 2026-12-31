import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  loadJobMap: vi.fn(),
  proposeJobMap: vi.fn(),
  proposePageJobs: vi.fn(),
  saveJobMap: vi.fn(),
  loadTopicMapData: vi.fn(),
  buildTopicMap: vi.fn(),
  storeTopicMap: vi.fn(),
  synthesizeTopicMap: vi.fn(),
  saveTopicTaxonomy: vi.fn(),
  recordTaxonomyApproval: vi.fn(),
}));

vi.mock("@/lib/research/job-map", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/research/job-map")>();
  return {
    ...actual,
    loadJobMap: mocks.loadJobMap,
    proposeJobMap: mocks.proposeJobMap,
    saveJobMap: mocks.saveJobMap,
    jobStageRole: () => "entry",
    storyMapPathKey: (value: string) => value.trim().replace(/\/+$/, "") || "/",
    reviseJobMapForNoJobPages: vi.fn(),
  };
});
vi.mock("@/lib/research/page-jobs", () => ({
  proposePageJobs: mocks.proposePageJobs,
}));
vi.mock("@/lib/research/topic-map", () => ({
  loadTopicMapData: mocks.loadTopicMapData,
  buildTopicMap: mocks.buildTopicMap,
  storeTopicMap: mocks.storeTopicMap,
  synthesizeTopicMap: mocks.synthesizeTopicMap,
  topicMapChecksum: () => "checksum",
  topicMapKey: (siteId: string, month: string) => `topic-map:${siteId}:${month}`,
}));
vi.mock("@/lib/research/topic-taxonomy", () => ({
  projectTopicTaxonomy: () => ({ generatedAt: "2026-11-21T10:00:00.000Z", topics: [{ id: "t1" }] }),
  saveTopicTaxonomy: mocks.saveTopicTaxonomy,
  // The job map is built from research forms, which have no taxonomy yet.
  queryMatchesTaxonomy: () => false,
}));
vi.mock("@/lib/research/taxonomy-review", () => ({ recordTaxonomyApproval: mocks.recordTaxonomyApproval }));
vi.mock("@/lib/site/context", () => ({
  providerCountry: () => "FR",
  resolveSiteContext: vi.fn(),
  readBusinessKnowledgeSplit: vi.fn(async () => null),
}));

import { TopicMapRunError, buildJobMapProposalContext, runTopicMap } from "@/lib/research/topic-map-run";

const jobMap = {
  version: 1,
  proposedBy: "ai",
  model: "test-model",
  generatedAt: "2026-11-21T10:00:00.000Z",
  jobs: [
    {
      slug: "guide-job",
      statement: "I want to read the guide",
      who: "buyer",
      stage: "research",
      language: "en",
      market: { scope: "international", places: [] },
      businessFit: "serves",
      topic: {
        name: "Guide",
        kind: "market",
        intent: "informational",
        relevance: "medium",
        coverageKind: "content",
        offerKey: "Catalog",
        needTerms: ["guide"],
        localIntent: [],
        actionHint: "",
      },
      queries: [],
      page: "/guide",
      segments: [],
      reason: "Grounded in the supplied page.",
    },
  ],
  verdicts: [],
  counts: { sent: 0, assigned: 0, judged: 0, queries: 0, carried: 0, deferred: 0 },
  pageTypeRules: [{ type: "other", pattern: "/guide" }],
  excludePaths: [],
  pageJobs: [],
  newsQueries: [],
  summary: null,
};

const map = {
  siteId: "s1",
  projectId: "p1",
  domain: "example.test",
  month: "2026-11",
  clusters: [],
  counts: { queries: 0, clusteredQueries: 0, unmappedQueries: 0, pages: 0, news: 0 },
  ai: { available: false, model: null, error: null },
  business: {},
};

function db(profile: { projectId: string | null } | null = null) {
  return {
    $transaction<T>(fn: (tx: unknown) => Promise<T>) { return fn(this); },
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn(async (sql: TemplateStringsArray): Promise<unknown[]> =>
      sql.join("").includes('FROM "Project" p JOIN "Site" s') ? [{ id: "s1" }] : []),
    site: {
      findUnique: vi.fn(async () => ({
        id: "s1",
        domain: "example.test",
        projectId: "p1",
        retiredAt: null,
        siteProfile: profile,
      })),
    },
    evidenceRecord: {
      // Research already named demand, even though nothing is measured.
      findMany: vi.fn(async () => [
        { dimensions: { query: "abat jour sur mesure", demandQueries: ["lampe artisanale"] } },
      ]),
    },
    researchRun: {
      findFirst: vi.fn(async (): Promise<{ id: string; projectId: string; status: string; report?: unknown } | null> => null),
      create: vi.fn(async () => ({ id: "run-1" })),
      update: vi.fn(async () => ({ id: "run-1" })),
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadJobMap.mockResolvedValue(jobMap);
  mocks.proposeJobMap.mockResolvedValue({ jobMap, rejected: [], unassigned: [], error: null, model: "test-model", jobIssuesBefore: [], jobIssues: [] });
  mocks.proposePageJobs.mockResolvedValue({
    pageJobs: [],
    issues: [],
    error: null,
    sentPaths: [],
    pageJobsCall: {
      firstDurationMs: 0,
      totalDurationMs: 0,
      calls: 0,
      attempts: 0,
      batches: 0,
      retriedBatches: 0,
      reproposed: false,
      reproposalReason: null,
      trancheSize: 0,
      carried: 0,
      deferred: 0,
      skippedJobPages: 0,
      skippedListingPages: 0,
      splitJobs: [],
      rejudgedSplit: 0,
    },
  });
  mocks.loadTopicMapData.mockResolvedValue({
    context: { language: "fr", market: "France", audienceMarket: null, audienceCountry: "FR", audienceCountries: [], audienceLanguages: [], audience: null },
    fields: {},
    marketScope: { offers: [] },
    indexablePages: [
      { url: "https://example.test/guide", path: "/guide", title: "Buyer guide", h1: "Buyer guide H1", wordCount: 900 },
    ],
    pages: [],
    queries: [],
  });
  mocks.buildTopicMap.mockReturnValue(map);
  mocks.storeTopicMap.mockResolvedValue({ created: 0, updated: 0, superseded: 0, memberships: 0 });
  mocks.synthesizeTopicMap.mockResolvedValue({ available: false, model: null, error: "not configured" });
});

describe("automatic topic map", () => {
  const bundle = { runId: "receipt", completedAt: new Date("2026-11-18T11:00:00Z") };
  const input = {
    siteId: "s1", month: "2026-11", mode: "execute", ai: true,
    approval: "scheduled:site-cycle:2026-11", refresh: true,
  } as const;

  function expectUnchanged(database: ReturnType<typeof db>) {
    expect(mocks.saveJobMap).not.toHaveBeenCalled();
    expect(mocks.saveTopicTaxonomy).not.toHaveBeenCalled();
    expect(mocks.storeTopicMap).not.toHaveBeenCalled();
    expect(mocks.recordTaxonomyApproval).not.toHaveBeenCalled();
    expect(database.researchRun.create).not.toHaveBeenCalled();
    expect(database.researchRun.update).not.toHaveBeenCalled();
  }

  it("does not reuse an old judgment after acquisition when the new verdict is refused", async () => {
    const database = db();
    const data = await mocks.loadTopicMapData();
    mocks.loadTopicMapData.mockResolvedValue({ ...data, bundle });
    mocks.proposeJobMap.mockResolvedValue({ jobMap: null, rejected: [], unassigned: [], error: "verdict refused" });
    await expect(runTopicMap(database as never, input)).rejects.toThrow(/refresh refused/);
    expect(mocks.proposeJobMap).toHaveBeenCalledOnce();
    expectUnchanged(database);
  });

  it("rejects a profile explicitly owned by another project before loading or proposing a job map", async () => {
    const database = db({ projectId: "p2" });
    await expect(runTopicMap(database as never, input)).rejects.toThrow(/site profile belongs to another project/);
    expect(mocks.loadJobMap).not.toHaveBeenCalled();
    expect(mocks.proposeJobMap).not.toHaveBeenCalled();
    expectUnchanged(database);
  });

  it("rechecks profile ownership under the row lock after inference and before saving", async () => {
    const database = db({ projectId: "p1" });
    const data = await mocks.loadTopicMapData();
    mocks.loadTopicMapData.mockResolvedValue({ ...data, bundle });
    database.$queryRaw
      .mockResolvedValueOnce([{
        id: bundle.runId, projectId: "p1", status: "COMPLETED", completedAt: bundle.completedAt,
      }])
      .mockResolvedValueOnce([{ id: "s1" }])
      .mockResolvedValueOnce([{ id: "profile-1", projectId: "p2" }]);
    await expect(runTopicMap(database as never, input)).rejects.toThrow(/profile ownership changed/);
    expect(mocks.synthesizeTopicMap).toHaveBeenCalledOnce();
    expectUnchanged(database);
  });

  it("writes nothing when a resume completes during judgment, even under the same receipt id", async () => {
    const database = db();
    const data = await mocks.loadTopicMapData();
    mocks.loadTopicMapData.mockResolvedValueOnce({ ...data, bundle }).mockResolvedValueOnce({
      ...data, bundle: { ...bundle, completedAt: new Date("2026-11-19T09:00:00Z") },
    });
    await expect(runTopicMap(database as never, input)).rejects.toThrow(/bundle changed/);
    expect(mocks.synthesizeTopicMap).not.toHaveBeenCalled();
    expectUnchanged(database);
  });

  it.each(["RUNNING", "COMPLETED"])("checks the locked receipt after synthesis: %s", async (status) => {
    const database = db();
    const data = await mocks.loadTopicMapData();
    mocks.loadTopicMapData.mockResolvedValue({ ...data, bundle });
    database.$queryRaw.mockResolvedValueOnce([{
      id: bundle.runId, projectId: "p1", status,
      completedAt: status === "RUNNING" ? null : new Date("2026-11-19T09:00:00Z"),
    }]);
    await expect(runTopicMap(database as never, input)).rejects.toThrow(/bundle changed/);
    expect(mocks.synthesizeTopicMap).toHaveBeenCalledOnce();
    expectUnchanged(database);
  });

  it.each([
    ["report.bundle.domain", { report: { bundle: { domain: "other.test" } }, brief: { domain: "example.test" } }],
    ["brief.domain", { report: { bundle: { domain: "example.test" } }, brief: { domain: "other.test" } }],
  ])("modelling rejects a locked receipt with conflicting %s", async (_label, domains) => {
    const database = db();
    const data = await mocks.loadTopicMapData();
    mocks.loadTopicMapData.mockResolvedValue({ ...data, bundle });
    database.$queryRaw
      .mockResolvedValueOnce([{
        id: bundle.runId,
        projectId: "p1",
        status: "COMPLETED",
        completedAt: bundle.completedAt,
        ...domains,
      }])
      .mockResolvedValueOnce([{ id: "s1" }]);
    await expect(runTopicMap(database as never, input)).rejects.toThrow(/bundle changed/);
    expect(mocks.synthesizeTopicMap).toHaveBeenCalledOnce();
    expectUnchanged(database);
  });

  it("records scheduled acquisition as automatic and saves only the locked revision", async () => {
    const database = db();
    const data = await mocks.loadTopicMapData();
    mocks.loadTopicMapData.mockResolvedValue({ ...data, bundle });
    database.$queryRaw.mockResolvedValueOnce([{
      id: bundle.runId, projectId: "p1", status: "COMPLETED", completedAt: bundle.completedAt,
    }]);
    await runTopicMap(database as never, input);
    expect(database.researchRun.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ trigger: "SCHEDULED", requestedBy: "site-cycle" }),
    }));
    expect(mocks.saveJobMap).toHaveBeenCalledOnce();
  });

  it("stores the taxonomy and records an automatic approval with a review marker", async () => {
    const result = await runTopicMap(db() as never, {
      siteId: "s1",
      month: "2026-11",
      mode: "execute",
      approval: "auto:site-cycle:2026-11",
      ai: true,
      refreshJobMap: true,
    });

    expect(result.status).toBe("completed");
    expect(result.jobMapRefresh).toEqual({ status: "saved", issues: [] });
    expect(mocks.saveJobMap).toHaveBeenCalled();
    // Research already named the demand: the job map models those phrases as
    // unmeasured hypotheses instead of waiting for a bundle that has not run.
    const jobMapInput = (mocks.proposeJobMap.mock.calls[0][0]) as {
      queries: Array<{ query: string; impressions: number; volume: number | null }>;
      pages: Array<{ url?: string; path: string; title: string; h1: string; wordCount: number }>;
    };
    expect(jobMapInput.queries).toEqual([
      { query: "abat jour sur mesure", impressions: 0, volume: null },
      { query: "lampe artisanale", impressions: 0, volume: null },
    ]);
    expect(jobMapInput.pages).toEqual([
      { url: "https://example.test/guide", path: "/guide", title: "Buyer guide", h1: "Buyer guide H1", wordCount: 900 },
    ]);
    expect(mocks.saveTopicTaxonomy).toHaveBeenCalled();
    expect(mocks.storeTopicMap).toHaveBeenCalled();
    expect(mocks.recordTaxonomyApproval).toHaveBeenCalledWith(
      expect.anything(),
      "s1",
      expect.objectContaining({ approvedBy: "auto:site-cycle:2026-11", runId: "run-1" })
    );
  });

  it("marks the run as scheduled, not manual", async () => {
    const database = db();
    await runTopicMap(database as never, {
      siteId: "s1", month: "2026-11", mode: "execute", approval: "auto:site-cycle:2026-11",
    });
    expect(database.researchRun.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        trigger: "SCHEDULED",
        requestedBy: "site-cycle",
        brief: expect.objectContaining({ approvalReference: "auto:site-cycle:2026-11" }),
      }),
    }));
  });

  it("writes nothing on a dry run", async () => {
    const result = await runTopicMap(db() as never, { siteId: "s1", month: "2026-11", mode: "dry-run" });
    expect(result.status).toBe("planned");
    expect(mocks.storeTopicMap).not.toHaveBeenCalled();
    expect(mocks.saveTopicTaxonomy).not.toHaveBeenCalled();
    expect(mocks.recordTaxonomyApproval).not.toHaveBeenCalled();
  });

  it("reuses a completed map instead of paying for a second one", async () => {
    const database = db();
    database.researchRun.findFirst.mockResolvedValue({ id: "run-existing", projectId: "p1", status: "COMPLETED", report: { version: 1, map } });
    const result = await runTopicMap(database as never, {
      siteId: "s1", month: "2026-11", mode: "execute", approval: "auto:site-cycle:2026-11",
    });
    expect(result.status).toBe("existing");
    expect(mocks.loadJobMap).not.toHaveBeenCalled();
  });

  it("refuses a completed map from a previous domain without invoking inference", async () => {
    const database = db();
    database.researchRun.findFirst.mockResolvedValue({
      id: "old", projectId: "p1", status: "COMPLETED", report: { map: { ...map, domain: "old.test" } },
    });
    await expect(runTopicMap(database as never, { ...input, refresh: false })).rejects.toThrow(/active site/);
    expect(mocks.loadJobMap).not.toHaveBeenCalled();
    expectUnchanged(database);
  });

  it("attaches each measured query's top landing page for the verdict batch", async () => {
    mocks.loadTopicMapData.mockResolvedValue({
      context: { language: "fr", market: "France", audienceMarket: null, audienceCountry: "FR", audienceCountries: [], audienceLanguages: [], audience: null },
      fields: {},
      marketScope: { offers: [] },
      indexablePages: [
        { url: "https://example.test/a", path: "/a", title: "Page A", h1: "A", wordCount: 500 },
        { url: "https://example.test/b", path: "/b", title: "Page B", h1: "B", wordCount: 500 },
      ],
      pages: [],
      queries: [{ query: "Lamp Coquelicot", impressions: 50, volume: 20 }],
      pageQueries: [
        { query: "Lamp Coquelicot", url: "https://example.test/a", impressions: 10, clicks: 0, position: null, positionWeighted: 0, positionWeight: 0 },
        { query: "lamp coquelicot", url: "https://example.test/a", impressions: 10, clicks: 0, position: null, positionWeighted: 0, positionWeight: 0 },
        { query: "Lamp Coquelicot", url: "https://example.test/b", impressions: 25, clicks: 0, position: null, positionWeighted: 0, positionWeight: 0 },
      ],
    });
    const context = await buildJobMapProposalContext(
      db() as never,
      { id: "s1", domain: "example.test", projectId: "p1" },
      "2026-11",
      new Date("2026-11-21T10:00:00.000Z"),
      null
    );
    expect(context.input.queryLandingPages).toEqual({
      "lamp coquelicot": { path: "/b", title: "Page B" },
    });
  });

  it("refuses a bad refresh, keeps the stored map and builds the complete run from it", async () => {
    const stored = jobMap;
    const badMap = {
      ...jobMap,
      jobs: [
        {
          ...jobMap.jobs[0],
          slug: "blog-section",
          statement: "I want to read the blog",
          topic: { ...jobMap.jobs[0].topic, name: "Blog section", needTerms: ["blog"] },
        },
      ],
    };
    mocks.loadJobMap.mockResolvedValue(stored);
    mocks.proposeJobMap.mockResolvedValue({
      jobMap: badMap,
      rejected: [],
      unassigned: [],
      error: null,
      model: "test-model",
      jobIssuesBefore: [],
      jobIssues: [],
    });
    const database = db();
    const result = await runTopicMap(database as never, {
      siteId: "s1",
      month: "2026-11",
      mode: "execute",
      approval: "auto:site-cycle:2026-11",
      ai: true,
      refreshJobMap: true,
    });
    expect(result.status).toBe("completed");
    expect(result.jobMap).toEqual(stored);
    expect(result.jobMapRefresh).toMatchObject({ status: "refused" });
    expect(result.jobMapRefresh?.issues).toContainEqual({
      title: "job blog-section",
      reason: "a job is a need, never a blog, news or resources section",
    });
    expect(mocks.saveJobMap).not.toHaveBeenCalled();
    expect(mocks.storeTopicMap).toHaveBeenCalled();
    expect(mocks.buildTopicMap).toHaveBeenCalledWith(expect.anything(), expect.anything(), undefined, stored);
    expect(database.researchRun.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "COMPLETED" }),
    }));
  });

  it("fails a refused refresh when no stored map exists", async () => {
    const badMap = {
      ...jobMap,
      jobs: [],
    };
    mocks.loadJobMap.mockResolvedValue(null);
    mocks.proposeJobMap.mockResolvedValue({
      jobMap: badMap,
      rejected: [],
      unassigned: [],
      error: "no usable job",
      model: "test-model",
      jobIssuesBefore: [],
      jobIssues: [],
    });
    const database = db();
    await expect(runTopicMap(database as never, {
      siteId: "s1",
      month: "2026-11",
      mode: "execute",
      approval: "auto:site-cycle:2026-11",
      ai: true,
      refreshJobMap: true,
    })).rejects.toBeInstanceOf(TopicMapRunError);
    expect(mocks.saveJobMap).not.toHaveBeenCalled();
    expect(mocks.storeTopicMap).not.toHaveBeenCalled();
    expect(database.researchRun.create).not.toHaveBeenCalled();
  });

  it("drops measured queries from the job-map input with noSearchConsole", async () => {
    mocks.loadTopicMapData.mockResolvedValue({
      context: { language: "fr", market: "France", audienceMarket: null, audienceCountry: "FR", audienceCountries: [], audienceLanguages: [], audience: null },
      fields: {},
      marketScope: { offers: [] },
      indexablePages: [
        { url: "https://example.test/guide", path: "/guide", title: "Buyer guide", h1: "Buyer guide H1", wordCount: 900, description: "Guide meta" },
      ],
      pages: [],
      queries: [
        { query: "measured search console query", impressions: 120, volume: 50 },
      ],
      pageQueries: [
        { query: "measured search console query", url: "https://example.test/guide", impressions: 120, clicks: 0, position: null, positionWeighted: 0, positionWeight: 0 },
      ],
    });
    const context = await buildJobMapProposalContext(
      db() as never,
      { id: "s1", domain: "example.test", projectId: "p1" },
      "2026-11",
      new Date("2026-11-21T10:00:00.000Z"),
      null,
      { noSearchConsole: true }
    );
    expect(context.input.queries.some((row) => row.query === "measured search console query")).toBe(false);
    expect(context.input.queries.map((row) => row.query)).toEqual(["abat jour sur mesure", "lampe artisanale"]);
    expect(context.input.pages[0]).toMatchObject({ description: "Guide meta", path: "/guide" });
    expect(context.input.queryLandingPages).toBeUndefined();
    expect(context.input.previous).toBeNull();
  });
});
