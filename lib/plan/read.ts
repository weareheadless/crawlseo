import { loadPlanCards } from "@/lib/plan/cards";
import { loadPlanContext, type PlanDb } from "@/lib/plan/context";
import { buildPlanReadFromContext, emptyPlanRead } from "@/lib/plan/view";
import type { PlanRefreshOptions } from "@/lib/plan/refresh";
import type { PlanReadResult, PlanReviewPick, PlanWorkLane, PlanWorkView } from "@/lib/plan/types";

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Work already dispatched for plan items, read from the existing action/task tables. */
async function loadPlanWork(db: PlanDb, siteId: string): Promise<Record<string, PlanWorkView>> {
  const reader = (db as { researchAction?: { findMany?: (args: unknown) => Promise<unknown[]> } }).researchAction;
  if (!reader?.findMany) return {};
  const actions = (await reader.findMany({
    where: {
      siteId,
      OR: [{ dedupeKey: { startsWith: "plan-item:" } }, { dedupeKey: { startsWith: "plan-item-question:" } }],
    },
    select: {
      id: true,
      source: true,
      kind: true,
      status: true,
      dedupeKey: true,
      evidence: true,
      agentTasks: {
        orderBy: { createdAt: "desc" },
        take: 1,
        select: { id: true, kind: true, status: true, result: true },
      },
    },
  })) as Array<Record<string, unknown>>;
  const out: Record<string, PlanWorkView> = {};
  for (const action of actions) {
    const evidence = asRecord(action.evidence);
    const planItemId = text(evidence.planItemId);
    const planItemKey = text(evidence.planItemKey);
    if (!planItemId && !planItemKey) continue;
    const tasks = Array.isArray(action.agentTasks) ? (action.agentTasks as Array<Record<string, unknown>>) : [];
    const task = tasks[0];
    const result = asRecord(task?.result);
    const editorial = asRecord(result.editorial);
    const question = text(evidence.question);
    const declaredLane = text(evidence.lane);
    const lane: PlanWorkLane = question || action.kind === "owner_question"
      ? "owner_question"
      : declaredLane === "site_agent" || declaredLane === "editorial"
        ? declaredLane
        : action.kind === "improve_page" || action.kind === "fix_technical_issue"
          ? "site_agent"
          : "editorial";
    const view: PlanWorkView = {
      lane,
      kind: text(action.kind) ?? (lane === "owner_question" ? "owner_question" : "plan_item"),
      question,
      status: lane === "owner_question" ? "waiting_for_owner" : String(action.status ?? "").toLowerCase(),
      taskId: text(task?.id),
      taskKind: text(task?.kind),
      taskStatus: text(task?.status),
      editorialState: text(editorial.state),
      briefId: lane === "editorial" || lane === "owner_question" ? text(action.id) : null,
    };
    if (planItemId) out[planItemId] = view;
    if (planItemKey) out[planItemKey] = view;
  }
  return out;
}

/** Latest valid review's plan-item picks for This month, when it named any. */
async function loadThisMonthPicks(
  db: PlanDb,
  siteId: string
): Promise<{ picks: PlanReviewPick[]; source: "review" | "plan_order" }> {
  const reader = (db as { monthlySiteReview?: { findFirst?: (args: unknown) => Promise<unknown> } }).monthlySiteReview;
  if (!reader?.findFirst) return { picks: [], source: "plan_order" };
  const review = (await reader.findFirst({
    where: { siteId, status: "valid" },
    orderBy: { cutoff: "desc" },
    select: { review: true, initiatives: { select: { key: true, title: true, outcome: true, priority: true } } },
  })) as Record<string, unknown> | null;
  if (!review) return { picks: [], source: "plan_order" };
  const raw = asRecord(review.review);
  const entries = Array.isArray(raw.initiatives) ? raw.initiatives : [];
  const dbInitiatives = Array.isArray(review.initiatives) ? review.initiatives : [];
  const byKey = new Map<string, Record<string, unknown>>();
  for (const row of dbInitiatives) {
    if (row && typeof row === "object") {
      const record = row as Record<string, unknown>;
      if (text(record.key)) byKey.set(text(record.key)!, record);
    }
  }
  const picks: PlanReviewPick[] = [];
  for (const entry of entries) {
    const row = asRecord(entry);
    const key = text(row.key);
    if (!key) continue;
    const planItemKey = text(row.plan_item_key) ?? text(row.planItemKey);
    const planItemId = text(row.plan_item_id) ?? text(row.planItemId);
    if (!planItemKey && !planItemId) continue;
    const stored = byKey.get(key);
    const why = text(stored?.priority) ?? text(row.priority) ?? text(stored?.outcome) ?? text(row.outcome) ?? "";
    picks.push({ planItemId: planItemId ?? null, planItemKey: planItemKey ?? null, why });
  }
  return { picks, source: picks.length > 0 ? "review" : "plan_order" };
}

/**
 * Read the plan for one site.
 *
 * Slot order is computed here from the current story order, current demand and
 * current click loss, never stored. Without a trusted story, a stored story map
 * or a completed crawl the plan is empty with the reason; existing items are
 * left alone by the refresh and are not shown as a plan.
 */
export async function readPlanForSite(
  db: PlanDb,
  siteId: string,
  options: PlanRefreshOptions = {}
): Promise<PlanReadResult> {
  const generatedAt = (options.now ?? new Date()).toISOString();
  const site = await db.site.findUnique({
    where: { id: siteId },
    select: { id: true, projectId: true },
  });
  if (!site) throw new Error(`site ${siteId} not found`);
  if (!site.projectId) {
    return emptyPlanRead(
      "no_trusted_story",
      "Site is not attached to a project, so no trusted story or plan can be read",
      generatedAt
    );
  }
  const loaded = await loadPlanContext(db, {
    siteId,
    projectId: site.projectId,
    now: options.now,
    noSearchConsole: options.noSearchConsole,
    jobMapOverride: options.jobMapOverride,
    hasJobMapOverride: options.hasJobMapOverride,
    segmentOrderOverride: options.segmentOrderOverride,
  });
  if (!loaded.ok) return emptyPlanRead(loaded.code, loaded.reason, generatedAt);
  const records = await db.planItem.findMany({
    where: { siteId },
    orderBy: { createdAt: "asc" },
  });
  const [cards, work, month] = await Promise.all([
    loadPlanCards(db, loaded.context, site.projectId, options.now ?? new Date()),
    loadPlanWork(db, site.id),
    loadThisMonthPicks(db, site.id),
  ]);
  return {
    ...buildPlanReadFromContext(loaded.context, records, generatedAt, cards),
    work,
    thisMonthPicks: month.picks,
    thisMonthSource: month.source,
  };
}
