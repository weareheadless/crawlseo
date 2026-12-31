import { describe, expect, it, vi } from "vitest";
import { reapStaleResearchRuns } from "@/lib/research/recovery";

/**
 * A fake database for the recovery pass. It answers only the reads the pass is
 * allowed to make, and keeps the writes so a test can assert the exact terminal
 * state rather than a side effect of ordering.
 */

type RunStatus = "RUNNING" | "QUEUED";
type JobStatus = "PENDING" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";

type FakeRun = {
  id: string; status: RunStatus; createdAt?: Date | null; startedAt?: Date | null; updatedAt?: Date;
  promptVersion?: string; siteId?: string; projectId?: string; kind?: string; idempotencyKey?: string;
  brief?: unknown; report?: unknown; domain?: string; siteProjectId?: string;
};
type FakeJob = { id: string; status: JobStatus; createdAt: Date; updatedAt: Date; attempts?: number; payload?: unknown; projectId?: string };

function fakeDb(input: {
  runs: FakeRun[];
  jobs?: Record<string, FakeJob[]>;
  findings?: Record<string, number>;
  sources?: Record<string, number>;
  expiredClaims?: number;
  malformedRunId?: string;
  racedRunId?: string;
  changeJobAfterRead?: "attempts" | "approval";
}) {
  const jobs = input.jobs ?? {};
  const updates: Array<{ where: Record<string, unknown>; data: Record<string, unknown> }> = [];
  const newestFirst = (list: FakeJob[]) => [...list].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

  const db = {
    researchRun: {
      findMany: vi.fn(async () =>
        input.runs.filter((run) => run.promptVersion === undefined || run.promptVersion === "research-v1" ||
          (run.promptVersion === "monthly-bundle-v1" && run.status === "RUNNING" && run.kind === "SEO")).map((run) => ({
          id: run.id,
          siteId: run.siteId ?? null,
          projectId: run.siteProjectId ?? run.projectId ?? null,
          kind: run.kind ?? "SEO",
          status: run.status,
          createdAt: run.createdAt ?? null,
          startedAt: run.startedAt ?? null,
          updatedAt: run.updatedAt ?? run.createdAt ?? threeDaysAgo,
          promptVersion: run.promptVersion ?? "research-v1",
          idempotencyKey: run.idempotencyKey ?? null,
          brief: run.brief ?? null,
          report: run.report ?? null,
        }))
      ),
      updateMany: vi.fn(async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        if (args.where.id === input.malformedRunId) throw new Error("run row is malformed");
        updates.push(args);
        const candidate = input.runs.find((run) => run.id === args.where.id);
        let bundlePredicateMatches = true;
        if (args.where.promptVersion === "monthly-bundle-v1" && candidate) {
          const relation = args.where.site as { is?: Record<string, unknown> };
          const site = relation.is ?? {};
          const siteProject = site.project as { is?: { retiredAt?: Date | null } };
          const siteJobs = site.jobs as { some?: Record<string, unknown>; none?: Record<string, unknown> };
          const brief = candidate.brief as Record<string, unknown>;
          const payloadPath = (args.where.AND as Array<{ brief: { path: string[]; equals: unknown } }>).every(
            (condition) => condition.brief.equals === condition.brief.path.reduce<unknown>((value, key) =>
              (value as Record<string, unknown> | null)?.[key] ?? null, brief),
          );
          const jobList = jobs[candidate.id] ?? [];
          const matchesJob = (predicate: Record<string, unknown>) => jobList.some((job) =>
            job.id === predicate.id &&
            (job.projectId ?? candidate.projectId) === predicate.projectId &&
            job.status === predicate.status &&
            (job.attempts ?? 1) === predicate.attempts &&
            job.updatedAt.getTime() === (predicate.updatedAt as Date).getTime() &&
            JSON.stringify(job.payload) === JSON.stringify((predicate.payload as { equals: unknown }).equals));
          const canonicalExists = jobList.some((job) => job.id === cycleJobKey);
          bundlePredicateMatches =
            candidate.siteId === site.id &&
            candidate.projectId === site.projectId &&
            (candidate.siteProjectId ?? candidate.projectId) === site.projectId &&
            (candidate.domain ?? bundleDomain) === site.domain &&
            site.retiredAt === null && siteProject?.is?.retiredAt === null &&
            payloadPath &&
            (siteJobs.some ? matchesJob(siteJobs.some) : !canonicalExists);
        }
        return { count: args.where.id === input.racedRunId || !bundlePredicateMatches ? 0 : 1 };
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
      findUnique: vi.fn(async (args: { where: { siteId_kind_idempotencyKey: { siteId: string; idempotencyKey: string } } }) => {
        const { siteId, idempotencyKey } = args.where.siteId_kind_idempotencyKey;
        const run = input.runs.find((candidate) => candidate.siteId === siteId);
        const job = run ? (jobs[run.id] ?? []).find((candidate) => candidate.id === idempotencyKey) : undefined;
        if (!job) return null;
        const snapshot = {
          ...job, projectId: job.projectId ?? run?.projectId,
          attempts: job.attempts ?? 1, payload: structuredClone(job.payload),
        };
        if (input.changeJobAfterRead === "attempts") job.attempts = 2;
        if (input.changeJobAfterRead === "approval") {
          const payload = job.payload as Record<string, unknown>;
          job.payload = { ...payload, approval: "revoked" };
        }
        return snapshot;
      }),
    },
    site: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const run = input.runs.find((candidate) => candidate.siteId === where.id);
        return run ? {
          id: where.id,
          projectId: run.projectId ?? null,
          domain: run.domain ?? bundleDomain,
        } : null;
      }),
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

  return { db, updates, findFirst: db.job.findFirst, findUnique: db.job.findUnique, deleteMany: db.researchDispatchClaim.deleteMany };
}

const now = new Date("2026-12-11T00:00:00.000Z");
const threeDaysAgo = new Date("2026-12-08T00:00:00.000Z");
const oneHourAgo = new Date("2026-12-10T23:00:00.000Z");
const tenMinutesAgo = new Date("2026-12-10T23:50:00.000Z");
const bundleAttempt = "01234567-89ab-4def-8123-456789abcdef";
const bundleMonth = "2026-12";
const bundleDomain = "example.test";
const bundleKey = `monthly:site-bundle:${bundleMonth}:bundle`;
const scheduledApproval = `scheduled:site-cycle:${bundleMonth}`;
const cycleJobKey = `cycle:${bundleMonth}:bundle`;

function bundleRun(overrides: Partial<FakeRun> = {}): FakeRun {
  return {
    id: "bundle-run", siteId: "site-bundle", projectId: "project-bundle", kind: "SEO",
    status: "RUNNING", createdAt: threeDaysAgo, startedAt: threeDaysAgo, updatedAt: threeDaysAgo,
    promptVersion: "monthly-bundle-v1", idempotencyKey: bundleKey, domain: bundleDomain,
    brief: { month: bundleMonth, domain: bundleDomain, attemptToken: bundleAttempt, approvalReference: scheduledApproval, idempotencyKey: bundleKey },
    ...overrides,
  };
}

function scheduledBundleJob(status: JobStatus, overrides: Partial<FakeJob> = {}): FakeJob {
  return {
    id: cycleJobKey, status, createdAt: threeDaysAgo, updatedAt: threeDaysAgo, attempts: 1,
    payload: { month: bundleMonth, domain: bundleDomain, approval: scheduledApproval },
    ...overrides,
  };
}

describe("research run recovery", () => {
  it("fails a RUNNING run whose job is gone as WORKER_LOST", async () => {
    const { db, updates } = fakeDb({ runs: [{ id: "run-lost", status: "RUNNING", createdAt: threeDaysAgo, startedAt: threeDaysAgo }] });

    const result = await reapStaleResearchRuns(db as never, { now });

    expect(result).toMatchObject({ examined: 1, reconciled: 0, failed: 1, claimsReleased: 0 });
    expect(result.details).toEqual(["run-lost WORKER_LOST (running 3d)"]);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toEqual({
      where: { id: "run-lost", status: "RUNNING", updatedAt: threeDaysAgo, promptVersion: "research-v1" },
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

  it("fails a completed job whose run lost its terminal state, preserving evidence", async () => {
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

    expect(result).toMatchObject({ reconciled: 0, failed: 1 });
    expect(result.details[0]).toContain("run-finished RUN_STATE_LOST");
    expect(updates).toEqual([
      {
        where: { id: "run-finished", status: "QUEUED", updatedAt: new Date("2026-12-07T10:00:03.164Z"), promptVersion: "research-v1" },
        data: { status: "FAILED", stage: "failed", errorCode: "RUN_STATE_LOST", completedAt: now },
      },
    ]);
  });

  it("fails completed jobs with no finding as RUN_STATE_LOST", async () => {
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

  it("does not report a failed conditional write after a concurrent run change", async () => {
    const { db, updates } = fakeDb({
      runs: [{ id: "run-raced", status: "RUNNING", createdAt: threeDaysAgo, startedAt: threeDaysAgo }],
      racedRunId: "run-raced",
    });
    const result = await reapStaleResearchRuns(db as never, { now });
    expect(result).toMatchObject({ failed: 0, reconciled: 0 });
    expect(result.details).toEqual([]);
    expect(updates[0]?.where).toEqual({
      id: "run-raced", status: "RUNNING", updatedAt: threeDaysAgo, promptVersion: "research-v1",
    });
  });

  it("excludes nonordinary prompt versions", async () => {
    const { db, updates } = fakeDb({
      runs: [
        { id: "bundle", status: "QUEUED", createdAt: threeDaysAgo, promptVersion: "monthly-bundle-v1" },
        { id: "other", status: "RUNNING", createdAt: threeDaysAgo, startedAt: threeDaysAgo, promptVersion: "other-v1" },
      ],
    });
    const result = await reapStaleResearchRuns(db as never, { now });
    expect(result.examined).toBe(0);
    expect(updates).toEqual([]);
  });

  it("fails a stale scheduled bundle only after its canonical BUNDLE job is terminal", async () => {
    const run = bundleRun();
    const { db, updates } = fakeDb({ runs: [run], jobs: { [run.id]: [scheduledBundleJob("FAILED")] } });
    const result = await reapStaleResearchRuns(db as never, { now });
    expect(result).toMatchObject({ examined: 1, failed: 1 });
    expect(updates).toHaveLength(1);
    expect(updates[0]?.where).toMatchObject({
      id: run.id, siteId: run.siteId, projectId: run.projectId, kind: "SEO", status: "RUNNING",
      promptVersion: "monthly-bundle-v1", idempotencyKey: bundleKey,
      AND: [
        { brief: { path: ["approvalReference"], equals: scheduledApproval } },
        { brief: { path: ["month"], equals: bundleMonth } },
        { brief: { path: ["domain"], equals: bundleDomain } },
        { brief: { path: ["idempotencyKey"], equals: bundleKey } },
        { brief: { path: ["attemptToken"], equals: bundleAttempt } },
      ],
    });
    expect(updates[0]?.where.site).toMatchObject({
      is: {
        id: run.siteId, projectId: run.projectId, domain: bundleDomain, retiredAt: null,
        project: { is: { retiredAt: null } },
        jobs: {
          some: {
            id: cycleJobKey, projectId: run.projectId, status: "FAILED", attempts: 1,
            updatedAt: threeDaysAgo,
            payload: { equals: { month: bundleMonth, domain: bundleDomain, approval: scheduledApproval } },
          },
        },
      },
    });
    expect(updates[0]?.data).toEqual({ status: "FAILED", stage: "failed", errorCode: "JOB_FAILED", completedAt: now });
  });

  it("fails the run as RUN_STATE_LOST when the exact canonical job completed", async () => {
    const run = bundleRun();
    const { db, updates } = fakeDb({ runs: [run], jobs: { [run.id]: [scheduledBundleJob("COMPLETED")] } });
    const result = await reapStaleResearchRuns(db as never, { now });
    expect(result.failed).toBe(1);
    expect(updates[0]?.data).toMatchObject({ status: "FAILED", errorCode: "RUN_STATE_LOST" });
  });

  it.each(["PENDING", "RUNNING", "CANCELLED"] as const)("leaves a scheduled bundle alone when its job is %s", async (status) => {
    const run = bundleRun();
    const { db, updates } = fakeDb({ runs: [run], jobs: { [run.id]: [scheduledBundleJob(status)] } });
    const result = await reapStaleResearchRuns(db as never, { now });
    expect(result.failed).toBe(0);
    expect(updates).toEqual([]);
  });

  it("leaves a scheduled bundle alone inside grace and fails a lost canonical job after grace", async () => {
    const young = bundleRun({ startedAt: oneHourAgo });
    const lost = bundleRun({ id: "lost-bundle", siteId: "site-lost", idempotencyKey: "monthly:site-lost:2026-12:bundle" });
    const lostBrief = { ...(lost.brief as Record<string, unknown>), idempotencyKey: lost.idempotencyKey };
    lost.brief = lostBrief;
    const { db, updates } = fakeDb({ runs: [young, lost] });
    const result = await reapStaleResearchRuns(db as never, { now });
    expect(result.failed).toBe(1);
    expect(updates.map((update) => update.where.id)).toEqual(["lost-bundle"]);
    expect(updates[0]?.data).toMatchObject({ status: "FAILED", errorCode: "WORKER_LOST" });
    expect(updates[0]?.where.site).toMatchObject({
      is: { jobs: { none: { siteId: "site-lost", projectId: "project-bundle", idempotencyKey: cycleJobKey } } },
    });
  });

  it.each([
    ["manual approval", { brief: { month: bundleMonth, domain: bundleDomain, attemptToken: bundleAttempt, approvalReference: "owner-approved", idempotencyKey: bundleKey } }],
    ["wrong month", { brief: { month: "2026-11", domain: bundleDomain, attemptToken: bundleAttempt, approvalReference: scheduledApproval, idempotencyKey: bundleKey } }],
    ["wrong idempotency key", { idempotencyKey: "not-canonical" }],
    ["wrong domain", { brief: { month: bundleMonth, domain: "other.test", attemptToken: bundleAttempt, approvalReference: scheduledApproval, idempotencyKey: bundleKey } }],
    ["malformed attempt", { brief: { month: bundleMonth, domain: bundleDomain, attemptToken: "unknown", approvalReference: scheduledApproval, idempotencyKey: bundleKey } }],
    ["explicit resume", { report: { previousAttempt: null } }],
  ])("does not reap bundle with %s identity", async (_label, overrides) => {
    const run = bundleRun(overrides);
    const { db, updates } = fakeDb({ runs: [run] });
    const result = await reapStaleResearchRuns(db as never, { now });
    expect(result.failed).toBe(0);
    if (_label === "wrong domain") {
      expect(updates[0]?.where.site).toMatchObject({ is: { domain: "other.test", projectId: "project-bundle" } });
    } else {
      expect(updates).toEqual([]);
    }
  });

  it("does not reap a canonical scheduled bundle job with a mismatched payload or changed attempt count", async () => {
    const run = bundleRun();
    const mismatched = scheduledBundleJob("FAILED", { payload: { month: bundleMonth, domain: "other.test", approval: scheduledApproval } });
    const changedAttempt = scheduledBundleJob("FAILED", { attempts: 0 });
    for (const job of [mismatched, changedAttempt]) {
      const { db, updates } = fakeDb({ runs: [run], jobs: { [run.id]: [job] } });
      expect((await reapStaleResearchRuns(db as never, { now })).failed).toBe(0);
      expect(updates).toEqual([]);
    }
  });

  it("does not reap another project's or a reuse-only bundle job", async () => {
    const run = bundleRun();
    const wrongProject = scheduledBundleJob("FAILED", { projectId: "different-project" });
    const reuseOnly = scheduledBundleJob("FAILED", {
      payload: { month: bundleMonth, domain: bundleDomain, approval: scheduledApproval, reuseOnly: true },
    });
    for (const job of [wrongProject, reuseOnly]) {
      const { db, updates } = fakeDb({ runs: [run], jobs: { [run.id]: [job] } });
      expect((await reapStaleResearchRuns(db as never, { now })).failed).toBe(0);
      expect(updates).toEqual([]);
    }
  });

  it.each(["attempts", "approval"] as const)("guards a scheduled bundle write against a job %s race", async (changeJobAfterRead) => {
    const run = bundleRun();
    const job = scheduledBundleJob("FAILED");
    const { db, updates } = fakeDb({
      runs: [run], jobs: { [run.id]: [job] }, changeJobAfterRead,
    });
    const result = await reapStaleResearchRuns(db as never, { now });
    expect(result.failed).toBe(0);
    expect(updates[0]?.where.site).toMatchObject({
      is: { jobs: { some: { attempts: 1, payload: { equals: scheduledBundleJob("FAILED").payload } } } },
    });
  });

  it("leaves a bundle untouched when its site owner no longer matches", async () => {
    const run = bundleRun({ projectId: "old-project", siteProjectId: "current-project" });
    const { db, updates } = fakeDb({ runs: [run] });
    const result = await reapStaleResearchRuns(db as never, { now });
    expect(result.failed).toBe(0);
    expect(updates[0]?.where.site).toMatchObject({
      is: { projectId: "current-project", project: { is: { retiredAt: null } } },
    });
  });

  it("does not reap a bundle whose attempt changed before the guarded write", async () => {
    const run = bundleRun();
    const { db, updates } = fakeDb({ runs: [run], racedRunId: run.id });
    const result = await reapStaleResearchRuns(db as never, { now });
    expect(result.failed).toBe(0);
    expect(updates[0]?.where.AND).toContainEqual({ brief: { path: ["attemptToken"], equals: bundleAttempt } });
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
