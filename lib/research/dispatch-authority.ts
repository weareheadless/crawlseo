import type { Prisma } from "@prisma/client";

export type ResearchLease = { jobId: string; workerId: string; attempt: number };
export class ResearchDispatchError extends Error {
  constructor(cause?: unknown) {
    super("RESEARCH_RUN_DISPATCH_LOST", { cause });
    this.name = "ResearchDispatchError";
  }
}

// A provider may wrap a failed check in a transport error. Never downgrade
// that failure to incomplete coverage, even if a subsequent DB read succeeds.
export function rethrowDispatchLoss(error: unknown) {
  const seen = new Set<Error>();
  while (error instanceof Error && !seen.has(error)) {
    if (error instanceof ResearchDispatchError) throw error;
    seen.add(error);
    error = error.cause;
  }
}
export type ResearchDispatch = {
  runId: string;
  siteId: string;
  projectId: string | null;
  lease?: ResearchLease;
  scheduledRetry?: boolean;
};

export function researchJobWhere(
  { runId, siteId, projectId, scheduledRetry }: ResearchDispatch,
  lease: ResearchLease,
): Prisma.JobWhereUniqueInput {
  return {
    id: lease.jobId, siteId, projectId, kind: "RESEARCH_RUN",
    idempotencyKey: `research-run:${runId}${scheduledRetry ? ":retry" : ""}`,
    ...(scheduledRetry && { maxAttempts: 1 }),
    payload: { equals: { researchRunId: runId } },
    status: "RUNNING", attempts: lease.attempt, leaseOwner: lease.workerId,
    leaseExpiresAt: { gt: new Date() },
  };
}

// Source and finding writes change updatedAt. The attempt, in contrast, stays
// fixed until a later lease takes over. Recompute the expiry check on each use.
export function activeResearchWhere(dispatch: ResearchDispatch): Prisma.ResearchRunWhereUniqueInput {
  const { runId, siteId, projectId, lease } = dispatch;
  return {
    id: runId, siteId, projectId, status: "RUNNING", dispatchAttempt: lease?.attempt ?? 0,
    dispatchJobKey: lease ? `research-run:${runId}${dispatch.scheduledRetry ? ":retry" : ""}` : null,
    site: {
      projectId, retiredAt: null,
      ...(projectId && { project: { retiredAt: null } }),
      ...(lease && { jobs: { some: researchJobWhere(dispatch, lease) } }),
    },
  };
}

export async function requireResearchDispatch(
  db: Pick<Prisma.TransactionClient, "researchRun">,
  dispatch: ResearchDispatch,
) {
  let active;
  try {
    active = await db.researchRun.findUnique({ where: activeResearchWhere(dispatch), select: { id: true } });
  } catch (cause) {
    throw new ResearchDispatchError(cause);
  }
  if (!active) throw new ResearchDispatchError();
}

export async function lockResearchDispatch(
  tx: Prisma.TransactionClient,
  runId: string,
  dispatch: ResearchDispatch,
) {
  if (dispatch.runId !== runId) throw new Error("RESEARCH_RUN_DISPATCH_MISMATCH");
  try {
    if (dispatch.lease) {
      await tx.$queryRaw`SELECT id FROM "Job" WHERE id = ${dispatch.lease.jobId} FOR UPDATE`;
    }
    await tx.$queryRaw`SELECT id FROM "ResearchRun" WHERE id = ${runId} FOR UPDATE`;
  } catch (cause) {
    throw new ResearchDispatchError(cause);
  }
  await requireResearchDispatch(tx, dispatch);
}
