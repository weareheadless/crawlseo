import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  queries: [] as string[],
  contentHash: "fixture-news-content-v1",
  excerpt: "Original fixture observation with enough content for research.",
  businessCalls: 0,
  holdFirstBusinessCall: false,
  businessEntered: null as (() => void) | null,
  releaseFirstBusinessCall: null as (() => void) | null,
  synthesisSources: [] as unknown[],
}));

vi.mock("@/lib/research/providers/google-news-rss", () => ({
  fetchGoogleNewsRssSearch: vi.fn(async ({ query }: { query: string }) => {
    fixture.queries.push(query);
    await new Promise((resolve) => setTimeout(resolve, 40));
    return [{
      provider: "google_news_rss",
      url: "https://news.example/story/one",
      title: "One news observation",
      publishedAt: new Date().toISOString(),
      excerpt: fixture.excerpt,
      contentHash: fixture.contentHash,
      language: "en",
      metadata: { publisher: "Fixture News" },
    }];
  }),
}));
vi.mock("@/lib/research/synthesizer", () => ({
  synthesizeResearch: vi.fn(async ({ sources }: { sources: unknown[] }) => {
    fixture.synthesisSources = sources;
    return { findings: [], actions: [], model: "fixture", provider: "fixture" };
  }),
}));
vi.mock("@/lib/research/providers/dataforseo-competitor", () => ({
  fetchDataForSeoCompetitorSources: vi.fn(async () => [
    {
      provider: "dataforseo_serp",
      url: "https://rival.example/ranking-page",
      title: "Rival ranking page",
      publishedAt: new Date().toISOString(),
      excerpt: "SERP observation for the first fixture query.",
      contentHash: "fixture-serp-observation-query-one",
      language: "en",
      metadata: {
        query: "fixture competitor query one",
        rank: 2,
        raw_response_id: "fixture-raw-response-one",
        locale: "en:2840",
        device: "desktop",
      },
    },
    {
      provider: "dataforseo_serp",
      url: "https://rival.example/ranking-page",
      title: "Rival ranking page",
      publishedAt: new Date().toISOString(),
      excerpt: "SERP observation for the second fixture query.",
      contentHash: "fixture-serp-observation-query-two",
      language: "en",
      metadata: {
        query: "fixture competitor query two",
        rank: 5,
        raw_response_id: "fixture-raw-response-two",
        locale: "en:2840",
        device: "mobile",
      },
    },
  ]),
}));
vi.mock("@/lib/dataforseo/client", () => ({
  resolveDataForSeoLocale: vi.fn(async () => ({ languageCode: "en", locationCode: "2840", fallback: null })),
}));
vi.mock("@/lib/research/news-takes", () => ({
  collectNewsTakeCandidates: vi.fn(() => ({ candidates: [], alreadyWritten: 0 })),
  synthesizeNewsTakes: vi.fn(async () => ({ takes: [], model: "fixture", provider: "fixture" })),
}));
vi.mock("@/lib/projects/business-knowledge-extract", () => ({
  ensureBusinessKnowledge: vi.fn(async () => {
    fixture.businessCalls += 1;
    if (fixture.businessCalls === 1 && fixture.holdFirstBusinessCall) {
      fixture.businessEntered?.();
      await new Promise<void>((resolve) => { fixture.releaseFirstBusinessCall = resolve; });
    }
    return { state: "existing", documentId: "fixture-knowledge", revision: 1, extracted: [], contentLanguage: "en" };
  }),
}));
vi.mock("@/lib/site/brief", () => ({
  buildSiteBrief: vi.fn(async (_db: unknown, siteId: string) => ({
    siteId, projectId: "fixture-project", domain: "fixture.example", language: "en", country: "US",
    market: "United States", audienceMarket: "United States", audienceCountry: "US", audience: "English-speaking buyers",
    topics: ["fixture topic"], goals: [], facts: [], unconfirmedFacts: [], withheldFields: [],
  })),
}));

import { db } from "@/lib/db";
import { runResearchRun } from "@/lib/research/runner";

type ResearchLease = { jobId: string; workerId: string; attempt: number };
type LeasedResearchRun = (
  runId: string,
  expected: { siteId: string; projectId: string; lease: ResearchLease },
) => ReturnType<typeof runResearchRun>;
const runWithLease = runResearchRun as unknown as LeasedResearchRun;

function newsPlan(site: { id: string; domain: string }, queries: string[]) {
  return {
    schemaVersion: "research-plan/1",
    siteId: site.id,
    domain: site.domain,
    generatedAt: new Date().toISOString(),
    language: "en",
    market: "United States",
    audience: "English-speaking buyers",
    exclusions: [],
    notes: null,
    questions: [
      ...queries.map((query, index) => ({
        id: `news-demand-${index + 1}`,
        lens: "demand",
        question: `What does current coverage say about ${query}?`,
        whyNow: "The fixture needs current demand evidence.",
        segment: null,
        horizon: "90d",
        sources: ["news"],
        queries: [query],
        competitors: [],
        decision: "Choose which topic to prioritize.",
        successMeasure: "A relevant news observation.",
      })),
      {
        id: "first-party-context",
        lens: "offer",
        question: "What first-party context should inform the decision?",
        whyNow: "Business knowledge provides the decision context.",
        segment: null,
        horizon: "90d",
        sources: ["first_party"],
        queries: [],
        competitors: [],
        decision: "Interpret the demand evidence in context.",
        successMeasure: "Use accepted business knowledge.",
      },
    ],
  };
}

function competitorPlan(site: { id: string; domain: string }, queries: string[]) {
  return {
    ...newsPlan(site, []),
    questions: [
      ...queries.map((query, index) => ({
        id: `competitor-query-${index + 1}`,
        lens: "demand",
        question: `Where does the market rank for ${query}?`,
        whyNow: "The fixture checks retained SERP observations.",
        segment: null,
        horizon: "90d",
        sources: ["competitor"],
        queries: [query],
        competitors: [],
        decision: "Compare competitor positioning.",
        successMeasure: "Retain each query observation.",
      })),
      {
        id: "first-party-context",
        lens: "offer",
        question: "What first-party context should inform the decision?",
        whyNow: "Business knowledge provides the decision context.",
        segment: null,
        horizon: "90d",
        sources: ["first_party"],
        queries: [],
        competitors: [],
        decision: "Interpret the demand evidence in context.",
        successMeasure: "Use accepted business knowledge.",
      },
    ],
  };
}

const enabled = process.env.RUN_RESEARCH_SOURCE_DB_TESTS === "1";
const fixtureDatabase = (() => {
  try {
    const url = new URL(process.env.DATABASE_URL ?? "");
    return url.protocol.startsWith("postgres")
      && new Set(["127.0.0.1", "localhost", "::1", "[::1]"]).has(url.hostname)
      && url.username === "codex"
      && url.pathname.slice(1).endsWith("_validation");
  } catch { return false; }
})();
if (enabled && !fixtureDatabase) throw new Error("RUN_RESEARCH_SOURCE_DB_TESTS requires the disposable PostgreSQL fixture DATABASE_URL");
const dbDescribe = enabled ? describe : describe.skip;
const organizations = new Set<string>();

dbDescribe("concurrent research source reuse on disposable PostgreSQL", () => {
  beforeAll(async () => { await db.$connect(); });
  afterEach(async () => {
    if (organizations.size) await db.workspace.deleteMany({ where: { externalOrganizationId: { in: [...organizations] } } });
    organizations.clear();
    fixture.queries.length = 0;
    fixture.businessCalls = 0;
    fixture.holdFirstBusinessCall = false;
    fixture.businessEntered = null;
    fixture.releaseFirstBusinessCall = null;
    fixture.synthesisSources = [];
  });
  afterAll(async () => { await db.$disconnect(); });

  it("claims two news queries once and attributes one immutable observation to both concurrent runs", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const externalOrganizationId = `research-fixture:${suffix}`;
    organizations.add(externalOrganizationId);
    const workspace = await db.workspace.create({ data: { externalOrganizationId, name: `Research fixture ${suffix}` } });
    const project = await db.project.create({ data: { workspaceId: workspace.id, externalProjectId: `research:${suffix}`, name: "Research fixture" } });
    const site = await db.site.create({ data: { projectId: project.id, domain: `research-${suffix}.example` } });
    const policy = await db.researchPolicy.create({ data: { siteId: site.id, providers: ["news"], monthlyBudget: 20, recencyDays: 90 } });
    const queries = ["fixture demand query alpha", "fixture demand query beta"];
    const plan = newsPlan(site, queries);
    const makeRun = (n: number) => db.researchRun.create({ data: {
      siteId: site.id,
      projectId: project.id,
      title: `Concurrent ${n}`,
      brief: { language: "en", market: "United States", topics: ["fixture topic"] },
      topics: ["fixture topic"],
      recencyDays: 90,
      policyRevision: policy.revision,
      providerSet: ["news"],
      plan,
      planVersion: "research-plan/1",
      status: "QUEUED",
    } });
    const [first, second] = await Promise.all([makeRun(1), makeRun(2)]);

    // Wait for both runs to finish before allowing afterEach to remove the fixture,
    // even when one rejects.
    const outcomes = await Promise.allSettled([runResearchRun(first.id), runResearchRun(second.id)]);
    expect(outcomes.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);

    const dispatchesByQuery = fixture.queries.reduce<Record<string, number>>((counts, query) => {
      counts[query] = (counts[query] ?? 0) + 1;
      return counts;
    }, {});
    expect(dispatchesByQuery).toEqual(Object.fromEntries(queries.map((query) => [query, 1])));

    const identity = await db.researchSourceIdentity.findUniqueOrThrow({
      where: { projectId_provider_normalizedUrl: {
        projectId: project.id, provider: "google_news_rss", normalizedUrl: "https://news.example/story/one",
      } },
    });
    expect(identity.currentHash).toBe(fixture.contentHash);
    expect(identity.queryKeys).toEqual(expect.arrayContaining(queries));

    const sourceRows = await db.researchSource.findMany({
      where: { identityId: identity.id },
      orderBy: { runId: "asc" },
      select: { runId: true, title: true, excerpt: true, contentHash: true, identityId: true },
    });
    expect(sourceRows).toHaveLength(2);
    expect(new Set(sourceRows.map((source) => source.runId))).toEqual(new Set([first.id, second.id]));
    expect(sourceRows).toEqual(sourceRows.map((source) => ({
      ...source,
      title: "One news observation",
      excerpt: fixture.excerpt,
      contentHash: fixture.contentHash,
      identityId: identity.id,
    })));
    const runs = await db.researchRun.findMany({
      where: { id: { in: [first.id, second.id] } },
      orderBy: { id: "asc" },
      select: { id: true, sourceCount: true },
    });
    expect(runs).toHaveLength(2);
    expect(runs.every((run) => run.sourceCount === 1)).toBe(true);
  }, 60_000);

  it("saves same-page SERP observations distinctly and passes each query's metadata to synthesis", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const externalOrganizationId = `research-fixture:${suffix}`;
    organizations.add(externalOrganizationId);
    const workspace = await db.workspace.create({ data: { externalOrganizationId, name: `Research fixture ${suffix}` } });
    const project = await db.project.create({ data: { workspaceId: workspace.id, externalProjectId: `research:${suffix}`, name: "Research fixture" } });
    const site = await db.site.create({ data: { projectId: project.id, domain: `research-${suffix}.example` } });
    const policy = await db.researchPolicy.create({
      data: { siteId: site.id, providers: ["competitor"], monthlyBudget: 20, recencyDays: 90 },
    });
    const queries = ["fixture competitor query one", "fixture competitor query two"];
    const run = await db.researchRun.create({ data: {
      siteId: site.id,
      projectId: project.id,
      title: "SERP provenance fixture",
      brief: { language: "en", market: "United States", topics: ["fixture topic"] },
      topics: ["fixture topic"],
      recencyDays: 90,
      policyRevision: policy.revision,
      providerSet: ["competitor"],
      plan: competitorPlan(site, queries),
      planVersion: "research-plan/1",
      status: "QUEUED",
    } });

    const result = await runResearchRun(run.id);
    expect(["COMPLETED", "PARTIAL"]).toContain(result.status);

    const saved = await db.researchSource.findMany({
      where: { runId: run.id, provider: "dataforseo_serp" },
      orderBy: { contentHash: "asc" },
      select: { id: true, url: true, contentHash: true, identityId: true, metadata: true },
    });
    expect(saved).toHaveLength(2);
    expect(new Set(saved.map((source) => source.id)).size).toBe(2);
    expect(saved.every((source) => source.url === "https://rival.example/ranking-page")).toBe(true);
    expect(saved.map((source) => source.contentHash)).toEqual([
      "fixture-serp-observation-query-one",
      "fixture-serp-observation-query-two",
    ]);
    expect(saved.map((source) => source.metadata)).toEqual([
      expect.objectContaining({
        query: queries[0], rank: 2, raw_response_id: "fixture-raw-response-one", locale: "en:2840", device: "desktop",
      }),
      expect.objectContaining({
        query: queries[1], rank: 5, raw_response_id: "fixture-raw-response-two", locale: "en:2840", device: "mobile",
      }),
    ]);
    expect(new Set(saved.map((source) => source.identityId)).size).toBe(1);
    const identity = await db.researchSourceIdentity.findUniqueOrThrow({ where: { id: saved[0].identityId! } });
    expect(identity.queryKeys).toEqual(expect.arrayContaining(queries));

    expect(fixture.synthesisSources).toHaveLength(2);
    expect(fixture.synthesisSources).toEqual(expect.arrayContaining([
      expect.objectContaining({
        contentHash: "fixture-serp-observation-query-one",
        metadata: expect.objectContaining({
          query: queries[0], rank: 2, raw_response_id: "fixture-raw-response-one", locale: "en:2840", device: "desktop",
        }),
      }),
      expect.objectContaining({
        contentHash: "fixture-serp-observation-query-two",
        metadata: expect.objectContaining({
          query: queries[1], rank: 5, raw_response_id: "fixture-raw-response-two", locale: "en:2840", device: "mobile",
        }),
      }),
    ]));
  }, 60_000);

  it("does not enter business work twice when the same active run is invoked again", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const externalOrganizationId = `research-fixture:${suffix}`;
    organizations.add(externalOrganizationId);
    const workspace = await db.workspace.create({ data: { externalOrganizationId, name: `Research fixture ${suffix}` } });
    const project = await db.project.create({ data: { workspaceId: workspace.id, externalProjectId: `research:${suffix}`, name: "Research fixture" } });
    const site = await db.site.create({ data: { projectId: project.id, domain: `research-${suffix}.example` } });
    const policy = await db.researchPolicy.create({ data: { siteId: site.id, providers: ["news"], monthlyBudget: 20, recencyDays: 90 } });
    const run = await db.researchRun.create({ data: {
      siteId: site.id,
      projectId: project.id,
      title: "Duplicate active run",
      brief: { language: "en", market: "United States", topics: ["fixture topic"] },
      topics: ["fixture topic"],
      recencyDays: 90,
      policyRevision: policy.revision,
      providerSet: ["news"],
      plan: newsPlan(site, ["fixture demand query alpha", "fixture demand query beta"]),
      planVersion: "research-plan/1",
      status: "QUEUED",
    } });

    let enteredResolve!: () => void;
    const enteredBusinessWork = new Promise<void>((resolve) => { enteredResolve = resolve; });
    fixture.holdFirstBusinessCall = true;
    fixture.businessEntered = enteredResolve;
    const firstCall = runResearchRun(run.id);
    let duplicateCall: ReturnType<typeof runResearchRun> | null = null;
    let duplicateStatus: string | null = null;
    try {
      await enteredBusinessWork;
      const active = await db.researchRun.findUniqueOrThrow({ where: { id: run.id }, select: { status: true } });
      expect(active.status).toBe("RUNNING");

      // This direct duplicate has no queue/job lease. Start it only after the
      // first invocation has claimed the run and entered business work.
      duplicateCall = runResearchRun(run.id);
      duplicateStatus = (await duplicateCall).status;
    } finally {
      fixture.releaseFirstBusinessCall?.();
    }
    const outcomes = await Promise.allSettled([firstCall, ...(duplicateCall ? [duplicateCall] : [])]);
    expect(outcomes.every((outcome) => outcome.status === "fulfilled")).toBe(true);
    expect(fixture.businessCalls).toBe(1);
    expect(duplicateStatus).toBe("RUNNING");
  }, 60_000);

  it("recovers a running leased run only for the current later job attempt", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const externalOrganizationId = `research-fixture:${suffix}`;
    organizations.add(externalOrganizationId);
    const workspace = await db.workspace.create({ data: { externalOrganizationId, name: `Research fixture ${suffix}` } });
    const project = await db.project.create({ data: { workspaceId: workspace.id, externalProjectId: `research:${suffix}`, name: "Research fixture" } });
    const site = await db.site.create({ data: { projectId: project.id, domain: `research-${suffix}.example` } });
    const policy = await db.researchPolicy.create({ data: { siteId: site.id, providers: ["news"], monthlyBudget: 20, recencyDays: 90 } });
    const queries = ["fixture demand query alpha", "fixture demand query beta"];
    const run = await db.researchRun.create({ data: {
      siteId: site.id,
      projectId: project.id,
      title: "Leased retry fixture",
      brief: { language: "en", market: "United States", topics: ["fixture topic"] },
      topics: ["fixture topic"],
      recencyDays: 90,
      policyRevision: policy.revision,
      providerSet: ["news"],
      plan: newsPlan(site, queries),
      planVersion: "research-plan/1",
      status: "QUEUED",
    } });
    const leaseUntil = new Date(Date.now() + 5 * 60_000);
    const job = await db.job.create({ data: {
      projectId: project.id,
      siteId: site.id,
      kind: "RESEARCH_RUN",
      status: "RUNNING",
      payload: { researchRunId: run.id },
      idempotencyKey: `research-run:${run.id}`,
      attempts: 1,
      leaseOwner: "worker-1",
      leaseExpiresAt: leaseUntil,
    } });

    let enteredResolve!: () => void;
    const enteredBusinessWork = new Promise<void>((resolve) => { enteredResolve = resolve; });
    fixture.holdFirstBusinessCall = true;
    fixture.businessEntered = enteredResolve;
    const firstCall = runWithLease(run.id, {
      siteId: site.id, projectId: project.id,
      lease: { jobId: job.id, workerId: "worker-1", attempt: 1 },
    });
    const outstanding: Promise<unknown>[] = [firstCall];
    let terminalState: {
      status: string;
      stage: string | null;
      report: unknown;
      dispatchAttempt: number | null;
    } | null = null;
    const readRunState = () => db.researchRun.findUniqueOrThrow({
      where: { id: run.id },
      select: { status: true, stage: true, report: true, dispatchAttempt: true },
    });

    try {
      await enteredBusinessWork;
      const firstState = await readRunState();
      expect(firstState.status).toBe("RUNNING");
      expect(firstState.dispatchAttempt).toBe(1);

      const sameAttempt = runWithLease(run.id, {
        siteId: site.id, projectId: project.id,
        lease: { jobId: job.id, workerId: "worker-1", attempt: 1 },
      });
      outstanding.push(sameAttempt);
      await Promise.allSettled([sameAttempt]);
      expect(fixture.businessCalls).toBe(1);
      expect(await readRunState()).toEqual(firstState);

      // Model a retry issued by the queue: same canonical job, now on attempt 2.
      await db.job.update({ where: { id: job.id }, data: {
        attempts: 2,
        leaseOwner: "worker-2",
        leaseExpiresAt: new Date(Date.now() + 5 * 60_000),
      } });
      const beforeInvalidClaims = await readRunState();

      await db.job.update({ where: { id: job.id }, data: { leaseExpiresAt: new Date(Date.now() - 1_000) } });
      const expired = runWithLease(run.id, {
        siteId: site.id, projectId: project.id,
        lease: { jobId: job.id, workerId: "worker-2", attempt: 2 },
      });
      outstanding.push(expired);
      await Promise.allSettled([expired]);
      expect(await readRunState()).toEqual(beforeInvalidClaims);

      await db.job.update({ where: { id: job.id }, data: { leaseExpiresAt: new Date(Date.now() + 5 * 60_000) } });
      const wrongWorker = runWithLease(run.id, {
        siteId: site.id, projectId: project.id,
        lease: { jobId: job.id, workerId: "worker-not-owner", attempt: 2 },
      });
      outstanding.push(wrongWorker);
      await Promise.allSettled([wrongWorker]);
      expect(await readRunState()).toEqual(beforeInvalidClaims);
      expect(fixture.businessCalls).toBe(1);

      const validAttempt = runWithLease(run.id, {
        siteId: site.id, projectId: project.id,
        lease: { jobId: job.id, workerId: "worker-2", attempt: 2 },
      });
      outstanding.push(validAttempt);
      await validAttempt;
      terminalState = await readRunState();
      expect(["COMPLETED", "PARTIAL"]).toContain(terminalState.status);
      expect(terminalState.dispatchAttempt).toBe(2);
      expect(fixture.businessCalls).toBe(2);
      expect(fixture.queries).toEqual(queries);
    } finally {
      fixture.releaseFirstBusinessCall?.();
      await Promise.allSettled(outstanding);
    }

    expect(terminalState).not.toBeNull();
    expect(await readRunState()).toEqual(terminalState);
    expect(fixture.queries).toEqual(queries);
  }, 60_000);

  it("dispatches a scheduled retry only from its exact one-attempt retry lease", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const externalOrganizationId = `research-fixture:${suffix}`;
    organizations.add(externalOrganizationId);
    const workspace = await db.workspace.create({ data: { externalOrganizationId, name: `Research fixture ${suffix}` } });
    const project = await db.project.create({ data: { workspaceId: workspace.id, externalProjectId: `research:${suffix}`, name: "Research fixture" } });
    const site = await db.site.create({ data: { projectId: project.id, domain: `research-${suffix}.example` } });
    const policy = await db.researchPolicy.create({ data: { siteId: site.id, providers: ["news"], monthlyBudget: 20, recencyDays: 90 } });
    const queries = ["scheduled retry demand query"];
    const run = await db.researchRun.create({ data: {
      siteId: site.id,
      projectId: project.id,
      kind: "MARKET",
      trigger: "SCHEDULED",
      scheduleKey: `monthly:${suffix}`,
      title: "Scheduled retry fixture",
      brief: { language: "en", market: "United States", topics: ["fixture topic"] },
      topics: ["fixture topic"],
      recencyDays: 90,
      policyRevision: policy.revision,
      providerSet: ["news"],
      plan: {
        ...newsPlan(site, queries),
        questions: [
          ...newsPlan(site, queries).questions,
          { ...newsPlan(site, []).questions[0], id: "first-party-goals", question: "Which current goals does the evidence address?" },
        ],
      },
      planVersion: "research-plan/1",
      status: "FAILED",
      dispatchAttempt: 2,
      dispatchJobKey: null,
    } });
    const oldJob = await db.job.create({ data: {
      projectId: project.id,
      siteId: site.id,
      kind: "RESEARCH_RUN",
      status: "RUNNING",
      payload: { researchRunId: run.id },
      idempotencyKey: `research-run:${run.id}`,
      attempts: 3,
      maxAttempts: 3,
      leaseOwner: "original-worker",
      leaseExpiresAt: new Date(Date.now() + 5 * 60_000),
    } });

    const retryKey = `research-run:${run.id}:retry`;
    await db.researchRun.update({ where: { id: run.id }, data: {
      status: "QUEUED",
      dispatchJobKey: retryKey,
      completedAt: null,
      errorCode: null,
    } });

    const direct = await runResearchRun(run.id);
    expect(direct.status).toBe("QUEUED");
    await expect(runWithLease(run.id, {
      siteId: site.id,
      projectId: project.id,
      lease: { jobId: oldJob.id, workerId: "original-worker", attempt: 3 },
    })).rejects.toThrow();
    expect(fixture.businessCalls).toBe(0);
    expect(fixture.queries).toEqual([]);

    const retryJob = await db.job.create({ data: {
      projectId: project.id,
      siteId: site.id,
      kind: "RESEARCH_RUN",
      status: "RUNNING",
      payload: { researchRunId: run.id },
      idempotencyKey: retryKey,
      attempts: 1,
      maxAttempts: 1,
      leaseOwner: "retry-worker",
      leaseExpiresAt: new Date(Date.now() + 5 * 60_000),
    } });
    await runWithLease(run.id, {
      siteId: site.id,
      projectId: project.id,
      lease: { jobId: retryJob.id, workerId: "retry-worker", attempt: 1 },
    });

    const completed = await db.researchRun.findUniqueOrThrow({
      where: { id: run.id },
      select: { status: true, scheduleKey: true, dispatchJobKey: true, dispatchAttempt: true },
    });
    expect(["COMPLETED", "PARTIAL"]).toContain(completed.status);
    expect(completed).toMatchObject({
      scheduleKey: `monthly:${suffix}`,
      dispatchJobKey: retryKey,
      dispatchAttempt: 1,
    });
    expect(fixture.businessCalls).toBe(1);
    expect(fixture.queries).toEqual(queries);
  }, 60_000);
});
