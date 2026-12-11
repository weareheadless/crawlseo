import { JobKind, type PrismaClient } from "@prisma/client";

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
 *   job COMPLETED + rows    the work finished, the status write was lost
 *                                                               -> COMPLETED
 *   job COMPLETED, no rows  the run produced no result at all    -> RUN_STATE_LOST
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
  runId: string,
  errorCode: string,
  now: Date,
  label: string,
  result: ResearchRecoveryResult
): Promise<void> {
  await db.researchRun.update({
    where: { id: runId },
    data: { status: "FAILED", stage: "failed", errorCode, completedAt: now },
  });
  result.failed += 1;
  result.details.push(`${runId} ${errorCode} (${label})`);
}

export async function reapStaleResearchRuns(
  db: PrismaClient,
  options: ResearchRecoveryOptions = {}
): Promise<ResearchRecoveryResult> {
  const now = options.now ?? new Date();
  const runningGraceMs = options.runningGraceMs ?? DEFAULT_RUNNING_GRACE_MS;
  const queuedGraceMs = options.queuedGraceMs ?? DEFAULT_QUEUED_GRACE_MS;

  const runs = await db.researchRun.findMany({
    where: { status: { in: ["RUNNING", "QUEUED"] } },
    orderBy: { createdAt: "asc" },
    take: MAX_RUNS_PER_PASS,
    select: { id: true, status: true, createdAt: true, startedAt: true },
  });

  const result: ResearchRecoveryResult = {
    examined: runs.length,
    reconciled: 0,
    failed: 0,
    claimsReleased: 0,
    details: [],
  };

  for (const run of runs) {
    try {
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
        const findings = await db.researchFinding.count({ where: { runId: run.id } });
        if (findings > 0) {
          // The work is on disk: report it as what it is. Recomputing the counts
          // from the rows is what makes the repaired run honest; the run row's
          // own counters never got their final write.
          const sources = await db.researchSource.count({ where: { runId: run.id } });
          await db.researchRun.update({
            where: { id: run.id },
            data: {
              status: "COMPLETED",
              stage: "completed",
              errorCode: null,
              completedAt: job.updatedAt,
              findingCount: findings,
              sourceCount: sources,
            },
          });
          result.reconciled += 1;
          result.details.push(`${run.id} COMPLETED (${findings} finding(s), ${sources} source(s), ${label})`);
          continue;
        }
        // Completed with nothing to show: the run never produced a result, and
        // presenting it as success would claim research that does not exist.
        await failRun(db, run.id, "RUN_STATE_LOST", now, label, result);
        continue;
      }

      // CANCELLED (or any status this module does not decide) leaves the run
      // alone: a human ended that job, and a guess here would overwrite a
      // decision.
      if (job && job.status !== "FAILED") continue;

      await failRun(
        db,
        run.id,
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
