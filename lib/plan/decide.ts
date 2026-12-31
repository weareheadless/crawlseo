import type { PrismaClient } from "@prisma/client";

/**
 * Owner decision on a plan item (SPEC §3).
 *
 * Accepting records the decision only: it creates no task. Work reaches the
 * site through the monthly review's initiatives and their cards (phase 3).
 * Transitions: proposed -> accepted or dismissed; accepted -> dismissed. Done
 * is set by code only.
 */

export type PlanDecision = "accepted" | "dismissed";

export type DecidePlanItemInput = {
  siteId: string;
  projectId?: string;
  itemId: string;
  decision: PlanDecision;
  /** The signed-in person making the decision. */
  decidedBy: string;
  now?: Date;
};

export type PlanItemDecisionDb = Pick<PrismaClient, "planItem">;

const ALLOWED: Record<string, readonly PlanDecision[]> = {
  proposed: ["accepted", "dismissed"],
  accepted: ["dismissed"],
};

export async function decidePlanItem(
  db: PlanItemDecisionDb,
  input: DecidePlanItemInput
): Promise<{ id: string; key: string; status: string; decidedBy: string; decidedAt: Date }> {
  const decidedBy = input.decidedBy?.trim();
  if (!decidedBy) throw new Error("decidedBy is required for a plan item decision");
  const item = await db.planItem.findFirst({
    where: { id: input.itemId, siteId: input.siteId, projectId: input.projectId },
    select: { id: true, key: true, status: true, projectId: true, updatedAt: true },
  });
  if (!item) throw new Error("Plan item not found");
  const allowed = ALLOWED[item.status] ?? [];
  if (!allowed.includes(input.decision)) {
    throw new Error(`cannot ${input.decision} a plan item that is ${item.status}`);
  }
  const now = input.now ?? new Date();
  const updated = await db.planItem.update({
    where: {
      id: item.id, siteId: input.siteId, projectId: item.projectId,
      status: item.status, updatedAt: item.updatedAt,
      site: { projectId: item.projectId, retiredAt: null }, project: { retiredAt: null },
    },
    data: { status: input.decision, decidedBy, decidedAt: now },
    select: { id: true, key: true, status: true, decidedBy: true, decidedAt: true },
  }).catch(error => {
    if (error?.code === "P2025") throw new Error("cannot save a changed or inactive plan item");
    throw error;
  });
  return {
    id: updated.id,
    key: updated.key,
    status: updated.status,
    decidedBy: updated.decidedBy ?? decidedBy,
    decidedAt: updated.decidedAt ?? now,
  };
}
