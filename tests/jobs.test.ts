import { beforeEach, describe, expect, it, vi } from "vitest";

const mockDb = vi.hoisted(() => ({
  $executeRaw: vi.fn(),
  $queryRaw: vi.fn(),
  job: {
    findUnique: vi.fn(),
    updateMany: vi.fn(),
  },
}));

vi.mock("@/lib/db", () => ({ db: mockDb }));

import { claimNextJob, failJob, heartbeatJob } from "@/lib/jobs/queue";

describe("durable job queue", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.$executeRaw.mockResolvedValue(0);
    mockDb.$queryRaw.mockResolvedValue([]);
    mockDb.job.updateMany.mockResolvedValue({ count: 1 });
  });

  it("reclaims an available job with a worker lease", async () => {
    mockDb.$queryRaw.mockResolvedValue([{ id: "job-1" }]);
    mockDb.job.findUnique.mockResolvedValue({ id: "job-1", status: "RUNNING" });

    await expect(claimNextJob("worker-1", 120)).resolves.toEqual({
      id: "job-1",
      status: "RUNNING",
    });
    expect(mockDb.$executeRaw).toHaveBeenCalledTimes(2);
    expect(mockDb.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it("claims only the named job when one is given", async () => {
    mockDb.$queryRaw.mockResolvedValue([{ id: "job-7" }]);
    mockDb.job.findUnique.mockResolvedValue({ id: "job-7", status: "RUNNING" });

    await claimNextJob("smoke-1", 120, "job-7");
    const [, ...values] = mockDb.$queryRaw.mock.calls[0];
    expect(values).toContain("job-7");
  });

  it("leaves the filter open when no job id is given", async () => {
    mockDb.$queryRaw.mockResolvedValue([]);

    await claimNextJob("worker-1", 120);
    const [, ...values] = mockDb.$queryRaw.mock.calls[0];
    expect(values).toContain(null);
  });

  it("heartbeats only the job owned by the worker", async () => {
    await expect(heartbeatJob("job-1", "worker-1", 120)).resolves.toBe(true);
    expect(mockDb.job.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "job-1", status: "RUNNING", leaseOwner: "worker-1" },
      })
    );
  });

  it("returns a pending retry before exhausting attempts", async () => {
    await failJob({ id: "job-1", attempts: 1, maxAttempts: 3 }, "worker-1", "GSC_SYNC_FAILED");

    expect(mockDb.job.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "job-1", status: "RUNNING", leaseOwner: "worker-1" },
        data: expect.objectContaining({
          status: "PENDING",
          lastErrorCode: "GSC_SYNC_FAILED",
          leaseOwner: null,
          leaseExpiresAt: null,
        }),
      })
    );
  });

  it("marks an explicitly terminal failure failed immediately even when attempts remain", async () => {
    await failJob(
      { id: "job-terminal", attempts: 1, maxAttempts: 5 },
      "worker-1",
      "PIPELINE_BLOCKED: bundle approval required",
      { terminal: true },
    );

    expect(mockDb.job.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "job-terminal", status: "RUNNING", leaseOwner: "worker-1" },
        data: expect.objectContaining({
          status: "FAILED",
          lastErrorCode: "PIPELINE_BLOCKED: bundle approval required",
          leaseOwner: null,
          leaseExpiresAt: null,
        }),
      }),
    );
  });
});
