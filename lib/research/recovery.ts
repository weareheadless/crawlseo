import { JobKind, type Prisma, type PrismaClient, type ResearchRunStatus } from "@prisma/client";

/**
 * Recover research runs whose worker or dispatch is gone.
 *
 * Nothing writes a run's terminal status when the process holding it disappears
 * (a deploy reload, an OOM kill, a dispatch that never reached a queue), so a
 * lost run stayed RUNNING or QUEUED forever: its schedule key is unique, so that
 * window never ran again, and the cycle kept reporting "already running" for a
 * process that no longer existed. This module is the one place that decides a
 * run is dead, and it decides from the job ledger, not from a timer:
 *
 *   job PENDING / RUNNING   a worker may still finish it        -> untouched
 *   job COMPLETED           the run's terminal research state was lost
 *                                                               -> RUN_STATE_LOST
 *   job FAILED              the last attempt is over             -> JOB_FAILED
 *   no job, RUNNING         nobody will ever pick it up          -> WORKER_LOST
 *   no job, QUEUED          the dispatch never reached a queue   -> DISPATCH_LOST
 *
 * It reads and repairs rows only: it calls no provider, queues no work and never
 * re-runs a research pass. The worker calls it once at startup and periodically
 * afterwards, so the next restart that kills a run in flight heals itself.
 */

export type ResearchRecoveryResult = {
  examined: number;
  reconciled: number;
  failed: number;
  claimsReleased: number;
  details: string[];
};

export type ResearchRecoveryOptions = {
  now?: Date;
  /** How long a RUNNING run may hold no live job before it is lost. */
  runningGraceMs?: number;
  /** How long a QUEUED run may wait before its dispatch counts as lost. */
  queuedGraceMs?: number;
};

type BundleIdentity = {
  month: string;
  domain: string;
  attemptToken: string;
  idempotencyKey: string;
};

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function scheduledBundleIdentity(run: {
  siteId: string | null;
  kind: string;
  idempotencyKey: string | null;
  brief: unknown;
  report: unknown;
}): BundleIdentity | null {
  const brief = record(run.brief);
  if (!run.siteId || run.kind !== "SEO" || !brief) return null;
  const month = brief.month;
  const domain = brief.domain;
  const attemptToken = brief.attemptToken;
  if (typeof month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) ||
      typeof domain !== "string" || !domain.trim() ||
      typeof attemptToken !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(attemptToken) ||
      brief.approvalReference !== `scheduled:site-cycle:${month}`) return null;
  const idempotencyKey = `monthly:${run.siteId}:${month}:bundle`;
  if (run.idempotencyKey !== idempotencyKey || brief.idempotencyKey !== idempotencyKey) return null;
  const report = record(run.report);
  // An explicit resume stores its previous report before taking the new attempt
  // token. Even if its approval text happens to match, it is not a scheduler run.
  if (report) return null;
  return { month, domain, attemptToken, idempotencyKey };
}

async function reapScheduledBundle(
  db: PrismaClient,
  run: {
    id: string; siteId: string | null; projectId: string | null; kind: string;
    status: ResearchRunStatus; updatedAt: Date; promptVersion: string;
    idempotencyKey: string | null; brief: unknown; report: unknown;
    startedAt: Date | null;
  },
  now: Date,
  graceMs: number,
  result: ResearchRecoveryResult,
): Promise<void> {
  const identity = scheduledBundleIdentity(run);
  if (!identity || !run.siteId || !run.projectId || !run.startedAt ||
      now.getTime() - run.startedAt.getTime() <= graceMs) return;

  const job = await db.job.findUnique({
    where: {
      siteId_kind_idempotencyKey: {
        siteId: run.siteId,
        kind: JobKind.BUNDLE,
        idempotencyKey: `cycle:${identity.month}:bundle`,
      },
    },
    select: { id: true, projectId: true, status: true, attempts: true, updatedAt: true, payload: true },
  });
  const canonicalJobWhere = {
    siteId: run.siteId,
    projectId: run.projectId,
    kind: JobKind.BUNDLE,
    idempotencyKey: `cycle:${identity.month}:bundle`,
  };
  if (job) {
    const payload = record(job.payload);
    if (job.projectId !== run.projectId ||
        !payload || payload.month !== identity.month ||
        payload.domain !== identity.domain ||
        payload.approval !== `scheduled:site-cycle:${identity.month}` ||
        payload.reuseOnly === true ||
        !Number.isSafeInteger(job.attempts) || job.attempts < 1) return;
    if (job.status !== "FAILED" && job.status !== "COMPLETED") return;
  }

  const errorCode = !job ? "WORKER_LOST" : job.status === "FAILED" ? "JOB_FAILED" : "RUN_STATE_LOST";
  const siteJobGuard = job
    ? {
        some: {
          ...canonicalJobWhere,
          id: job.id,
          status: job.status,
          attempts: job.attempts,
          updatedAt: job.updatedAt,
          payload: { equals: record(job.payload) as Prisma.InputJsonObject },
        },
      }
    : { none: canonicalJobWhere };
  const updated = await db.researchRun.updateMany({
    where: {
      id: run.id,
      siteId: run.siteId,
      projectId: run.projectId,
      kind: "SEO",
      status: "RUNNING",
      promptVersion: "monthly-bundle-v1",
      idempotencyKey: identity.idempotencyKey,
      updatedAt: run.updatedAt,
      AND: [
        { brief: { path: ["approvalReference"], equals: `scheduled:site-cycle:${identity.month}` } },
        { brief: { path: ["month"], equals: identity.month } },
        { brief: { path: ["domain"], equals: identity.domain } },
        { brief: { path: ["idempotencyKey"], equals: identity.idempotencyKey } },
        { brief: { path: ["attemptToken"], equals: identity.attemptToken } },
      ],
      site: {
        is: {
          id: run.siteId,
          projectId: run.projectId,
          domain: identity.domain,
          retiredAt: null,
          project: { is: { retiredAt: null } },
          jobs: siteJobGuard,
        },
      },
    },
    data: { status: "FAILED", stage: "failed", errorCode, completedAt: now },
  });
  if (updated.count !== 1) return;
  result.failed += 1;
  result.details.push(`${run.id} ${errorCode} (running ${ageLabel(run.startedAt, now)})`);
}

const DEFAULT_RUNNING_GRACE_MS = 2 * 60 * 60 * 1000;
const DEFAULT_QUEUED_GRACE_MS = 30 * 60 * 1000;
/**
 * One pass is a repair, not a backfill. The list is ordered oldest first, so a
 * long backlog heals from the far end on the next pass; the cap is named here so
 * it is visible rather than implied.
 */
const MAX_RUNS_PER_PASS = 500;

/** Coarse age for the detail line: "running 3d" is what an operator needs. */
function ageLabel(anchor: Date, now: Date): string {
  const minutes = Math.max(0, Math.floor((now.getTime() - anchor.getTime()) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

async function failRun(
  db: PrismaClient,
  run: { id: string; status: ResearchRunStatus; updatedAt: Date; promptVersion: string },
  errorCode: string,
  now: Date,
  label: string,
  result: ResearchRecoveryResult
): Promise<void> {
  const updated = await db.researchRun.updateMany({
    where: { id: run.id, status: run.status, updatedAt: run.updatedAt, promptVersion: run.promptVersion },
    data: { status: "FAILED", stage: "failed", errorCode, completedAt: now },
  });
  if (updated.count !== 1) return;
  result.failed += 1;
  result.details.push(`${run.id} ${errorCode} (${label})`);
}

export async function reapStaleResearchRuns(
  db: PrismaClient,
  options: ResearchRecoveryOptions = {}
): Promise<ResearchRecoveryResult> {
  const now = options.now ?? new Date();
  const runningGraceMs = options.runningGraceMs ?? DEFAULT_RUNNING_GRACE_MS;
  const queuedGraceMs = options.queuedGraceMs ?? DEFAULT_QUEUED_GRACE_MS;

  const runs = await db.researchRun.findMany({
    where: {
      status: { in: ["RUNNING", "QUEUED"] },
      OR: [
        { promptVersion: "research-v1" },
        { status: "RUNNING", promptVersion: "monthly-bundle-v1", kind: "SEO" },
      ],
    },
    orderBy: { createdAt: "asc" },
    take: MAX_RUNS_PER_PASS,
    select: {
      id: true, siteId: true, projectId: true, kind: true, status: true, createdAt: true,
      startedAt: true, updatedAt: true, promptVersion: true, idempotencyKey: true, brief: true, report: true,
    },
  });

  const result: ResearchRecoveryResult = {
    examined: runs.length,
    reconciled: 0,
    failed: 0,
    claimsReleased: 0,
    details: [],
  };
  if (runs.length === MAX_RUNS_PER_PASS) {
    result.details.push(`recovery backlog capped at ${MAX_RUNS_PER_PASS}; additional eligible runs may remain`);
  }

  for (const run of runs) {
    try {
      if (run.promptVersion === "monthly-bundle-v1") {
        await reapScheduledBundle(db, run, now, runningGraceMs, result);
        continue;
      }
      const running = run.status === "RUNNING";
      // RUNNING is measured from when work began, QUEUED from when it was
      // created: a run that never started has no other clock.
      const anchor = running ? run.startedAt : run.createdAt;
      const graceMs = running ? runningGraceMs : queuedGraceMs;
      if (!anchor) {
        result.details.push(`${run.id} skipped: no ${running ? "startedAt" : "createdAt"}`);
        continue;
      }
      if (now.getTime() - anchor.getTime() <= graceMs) continue;

      const jobWhere = {
        kind: JobKind.RESEARCH_RUN,
        payload: { path: ["researchRunId"], equals: run.id },
      };
      const jobSelect = { id: true, status: true, updatedAt: true } as const;
      const label = `${running ? "running" : "queued"} ${ageLabel(anchor, now)}`;

      // A live job owns the run: PENDING and RUNNING both mean a worker may
      // still finish it, whatever an older job of the same run did.
      const liveJob = await db.job.findFirst({
        where: { ...jobWhere, status: { in: ["PENDING", "RUNNING"] } },
        orderBy: { createdAt: "desc" },
        select: jobSelect,
      });
      if (liveJob) continue;

      // A completed job before the newest job of any status: a retry queued
      // after the run already finished, and then lost, does not undo the
      // sources and findings the completed attempt wrote. The completed job is
      // the one that owns the run's outcome.
      const completedJob = await db.job.findFirst({
        where: { ...jobWhere, status: "COMPLETED" },
        orderBy: { createdAt: "desc" },
        select: jobSelect,
      });
      const job = completedJob ?? await db.job.findFirst({
        where: jobWhere,
        orderBy: { createdAt: "desc" },
        select: jobSelect,
      });

      if (job?.status === "COMPLETED") {
        // Findings are evidence, not proof that the research run reached its
        // terminal state. In particular, COMPLETED can authorize downstream work.
        await failRun(db, run, "RUN_STATE_LOST", now, label, result);
        continue;
      }

      // CANCELLED (or any status this module does not decide) leaves the run
      // alone: a human ended that job, and a guess here would overwrite a
      // decision.
      if (job && job.status !== "FAILED") continue;

      await failRun(
        db,
        run,
        job ? "JOB_FAILED" : running ? "WORKER_LOST" : "DISPATCH_LOST",
        now,
        label,
        result
      );
    } catch (error) {
      // One malformed row must not stop the pass: the rest of the backlog is
      // still recoverable, and the failure is named rather than swallowed.
      result.details.push(
        `${run.id} skipped: ${error instanceof Error ? error.message.slice(0, 120) : "unknown error"}`
      );
    }
  }

  // Expired dispatch leases are rows no worker will ever release; deleting them
  // frees the next run's claim instead of waiting for it to reclaim each one.
  try {
    const released = await db.researchDispatchClaim.deleteMany({
      where: { leaseExpiresAt: { lt: now } },
    });
    result.claimsReleased = released.count;
  } catch (error) {
    result.details.push(
      `dispatch claims skipped: ${error instanceof Error ? error.message.slice(0, 120) : "unknown error"}`
    );
  }

  return result;
}
