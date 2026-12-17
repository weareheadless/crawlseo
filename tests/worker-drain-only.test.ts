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
}));

vi.mock("@next/env", () => ({ loadEnvConfig: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: { $disconnect: mocks.disconnect } }));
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
vi.mock("@/lib/research/runner", () => ({ runResearchRun: vi.fn() }));
vi.mock("@/lib/jobs/research-pipeline-job", () => ({ runPipelineJob: vi.fn() }));
vi.mock("@/lib/agent-tasks/runner", () => ({ runAgentTask: vi.fn() }));
vi.mock("@/lib/agent-tasks/wix-page", () => ({ resumeWixPageDelivery: vi.fn(), runWixPageTask: vi.fn() }));
vi.mock("@/lib/editorial-service/article-task", () => ({ reconcileEditorialArticleTask: vi.fn() }));
vi.mock("@/lib/dataforseo/research-evidence", () => ({ bridgeKeywordRunToEvidence: vi.fn(), releaseBridgedRunResult: vi.fn() }));
vi.mock("@/lib/dataforseo/run-shadow", () => ({ syncArticleRunToResearchRun: vi.fn() }));
vi.mock("@/lib/dataforseo/seo-research-evidence", () => ({ bridgePrelaunchRunToEvidence: vi.fn(), bridgeSeoResearchRunToEvidence: vi.fn() }));
vi.mock("@/lib/funnel/join-runner", () => ({ runJoinFollowUps: vi.fn() }));
vi.mock("@/lib/tenants/analysis", () => ({ ensureTenantAnalysis: vi.fn() }));
vi.mock("@/lib/research/monthly-bundle", () => ({ BundleError: class BundleError extends Error {}, runMonthlyBundle: vi.fn() }));

import { main } from "../scripts/job-worker";

const job = {
  id: "job-1",
  kind: JobKind.GSC_SYNC,
  siteId: null,
  projectId: null,
  payload: {},
  attempts: 1,
} as never;

beforeEach(() => {
  vi.clearAllMocks();
  process.env.CRAWLSEO_WORKER_DRAIN_ONLY = "1";
});

afterEach(() => {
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
