import { Prisma, type ResearchAction } from "@prisma/client";
import { db } from "@/lib/db";
import { EXTERNAL_EXECUTION_MESSAGE, resolveSiteAuthority } from "@/lib/research/execution-authority";
import { ResearchServiceError } from "@/lib/research/service";
import { lockResearchDispatch, requireResearchDispatch, type ResearchDispatch } from "@/lib/research/dispatch-authority";

type Snapshot = Pick<ResearchAction, "id" | "revision" | "siteId" | "projectId" | "runId" | "status" |
  "preparationStatus" | "preparationRequestId" | "localPreparationUntil">;

export type PreparationGuard = {
  expectedRevision?: number;
  expectedLease?: Date | null;
  expectedStatus?: ResearchAction["status"];
  expectedPreparation?: ResearchAction["preparationStatus"];
  dispatch?: ResearchDispatch;
};

/** Never adopt another dispatch's claim when reloading an action after I/O. */
export function assertPreparation(action: Snapshot, guard: PreparationGuard, { reclaimExpired = false } = {}) {
  const expired = action.localPreparationUntil != null && action.localPreparationUntil.getTime() <= Date.now();
  if ((guard.expectedRevision !== undefined && action.revision !== guard.expectedRevision) ||
      (guard.expectedStatus !== undefined && action.status !== guard.expectedStatus) ||
      (guard.expectedPreparation !== undefined && action.preparationStatus !== guard.expectedPreparation) ||
      action.preparationRequestId != null || action.preparationStatus === "CANCELLED" ||
      (expired ? !reclaimExpired : action.localPreparationUntil?.getTime() !== guard.expectedLease?.getTime())) {
    throw new ResearchServiceError("The action or its preparation claim has changed", 409);
  }
}

export function preparationGuard(action: Snapshot): PreparationGuard {
  return {
    expectedRevision: action.revision, expectedLease: action.localPreparationUntil,
    expectedStatus: action.status, expectedPreparation: action.preparationStatus,
  };
}

export function assertDispatchMatches(action: Snapshot, dispatch?: ResearchDispatch) {
  if (!dispatch) return;
  if (action.runId !== dispatch.runId || action.siteId !== dispatch.siteId || action.projectId !== dispatch.projectId) {
    throw new ResearchServiceError("Research dispatch does not match the action run, site, and project", 409);
  }
}

/** Check authority before external preparation; completion takes the row lock in its write transaction. */
export async function checkPreparationDispatch(action: Snapshot, guard: PreparationGuard) {
  if (!guard.dispatch) return;
  assertDispatchMatches(action, guard.dispatch);
  try {
    await requireResearchDispatch(db, guard.dispatch);
  } catch (error) {
    throw new ResearchServiceError(error instanceof Error ? error.message : "Research dispatch is no longer active", 409, { cause: error });
  }
}

/** Recheck the original action and executor in the transaction that writes the result. */
export async function verifyPreparation(
  client: Pick<Prisma.TransactionClient, "site" | "researchAction" | "$queryRaw">,
  action: Snapshot,
  guard: PreparationGuard = {},
) {
  assertPreparation(action, { expectedLease: action.localPreparationUntil });
  assertDispatchMatches(action, guard.dispatch);
  const where = {
    id: action.id, revision: action.revision, siteId: action.siteId, projectId: action.projectId, runId: action.runId,
    status: action.status, preparationStatus: action.preparationStatus,
    localPreparationUntil: action.localPreparationUntil, preparationRequestId: null,
    site: { retiredAt: null, ...(action.projectId ? { projectId: action.projectId } : {}) },
  } satisfies Prisma.ResearchActionWhereUniqueInput;
  const current = await client.researchAction.findUnique({
    where,
    select: {
      site: { select: { id: true, domain: true, projectId: true, connectorBinding: { select: { executor: true, status: true } } } },
    },
  });
  if (!current) throw new ResearchServiceError("Action changed during preparation", 409);
  if (guard.dispatch) {
    try {
      await lockResearchDispatch(client as Prisma.TransactionClient, guard.dispatch.runId, guard.dispatch);
    } catch (error) {
      throw new ResearchServiceError(error instanceof Error ? error.message : "Research dispatch is no longer active", 409, { cause: error });
    }
  }
  if ((await resolveSiteAuthority(current.site, client)).managed) {
    throw new ResearchServiceError(EXTERNAL_EXECUTION_MESSAGE, 409);
  }
  return where;
}

/** Keep external work outside the transaction, then revalidate before creating a task. */
export function savePreparedTask(action: Snapshot, data: Prisma.AgentTaskUncheckedCreateInput, guard: PreparationGuard = {}) {
  return db.$transaction(async (tx) => {
    await verifyPreparation(tx, action, guard);
    return tx.agentTask.create({ data });
  }, { isolationLevel: "Serializable" });
}

// Before briefs recorded revisions, a draft can be attributed only to a still-unrevised action.
export function draftMatchesAction(
  draft: { siteId: string; actionId: string | null; brief: unknown },
  action: Pick<Snapshot, "id" | "siteId" | "revision">,
) {
  if (draft.siteId !== action.siteId || draft.actionId !== action.id) return false;
  const brief = draft.brief as { action?: { id?: string; revision?: number } } | null;
  if (brief?.action === undefined) return action.revision === 1;
  return brief.action?.id === action.id && brief.action.revision === action.revision;
}

/** Match the revision before ordering: later imports can belong to older work. */
export function latestReadyDraft(action: Pick<Snapshot, "id" | "siteId" | "revision">, format?: string) {
  return db.contentDraft.findFirst({
    where: {
      siteId: action.siteId, actionId: action.id, status: "READY", format,
      OR: [
        { AND: [
          { brief: { path: ["action", "id"], equals: action.id } },
          { brief: { path: ["action", "revision"], equals: action.revision } },
        ] },
        ...(action.revision === 1 ? [{ brief: { path: ["action"], equals: Prisma.DbNull } }] : []),
      ],
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
}
