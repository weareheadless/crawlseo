import { describe, expect, it, vi } from "vitest";
import { reapStaleResearchRuns } from "@/lib/research/recovery";

/**
 * A fake database for the recovery pass. It answers only the reads the pass is
 * allowed to make, and keeps the writes so a test can assert the exact terminal
 * state rather than a side effect of ordering.
 */

type RunStatus = "RUNNING" | "QUEUED";
type JobStatus = "PENDING" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";

type FakeRun = { id: string; status: RunStatus; createdAt?: Date | null; startedAt?: Date | null };
type FakeJob = { id: string; status: JobStatus; createdAt: Date; updatedAt: Date };

function fakeDb(input: {
  runs: FakeRun[];
  jobs?: Record<string, FakeJob[]>;
  findings?: Record<string, number>;
  sources?: Record<string, number>;
  expiredClaims?: number;
  malformedRunId?: string;
}) {
  const jobs = input.jobs ?? {};
  const updates: Array<{ where: { id: string }; data: Record<string, unknown> }> = [];
  const newestFirst = (list: FakeJob[]) => [...list].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

  const db = {
    researchRun: {
      findMany: vi.fn(async () =>
        input.runs.map((run) => ({
          id: run.id,
          status: run.status,
          createdAt: run.createdAt ?? null,
          startedAt: run.startedAt ?? null,
        }))
      ),
      update: vi.fn(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
        updates.push(args);
        return args.data;
      }),
    },
    job: {
      findFirst: vi.fn(
        async (args: { where: { payload: { equals: string }; status?: JobStatus | { in: JobStatus[] } } }) => {
          const runId = args.where.payload.equals;
          const status = args.where.status;
          const matched = (jobs[runId] ?? []).filter((job) => {
            if (!status) return true;
            return typeof status === "string" ? job.status === status : status.in.includes(job.status);
          });
          const newest = newestFirst(matched)[0];
          return newest ? { id: newest.id, status: newest.status, updatedAt: newest.updatedAt } : null;
        }
      ),
    },
    researchFinding: {
      count: vi.fn(async (args: { where: { runId: string } }) => {
        if (input.malformedRunId === args.where.runId) throw new Error("run row is malformed");
        return input.findings?.[args.where.runId] ?? 0;
      }),
    },
    researchSource: {
      count: vi.fn(async (args: { where: { runId: string } }) => input.sources?.[args.where.runId] ?? 0),
    },
    researchDispatchClaim: {
      deleteMany: vi.fn(async () => ({ count: input.expiredClaims ?? 0 })),
    },
  };

  return { db, updates, findFirst: db.job.findFirst, deleteMany: db.researchDispatchClaim.deleteMany };
}

const now = new Date("2026-12-11T00:00:00.000Z");
const threeDaysAgo = new Date("2026-12-08T00:00:00.000Z");
const oneHourAgo = new Date("2026-12-10T23:00:00.000Z");
const tenMinutesAgo = new Date("2026-12-10T23:50:00.000Z");

describe("research run recovery", () => {
  it("fails a RUNNING run whose job is gone as WORKER_LOST", async () => {
    const { db, updates } = fakeDb({ runs: [{ id: "run-lost", status: "RUNNING", createdAt: threeDaysAgo, startedAt: threeDaysAgo }] });

    const result = await reapStaleResearchRuns(db as never, { now });

    expect(result).toMatchObject({ examined: 1, reconciled: 0, failed: 1, claimsReleased: 0 });
    expect(result.details).toEqual(["run-lost WORKER_LOST (running 3d)"]);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toEqual({
      where: { id: "run-lost" },
      data: { status: "FAILED", stage: "failed", errorCode: "WORKER_LOST", completedAt: now },
    });
  });

  it("fails a QUEUED run whose dispatch never reached a queue as DISPATCH_LOST", async () => {
    const { db, updates } = fakeDb({ runs: [{ id: "run-undispatched", status: "QUEUED", createdAt: oneHourAgo }] });

    const result = await reapStaleResearchRuns(db as never, { now });

    expect(result.failed).toBe(1);
    expect(result.details[0]).toContain("DISPATCH_LOST");
    expect(updates[0]?.data).toMatchObject({ status: "FAILED", errorCode: "DISPATCH_LOST", completedAt: now });
  });

  it("leaves a RUNNING run alone while its job is still pending", async () => {
    const { db, updates } = fakeDb({
      runs: [{ id: "run-live", status: "RUNNING", createdAt: threeDaysAgo, startedAt: threeDaysAgo }],
      jobs: {
        "run-live": [{ id: "job-live", status: "PENDING", createdAt: threeDaysAgo, updatedAt: threeDaysAgo }],
      },
    });

    const result = await reapStaleResearchRuns(db as never, { now });

    expect(result).toMatchObject({ examined: 1, reconciled: 0, failed: 0 });
    expect(result.details).toEqual([]);
    expect(updates).toEqual([]);
  });

  it("leaves a failure alone when the job is only running, not finished", async () => {
    const { db, updates } = fakeDb({
      runs: [{ id: "run-running", status: "RUNNING", createdAt: threeDaysAgo, startedAt: threeDaysAgo }],
      jobs: {
        // An older attempt failed; the retry is claimed right now.
        "run-running": [
          { id: "job-old", status: "FAILED", createdAt: threeDaysAgo, updatedAt: threeDaysAgo },
          { id: "job-live", status: "RUNNING", createdAt: new Date("2026-12-10T23:55:00.000Z"), updatedAt: tenMinutesAgo },
        ],
      },
    });

    const result = await reapStaleResearchRuns(db as never, { now });

    expect(result.failed).toBe(0);
    expect(updates).toEqual([]);
  });

  it("reconciles a run whose completed job lost its final status write", async () => {
    const finished = new Date("2026-12-07T10:14:50.528Z");
    const { db, updates } = fakeDb({
      runs: [{ id: "run-finished", status: "QUEUED", createdAt: new Date("2026-12-07T10:00:03.164Z") }],
      jobs: {
        // The retry queued after the run had already completed was lost. It must
        // not turn a run that produced findings into a failure.
        "run-finished": [
          { id: "job-completed", status: "COMPLETED", createdAt: new Date("2026-12-07T10:00:03.179Z"), updatedAt: finished },
          { id: "job-retry", status: "FAILED", createdAt: new Date("2026-12-08T19:10:58.967Z"), updatedAt: new Date("2026-12-08T20:05:48.717Z") },
        ],
      },
      findings: { "run-finished": 4 },
      sources: { "run-finished": 29 },
    });

    const result = await reapStaleResearchRuns(db as never, { now });

    expect(result).toMatchObject({ reconciled: 1, failed: 0 });
    expect(result.details[0]).toContain("run-finished COMPLETED (4 finding(s), 29 source(s)");
    expect(updates).toEqual([
      {
        where: { id: "run-finished" },
        data: {
          status: "COMPLETED",
          stage: "completed",
          errorCode: null,
          completedAt: finished,
          findingCount: 4,
          sourceCount: 29,
        },
      },
    ]);
  });

  it("fails a completed job that produced no finding as RUN_STATE_LOST", async () => {
    const finished = new Date("2026-12-07T10:14:50.528Z");
    const { db, updates } = fakeDb({
      runs: [{ id: "run-empty", status: "QUEUED", createdAt: new Date("2026-12-07T10:00:03.164Z") }],
      jobs: {
        "run-empty": [
          { id: "job-completed", status: "COMPLETED", createdAt: new Date("2026-12-07T10:00:03.179Z"), updatedAt: finished },
          { id: "job-retry", status: "FAILED", createdAt: new Date("2026-12-08T19:10:58.967Z"), updatedAt: new Date("2026-12-08T20:05:48.717Z") },
        ],
      },
      findings: { "run-empty": 0 },
      sources: { "run-empty": 1 },
    });

    const result = await reapStaleResearchRuns(db as never, { now });

    expect(result).toMatchObject({ reconciled: 0, failed: 1 });
    expect(result.details[0]).toContain("RUN_STATE_LOST");
    expect(updates[0]?.data).toMatchObject({ status: "FAILED", errorCode: "RUN_STATE_LOST", completedAt: now });
  });

  it("fails a run whose job is failed as JOB_FAILED", async () => {
    const { db, updates } = fakeDb({
      runs: [{ id: "run-failedjob", status: "QUEUED", createdAt: oneHourAgo }],
      jobs: {
        "run-failedjob": [{ id: "job-failed", status: "FAILED", createdAt: oneHourAgo, updatedAt: oneHourAgo }],
      },
    });

    const result = await reapStaleResearchRuns(db as never, { now });

    expect(result.failed).toBe(1);
    expect(updates[0]?.data).toMatchObject({ errorCode: "JOB_FAILED", completedAt: now });
  });

  it("leaves a run inside its grace period untouched", async () => {
    const { db, updates } = fakeDb({
      runs: [
        { id: "run-young", status: "RUNNING", createdAt: oneHourAgo, startedAt: oneHourAgo },
        { id: "run-recent", status: "QUEUED", createdAt: tenMinutesAgo },
      ],
    });

    const result = await reapStaleResearchRuns(db as never, { now });

    expect(result).toMatchObject({ examined: 2, reconciled: 0, failed: 0 });
    expect(updates).toEqual([]);
  });

  it("deletes expired dispatch claims once per pass", async () => {
    const { db, deleteMany } = fakeDb({
      runs: [{ id: "run-young", status: "QUEUED", createdAt: tenMinutesAgo }],
      expiredClaims: 12,
    });

    const result = await reapStaleResearchRuns(db as never, { now });

    expect(result.claimsReleased).toBe(12);
    expect(deleteMany).toHaveBeenCalledTimes(1);
    expect(deleteMany).toHaveBeenCalledWith({ where: { leaseExpiresAt: { lt: now } } });
  });

  it("keeps going when one run is malformed and names it", async () => {
    const { db, updates } = fakeDb({
      runs: [
        { id: "run-broken", status: "RUNNING", createdAt: threeDaysAgo, startedAt: threeDaysAgo },
        { id: "run-lost", status: "RUNNING", createdAt: threeDaysAgo, startedAt: threeDaysAgo },
      ],
      jobs: {
        "run-broken": [{ id: "job-done", status: "COMPLETED", createdAt: threeDaysAgo, updatedAt: threeDaysAgo }],
      },
      malformedRunId: "run-broken",
      expiredClaims: 2,
    });

    const result = await reapStaleResearchRuns(db as never, { now });

    expect(result.examined).toBe(2);
    expect(result.failed).toBe(1);
    expect(result.claimsReleased).toBe(2);
    expect(result.details.some((line) => line.startsWith("run-broken skipped:"))).toBe(true);
    expect(updates.map((update) => update.where.id)).toEqual(["run-lost"]);
  });

  it("skips a RUNNING run with no start time and names it", async () => {
    const { db, updates } = fakeDb({ runs: [{ id: "run-untimed", status: "RUNNING", createdAt: threeDaysAgo, startedAt: null }] });

    const result = await reapStaleResearchRuns(db as never, { now });

    expect(result.examined).toBe(1);
    expect(result.failed).toBe(0);
    expect(result.details).toEqual(["run-untimed skipped: no startedAt"]);
    expect(updates).toEqual([]);
  });
});
