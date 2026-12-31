import { JobKind, JobStatus, SyncStatus } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  findJob: vi.fn(),
  updateJob: vi.fn(),
  createSync: vi.fn(),
  updateSync: vi.fn(),
  execute: vi.fn(),
}));

vi.mock("@next/env", () => ({ loadEnvConfig: vi.fn() }));
vi.mock("@/lib/db", () => ({
  db: {
    $executeRaw: async () => 0,
    $queryRaw: mocks.queryRaw,
    job: { findUnique: mocks.findJob, updateMany: mocks.updateJob },
    syncRun: { create: mocks.createSync, update: mocks.updateSync },
  },
}));
vi.mock("@/lib/editorial-service/article-task", () => ({ reconcileEditorialArticleTask: mocks.execute }));
// Other job kinds are not part of this fixture. Do not load their integrations.
vi.mock("@/lib/workers/gsc-sync", () => ({}));
vi.mock("@/lib/workers/ga4-sync", () => ({}));
vi.mock("@/lib/workers/vitals-sync", () => ({}));
vi.mock("@/lib/crawler/engine", () => ({}));
vi.mock("@/lib/funnel/backfill", () => ({}));
vi.mock("@/lib/dataforseo/research", () => ({}));
vi.mock("@/lib/dataforseo/prelaunch-runner", () => ({}));
vi.mock("@/lib/dataforseo/article-research", () => ({}));
vi.mock("@/lib/research/runner", () => ({}));
vi.mock("@/lib/jobs/research-pipeline-job", () => ({}));
vi.mock("@/lib/agent-tasks/runner", () => ({}));
vi.mock("@/lib/agent-tasks/wix-page", () => ({}));
vi.mock("@/lib/dataforseo/research-evidence", () => ({}));
vi.mock("@/lib/dataforseo/run-shadow", () => ({}));
vi.mock("@/lib/dataforseo/seo-research-evidence", () => ({}));
vi.mock("@/lib/funnel/join-runner", () => ({}));
vi.mock("@/lib/tenants/analysis", () => ({}));
vi.mock("@/lib/jobs/site-cycle", () => ({}));
vi.mock("@/lib/research/monthly-bundle", () => ({}));
vi.mock("@/lib/reports/monthly-review-run", () => ({}));
vi.mock("@/lib/research/recovery", () => ({}));
vi.mock("@/lib/plan/refresh", () => ({}));

const tickMs = 10_000;
let processNextJob: typeof import("../scripts/job-worker").processNextJob;

beforeAll(async () => {
  vi.stubEnv("JOB_WORKER_LEASE_SECONDS", "30");
  ({ processNextJob } = await import("../scripts/job-worker"));
});

afterAll(() => vi.unstubAllEnvs());

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  mocks.queryRaw.mockResolvedValue([{ id: "job-fixture" }]);
  mocks.findJob.mockResolvedValue({
    id: "job-fixture",
    kind: JobKind.EDITORIAL_ARTICLE,
    siteId: "site-fixture",
    projectId: null,
    payload: { agentTaskId: "private-fixture-payload" },
    attempts: 1,
    maxAttempts: 2,
  });
  mocks.createSync.mockResolvedValue({ id: "sync-fixture" });
  mocks.updateSync.mockResolvedValue({});
  mocks.updateJob.mockResolvedValue({ count: 1 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("processNextJob heartbeat", () => {
  it("does not start work if the lease was lost while opening the sync run", async () => {
    const start = deferred<void>();
    mocks.updateSync.mockReturnValueOnce(start.promise);
    mocks.updateJob.mockResolvedValueOnce({ count: 0 });
    const worked = processNextJob();
    await vi.advanceTimersByTimeAsync(tickMs);
    start.resolve();
    await expect(worked).resolves.toBe(true);
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.updateSync).toHaveBeenCalledOnce();
    expect(mocks.updateJob).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("logs a sanitized P2024 rejection and renews the lease on the next tick", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const execution = deferred<string>();
    mocks.execute.mockReturnValue(execution.promise);
    mocks.updateJob.mockRejectedValueOnce(
      Object.assign(new Error("private-fixture DB connection details"), { code: "P2024" }),
    );

    const worked = processNextJob();
    await vi.advanceTimersByTimeAsync(tickMs);
    expect(mocks.execute).toHaveBeenCalledOnce();
    expect(mocks.updateJob).toHaveBeenCalledOnce();
    expect(warn.mock.calls).toEqual([
      ["[CrawlSEO worker] job heartbeat failed; will retry on the next tick if still running"],
    ]);

    await vi.advanceTimersByTimeAsync(tickMs);
    expect(mocks.updateJob).toHaveBeenCalledTimes(2);
    expect(mocks.updateJob.mock.calls[1][0].data).toMatchObject({ heartbeatAt: expect.any(Date) });

    execution.resolve("completed");
    await expect(worked).resolves.toBe(true);
    expect(mocks.updateSync.mock.calls[1][0].data.status).toBe(SyncStatus.COMPLETED);
    expect(mocks.updateJob.mock.calls[2][0].data.status).toBe(JobStatus.COMPLETED);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not overlap slow ticks and waits for the active tick before writing failure", async () => {
    const execution = deferred<string>();
    const heartbeat = deferred<{ count: number }>();
    mocks.execute.mockReturnValue(execution.promise);
    mocks.updateJob.mockReturnValueOnce(heartbeat.promise);

    const worked = processNextJob();
    await vi.advanceTimersByTimeAsync(tickMs * 3);
    expect(mocks.updateJob).toHaveBeenCalledOnce();

    execution.reject(new Error("job failed"));
    await vi.advanceTimersByTimeAsync(tickMs * 2);
    expect(vi.getTimerCount()).toBe(0);
    expect(mocks.updateJob).toHaveBeenCalledOnce();
    expect(mocks.updateSync).toHaveBeenCalledOnce(); // Start only.

    heartbeat.resolve({ count: 1 });
    await expect(worked).resolves.toBe(true);
    expect(mocks.updateSync.mock.calls[1][0].data.status).toBe(SyncStatus.FAILED);
    expect(mocks.updateJob.mock.calls[1][0].data).toMatchObject({
      status: JobStatus.PENDING,
      lastErrorCode: "JOB_EXECUTION_FAILED",
    });
  });

  it.each(["success", "failure", "deferral"])("skips %s writes when the last tick reports lease loss", async (outcome) => {
    const execution = deferred<string>();
    const heartbeat = deferred<{ count: number }>();
    mocks.execute.mockReturnValue(execution.promise);
    mocks.updateJob.mockReturnValueOnce(heartbeat.promise);

    const worked = processNextJob();
    await vi.advanceTimersByTimeAsync(tickMs);
    if (outcome === "failure") execution.reject(new Error("job failed"));
    else execution.resolve(outcome === "deferral" ? "waiting" : "completed");
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);

    heartbeat.resolve({ count: 0 });
    await expect(worked).resolves.toBe(true);
    expect(mocks.updateJob).toHaveBeenCalledOnce(); // Heartbeat only.
    expect(mocks.updateSync).toHaveBeenCalledOnce(); // Start only.
  });

  it("stops ticking on lease loss even while execution is still running", async () => {
    const execution = deferred<string>();
    mocks.execute.mockReturnValue(execution.promise);
    mocks.updateJob.mockResolvedValueOnce({ count: 0 });

    const worked = processNextJob();
    await vi.advanceTimersByTimeAsync(tickMs * 3);
    expect(mocks.updateJob).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);

    execution.resolve("completed");
    await expect(worked).resolves.toBe(true);
    expect(mocks.updateJob).toHaveBeenCalledOnce();
    expect(mocks.updateSync).toHaveBeenCalledOnce();
  });
});
