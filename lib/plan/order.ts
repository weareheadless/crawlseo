import type { StoryMapRole } from "@/lib/research/job-map";
import type { PlanItemView } from "@/lib/plan/types";

/**
 * Slot order (SPEC §3), computed when the plan is read and never stored:
 * segment priority in the current story order (null last, "Outside the plan"),
 * then role (action, offer, guide, entry), then demand desc (a missing number
 * last), then urgency desc, then key.
 */

export const PLAN_ROLE_ORDER: readonly StoryMapRole[] = ["action", "offer", "guide", "entry"];

export function planRoleRank(role: string): number {
  const index = PLAN_ROLE_ORDER.indexOf(role as StoryMapRole);
  return index === -1 ? PLAN_ROLE_ORDER.length : index;
}

function segmentRank(item: Pick<PlanOrderable, "segment">, segmentOrder: ReadonlyMap<string, number>): number {
  if (item.segment === null) return Number.MAX_SAFE_INTEGER;
  const index = segmentOrder.get(item.segment);
  return index === undefined ? Number.MAX_SAFE_INTEGER : index;
}

function finiteNumber(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export type PlanOrderable = {
  segment: string | null;
  role: string;
  demand: { value: number | null };
  urgency: number;
  key: string;
};

export function comparePlanEntries(
  a: PlanOrderable,
  b: PlanOrderable,
  segmentOrder: ReadonlyMap<string, number>
): number {
  const segmentDelta = segmentRank(a, segmentOrder) - segmentRank(b, segmentOrder);
  if (segmentDelta !== 0) return segmentDelta;

  const roleDelta = planRoleRank(a.role) - planRoleRank(b.role);
  if (roleDelta !== 0) return roleDelta;

  const aDemand = a.demand.value;
  const bDemand = b.demand.value;
  const aHasDemand = finiteNumber(aDemand);
  const bHasDemand = finiteNumber(bDemand);
  if (aHasDemand && !bHasDemand) return -1;
  if (!aHasDemand && bHasDemand) return 1;
  if (aHasDemand && bHasDemand && aDemand !== bDemand) return bDemand - aDemand;

  const aUrgency = finiteNumber(a.urgency) ? a.urgency : 0;
  const bUrgency = finiteNumber(b.urgency) ? b.urgency : 0;
  if (aUrgency !== bUrgency) return bUrgency - aUrgency;

  if (a.key === b.key) return 0;
  return a.key < b.key ? -1 : 1;
}

export function comparePlanItems(
  a: PlanItemView,
  b: PlanItemView,
  segmentOrder: ReadonlyMap<string, number>
): number {
  return comparePlanEntries(a, b, segmentOrder);
}

export function sortPlanItems<T extends PlanItemView>(
  items: readonly T[],
  segmentOrder: ReadonlyMap<string, number>
): T[] {
  return [...items].sort((left, right) => comparePlanEntries(left, right, segmentOrder));
}
