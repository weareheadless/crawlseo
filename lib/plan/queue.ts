import { buildAcceptedPlanQueue, buildPlanBoard, type AcceptedPlanQueue } from "@/lib/plan/board";
import { readPlanForSite } from "@/lib/plan/read";
import type { PlanDb } from "@/lib/plan/context";
import type { PlanRefreshOptions } from "@/lib/plan/refresh";

/**
 * The accepted-card queue for an agent (SPEC §5, phase 4).
 *
 * Returns only accepted plan items, in board order, with the fixed action
 * type, target and done check. Proposed items are never actionable: a person
 * accepts them on the board first.
 */
export async function readAcceptedPlanQueue(
  db: PlanDb,
  siteId: string,
  options: PlanRefreshOptions = {}
): Promise<AcceptedPlanQueue> {
  const plan = await readPlanForSite(db, siteId, options);
  return buildAcceptedPlanQueue(buildPlanBoard(plan));
}
