import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JobKind } from "@prisma/client";

const mocks = vi.hoisted(() => ({
  claimNextJob: vi.fn(),
  failJob: vi.fn(async () => undefined),
  completeJob: vi.fn(async () => undefined),
  deferJob: vi.fn(async () => undefined),
  disconnect: vi.fn(async () => undefined),
  runSiteCycle: vi.fn(async () => []),
  reapStaleResearchRuns: vi.fn(async () => ({ examined: 0, reconciled: 0, failed: 0, claimsReleased: 0, details: [] })),
  runPipelineJob: vi.fn(),
  runResearchRun: vi.fn(),
  site: vi.fn(),
  marketRun: vi.fn(),
  job: vi.fn(),
}));

vi.mock("@next/env", () => ({ loadEnvConfig: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: {
  $disconnect: mocks.disconnect,
  site: { findUnique: mocks.site },
  job: { findUnique: mocks.job },
  researchRun: { findFirst: mocks.marketRun },
} }));
vi.mock("@/lib/jobs/queue", () => ({
  claimNextJob: mocks.claimNextJob,
  completeJob: mocks.completeJob,
  completeSyncRun: vi.fn(async () => undefined),
  createSyncRun: vi.fn(async () => ({ id: "sync-1" })),
  deferJob: mocks.deferJob,
  failJob: mocks.failJob,
  failSyncRun: vi.fn(async () => undefined),
  heartbeatJob: vi.fn(async () => undefined),
  startSyncRun: vi.fn(async () => undefined),
}));
vi.mock("@/lib/jobs/site-cycle", () => ({ runSiteCycle: mocks.runSiteCycle }));
vi.mock("@/lib/research/recovery", () => ({ reapStaleResearchRuns: mocks.reapStaleResearchRuns }));
vi.mock("@/lib/workers/gsc-sync", () => ({ syncGSCDataForProject: vi.fn(), syncGSCDataForSite: vi.fn() }));
vi.mock("@/lib/workers/ga4-sync", () => ({ syncGA4DataForProject: vi.fn() }));
vi.mock("@/lib/workers/vitals-sync", () => ({ syncVitalsForProject: vi.fn(), syncVitalsForSite: vi.fn() }));
vi.mock("@/lib/crawler/engine", () => ({ runSiteCrawl: vi.fn() }));
vi.mock("@/lib/funnel/backfill", () => ({ refreshFunnelForSite: vi.fn() }));
vi.mock("@/lib/dataforseo/research", () => ({ runSeoResearch: vi.fn() }));
vi.mock("@/lib/dataforseo/prelaunch-runner", () => ({ runPrelaunchResearch: vi.fn() }));
vi.mock("@/lib/dataforseo/article-research", () => ({ runArticleKeywordResearch: vi.fn() }));
vi.mock("@/lib/research/runner", () => ({ runResearchRun: mocks.runResearchRun }));
vi.mock("@/lib/jobs/research-pipeline-job", () => ({ runPipelineJob: mocks.runPipelineJob }));
vi.mock("@/lib/agent-tasks/runner", () => ({ runAgentTask: vi.fn() }));
vi.mock("@/lib/agent-tasks/wix-page", () => ({ resumeWixPageDelivery: vi.fn(), runWixPageTask: vi.fn() }));
vi.mock("@/lib/editorial-service/article-task", () => ({ reconcileEditorialArticleTask: vi.fn() }));
vi.mock("@/lib/dataforseo/research-evidence", () => ({ bridgeKeywordRunToEvidence: vi.fn(), releaseBridgedRunResult: vi.fn() }));
vi.mock("@/lib/dataforseo/run-shadow", () => ({ syncArticleRunToResearchRun: vi.fn() }));
vi.mock("@/lib/dataforseo/seo-research-evidence", () => ({ bridgePrelaunchRunToEvidence: vi.fn(), bridgeSeoResearchRunToEvidence: vi.fn() }));
vi.mock("@/lib/funnel/join-runner", () => ({ runJoinFollowUps: vi.fn() }));
vi.mock("@/lib/tenants/analysis", () => ({ ensureTenantAnalysis: vi.fn() }));
vi.mock("@/lib/research/monthly-bundle", () => ({ BundleError: class BundleError extends Error {}, runMonthlyBundle: vi.fn() }));

import { main, processNextJob } from "../scripts/job-worker";

const job = {
  id: "job-1",
  kind: JobKind.GSC_SYNC,
  siteId: null,
  projectId: null,
  payload: {},
  attempts: 1,
};

beforeEach(() => {
  vi.clearAllMocks();
  process.env.CRAWLSEO_WORKER_DRAIN_ONLY = "1";
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.CRAWLSEO_WORKER_DRAIN_ONLY;
});

describe("worker drain-only mode", () => {
  it("exits when the queue is empty without scheduling a site cycle or recovery", async () => {
    mocks.claimNextJob.mockResolvedValueOnce(null);

    await main();

    expect(mocks.claimNextJob).toHaveBeenCalledTimes(1);
    expect(mocks.runSiteCycle).not.toHaveBeenCalled();
    expect(mocks.reapStaleResearchRuns).not.toHaveBeenCalled();
    expect(mocks.disconnect).toHaveBeenCalledTimes(1);
  });

  it("keeps claiming until empty, then exits without calling runSiteCycle", async () => {
    mocks.claimNextJob.mockResolvedValueOnce(job).mockResolvedValueOnce(null);

    await main();

    expect(mocks.claimNextJob).toHaveBeenCalledTimes(2);
    expect(mocks.failJob).toHaveBeenCalledTimes(1);
    expect(mocks.runSiteCycle).not.toHaveBeenCalled();
    expect(mocks.reapStaleResearchRuns).not.toHaveBeenCalled();
    expect(mocks.disconnect).toHaveBeenCalledTimes(1);
  });
});

describe("worker monthly pipeline purchase gate", () => {
  const payload = {
    month: "2026-11", approval: "scheduled:site-cycle:2026-11",
    domain: "fixture.invalid", policyRevision: 7, marketRunId: "market-1",
  };
  const bundleJob = (overrides: Record<string, unknown> = {}) => ({
    ...job,
    id: "bundle-job",
    kind: JobKind.BUNDLE,
    siteId: "site-1",
    projectId: "project-1",
    attempts: 1,
    idempotencyKey: "cycle:2026-11:bundle",
    payload,
    ...overrides,
  }) as never;

  beforeEach(() => {
    vi.setSystemTime(new Date("2026-11-02T02:00:00Z"));
    mocks.site.mockResolvedValue({
      researchPolicy: { enabled: true, cadence: "weekly" }, project: { researchBudgetTimeZone: "America/Cancun" },
    });
    mocks.marketRun.mockResolvedValue({ id: "market-1", status: "COMPLETED" });
    mocks.job.mockResolvedValue({ id: "bundle-job" });
    mocks.runPipelineJob.mockResolvedValue({ status: "completed", terminal: true, detail: "pipeline complete" });
  });

  it("allows purchase only on the first claim of the canonical BUNDLE job", async () => {
    mocks.claimNextJob.mockResolvedValueOnce(bundleJob());

    await processNextJob();

    expect(mocks.site).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: "site-1", projectId: "project-1", domain: payload.domain, retiredAt: null,
        researchPolicy: { is: { revision: 7 } },
      }),
    }));
    expect(mocks.marketRun).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        siteId: "site-1", projectId: "project-1", kind: "MARKET", policyRevision: 7,
        trigger: "SCHEDULED", scheduleKey: "weekly:2026-10-26",
      }),
    }));
    expect(mocks.runPipelineJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        siteId: "site-1",
        projectId: "project-1",
        month: "2026-11",
        purchaseAllowed: true,
        checkScheduledPurchase: expect.any(Function),
      }),
    );
    expect(mocks.completeJob).toHaveBeenCalledWith("bundle-job", expect.any(String));
    const { checkScheduledPurchase } = mocks.runPipelineJob.mock.calls[0][1];
    expect(mocks.job).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      id: "bundle-job", status: "RUNNING", attempts: 1, leaseOwner: expect.any(String),
      leaseExpiresAt: { gt: expect.any(Date) }, payload: { equals: payload },
    }) }));
    mocks.job.mockResolvedValueOnce(null);
    expect(await checkScheduledPurchase()).toBe(false);
    mocks.marketRun.mockResolvedValueOnce({ id: "replacement", status: "COMPLETED" });
    expect(await checkScheduledPurchase()).toBe(false);
    vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
    expect(await checkScheduledPurchase()).toBe(false);
  });

  it.each([
    ["retry", { attempts: 2, idempotencyKey: "cycle:2026-11:bundle" }],
    ["missing approval", { payload: { ...payload, approval: undefined } }],
    ["different month's approval", { payload: { ...payload, approval: "scheduled:site-cycle:2026-10" } }],
    ["reuse-only claim", { payload: { ...payload, reuseOnly: true } }],
    ["malformed reuse flag", { payload: { ...payload, reuseOnly: "true" } }],
    ["legacy approval", { payload: { month: payload.month, approval: payload.approval } }],
    ["missing market run", { payload: { ...payload, marketRunId: null } }],
    ["malformed policy revision", { payload: { ...payload, policyRevision: "7" } }],
    ["past month", { idempotencyKey: "cycle:2026-10:bundle", payload: { ...payload, month: "2026-10", approval: "scheduled:site-cycle:2026-10" } }],
    ["legacy BUNDLE identity", { idempotencyKey: "legacy-bundle-job" }],
    ["monthly RESEARCH_RUN", { kind: JobKind.RESEARCH_RUN, idempotencyKey: "cycle:2026-11:research", payload: { month: "2026-11", pipeline: "monthly" } }],
  ])("forces reuse-only for a %s", async (_label, overrides) => {
    mocks.claimNextJob.mockResolvedValueOnce(bundleJob(overrides));

    await processNextJob();

    expect(mocks.runPipelineJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ purchaseAllowed: false }),
    );
  });

  it.each([
    [null, false],
    [{ id: "market-2", status: "COMPLETED" }, false],
    [{ id: "market-1", status: "FAILED" }, false],
    [{ id: "market-1", status: "RUNNING" }, false],
    [{ id: "market-1", status: "PARTIAL" }, true],
  ] as const)("rechecks the latest manual research result %j before spending", async (run, purchaseAllowed) => {
    mocks.site.mockResolvedValueOnce({ researchPolicy: { enabled: true, cadence: "manual" }, project: {} });
    mocks.marketRun.mockResolvedValueOnce(run);
    mocks.claimNextJob.mockResolvedValueOnce(bundleJob());
    await processNextJob();
    expect(mocks.marketRun).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        trigger: "MANUAL", scheduleKey: null, policyRevision: 7,
        createdAt: { gte: new Date("2026-11-01Z"), lt: new Date("2026-12-01Z") },
      }),
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    }));
    expect(mocks.runPipelineJob).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ purchaseAllowed }));
  });

  it("does not route an ordinary RESEARCH_RUN through the purchasing pipeline", async () => {
    mocks.claimNextJob.mockResolvedValueOnce(bundleJob({
      kind: JobKind.RESEARCH_RUN,
      idempotencyKey: "research-run:research-1",
      payload: { researchRunId: "research-1" },
    }));

    await processNextJob();

    expect(mocks.runResearchRun).toHaveBeenCalledWith("research-1", {
      siteId: "site-1", projectId: "project-1",
      lease: { jobId: "bundle-job", workerId: expect.any(String), attempt: 1 },
    });
    expect(mocks.runPipelineJob).not.toHaveBeenCalled();
  });

  it.each([
    ["terminal", { status: "blocked", terminal: true, detail: "bundle: approval refused; bundle=blocked" }, { terminal: true }],
    ["retryable", { status: "failed", terminal: false, detail: "topic-map: transient provider failure; bundle=completed topic-map=failed" }, undefined],
  ])("passes %s pipeline outcomes to failJob with the original reason", async (_label, outcome, options) => {
    mocks.runPipelineJob.mockResolvedValueOnce(outcome);
    mocks.claimNextJob.mockResolvedValueOnce(bundleJob());

    await processNextJob();

    expect(mocks.failJob).toHaveBeenCalledWith(
      expect.objectContaining({ id: "bundle-job" }),
      expect.any(String),
      `PIPELINE_${outcome.status.toUpperCase()}: ${outcome.detail}`,
      ...(options ? [options] : []),
    );
    expect(mocks.completeJob).not.toHaveBeenCalled();
  });
});
