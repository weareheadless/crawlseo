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

vi.hoisted(() => {
  vi.stubEnv("JOB_WORKER_POLL_MS", "1000");
});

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
  vi.resetAllMocks();
  mocks.claimNextJob.mockResolvedValue(null);
  vi.useFakeTimers();
  vi.stubEnv("MONTHLY_CYCLE_INTERVAL_MS", "60000");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("worker drain-only mode", () => {
  beforeEach(() => {
    vi.stubEnv("CRAWLSEO_WORKER_DRAIN_ONLY", "1");
  });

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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function watchWorker() {
  const term = process.listeners("SIGTERM");
  const interrupt = process.listeners("SIGINT");
  const urgency = process.listeners("SIGURG");
  const running = main();
  return {
    running,
    requestDrain() {
      const listeners = process.listeners("SIGURG").filter((listener) => !urgency.includes(listener));
      expect(listeners).toHaveLength(1);
      listeners[0]("SIGURG");
    },
    stop(signal: "SIGTERM" | "SIGINT" = "SIGTERM") {
      // Exercise only the worker's registered handler, not the test runner's.
      const listeners = process.listeners(signal).filter(
        (listener) => !(signal === "SIGTERM" ? term : interrupt).includes(listener),
      );
      expect(listeners).toHaveLength(1);
      listeners[0](signal);
    },
    expectClean() {
      expect(process.listeners("SIGTERM")).toEqual(term);
      expect(process.listeners("SIGINT")).toEqual(interrupt);
      expect(process.listeners("SIGURG")).toEqual(urgency);
      expect(vi.getTimerCount()).toBe(0);
      expect(mocks.disconnect).toHaveBeenCalledTimes(1);
    },
  };
}

const recoveryResult = { examined: 0, reconciled: 0, failed: 0, claimsReleased: 0, details: [] };

describe("scheduled worker lifecycle", () => {
  beforeEach(() => {
    vi.stubEnv("CRAWLSEO_WORKER_DRAIN_ONLY", undefined);
  });

  describe.skipIf(process.platform !== "linux")("cooperative idle drain", () => {
    it("discards a request during a cycle, then checks the queue again on a fresh request", async () => {
      const cycle = deferred<[]>();
      mocks.runSiteCycle.mockReturnValueOnce(cycle.promise);
      const worker = watchWorker();
      await vi.advanceTimersByTimeAsync(0);
      worker.requestDrain();
      cycle.resolve([]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(mocks.disconnect).not.toHaveBeenCalled();
      const claims = mocks.claimNextJob.mock.calls.length;
      worker.requestDrain();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(mocks.claimNextJob).toHaveBeenCalledTimes(claims + 1);
      await worker.running;
      worker.expectClean();
    });

    it("cancels an idle exit if the cycle starts while confirming the empty queue", async () => {
      const claim = deferred<null>();
      const worker = watchWorker();
      await vi.advanceTimersByTimeAsync(58_000);
      mocks.claimNextJob.mockReturnValueOnce(claim.promise);
      worker.requestDrain();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(mocks.runSiteCycle).toHaveBeenCalledTimes(2);
      claim.resolve(null);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(mocks.disconnect).not.toHaveBeenCalled();
      worker.stop();
      await vi.advanceTimersByTimeAsync(1_000);
      await worker.running;
      worker.expectClean();
    });

    it("forgets a request on new work or recovery", async () => {
      const worker = watchWorker();
      await vi.advanceTimersByTimeAsync(0);
      worker.requestDrain();
      mocks.claimNextJob.mockResolvedValueOnce(job);
      await vi.advanceTimersByTimeAsync(2_000);
      // Even a rejected claim (this fixture lacks its site) invalidates the idle observation.
      expect(mocks.failJob).toHaveBeenCalledTimes(1);
      expect(mocks.disconnect).not.toHaveBeenCalled();
      worker.requestDrain();
      vi.setSystemTime(Date.now() + 10 * 60_000);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(mocks.reapStaleResearchRuns).toHaveBeenCalledTimes(2);
      expect(mocks.disconnect).not.toHaveBeenCalled();
      worker.stop();
      await vi.advanceTimersByTimeAsync(1_000);
      await worker.running;
      worker.expectClean();
    });
  });

  it("keeps polling without overlapping cycles, then waits for an active cycle on stop", async () => {
    const firstCycle = deferred<[]>();
    const secondCycle = deferred<[]>();
    mocks.runSiteCycle.mockReturnValueOnce(firstCycle.promise).mockReturnValueOnce(secondCycle.promise);
    const worker = watchWorker();

    await vi.advanceTimersByTimeAsync(0);
    const firstClaimCount = mocks.claimNextJob.mock.calls.length;
    expect(firstClaimCount).toBeGreaterThan(0);
    expect(mocks.runSiteCycle).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(mocks.claimNextJob.mock.calls.length).toBeGreaterThan(firstClaimCount);
    expect(mocks.runSiteCycle).toHaveBeenCalledTimes(1);

    firstCycle.resolve([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.runSiteCycle).toHaveBeenCalledTimes(2);

    worker.stop();
    const stoppedClaimCount = mocks.claimNextJob.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.claimNextJob).toHaveBeenCalledTimes(stoppedClaimCount);
    expect(mocks.runSiteCycle).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    expect(mocks.disconnect).not.toHaveBeenCalled();

    secondCycle.resolve([]);
    await worker.running;
    worker.expectClean();
  });

  it("preserves a fatal polling error but waits for the active cycle before disconnecting", async () => {
    const cycle = deferred<[]>();
    const claim = deferred<null>();
    const error = new Error("polling failed");
    mocks.runSiteCycle.mockReturnValueOnce(cycle.promise);
    mocks.claimNextJob.mockReturnValueOnce(claim.promise);
    const worker = watchWorker();
    const rejected = expect(worker.running).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.claimNextJob).toHaveBeenCalledTimes(1);

    claim.reject(error);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.claimNextJob).toHaveBeenCalledTimes(1);
    expect(mocks.runSiteCycle).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(mocks.disconnect).not.toHaveBeenCalled();

    cycle.reject(new Error("site cycle failed"));
    await rejected;
    worker.expectClean();
  });

  it("does not schedule a cycle or claim a job after a stop during startup recovery", async () => {
    const recovery = deferred<typeof recoveryResult>();
    mocks.reapStaleResearchRuns.mockReturnValueOnce(recovery.promise);
    const worker = watchWorker();
    expect(mocks.reapStaleResearchRuns).toHaveBeenCalledTimes(1);
    worker.stop("SIGINT");
    expect(mocks.disconnect).not.toHaveBeenCalled();

    recovery.resolve(recoveryResult);
    await worker.running;
    expect(mocks.runSiteCycle).not.toHaveBeenCalled();
    expect(mocks.claimNextJob).not.toHaveBeenCalled();
    worker.expectClean();
  });

  it("does not claim or start another cycle after a stop during periodic recovery", async () => {
    const recovery = deferred<typeof recoveryResult>();
    mocks.reapStaleResearchRuns.mockResolvedValueOnce(recoveryResult).mockReturnValueOnce(recovery.promise);
    const worker = watchWorker();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.claimNextJob).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 10 * 60_000);
    await vi.advanceTimersToNextTimerAsync();
    expect(mocks.reapStaleResearchRuns).toHaveBeenCalledTimes(2);
    const cycleCount = mocks.runSiteCycle.mock.calls.length;
    worker.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.disconnect).not.toHaveBeenCalled();

    recovery.resolve(recoveryResult);
    await worker.running;
    expect(mocks.claimNextJob).toHaveBeenCalledTimes(1);
    expect(mocks.runSiteCycle).toHaveBeenCalledTimes(cycleCount);
    worker.expectClean();
  });

  it("removes signal handlers even when disconnect fails, without retrying disconnect", async () => {
    vi.stubEnv("CRAWLSEO_WORKER_DRAIN_ONLY", "1");
    const error = new Error("disconnect failed");
    mocks.disconnect.mockRejectedValueOnce(error);
    const worker = watchWorker();

    await expect(worker.running).rejects.toBe(error);
    worker.expectClean();
  });
});
