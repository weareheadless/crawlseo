import { loadPlanCards } from "@/lib/plan/cards";
import { loadPlanContext, type PlanDb } from "@/lib/plan/context";
import { buildPlanReadFromContext, emptyPlanRead } from "@/lib/plan/view";
import type { PlanRefreshOptions } from "@/lib/plan/refresh";
import type { PlanReadResult } from "@/lib/plan/types";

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
  const cards = await loadPlanCards(db, loaded.context, site.projectId, options.now ?? new Date());
  return buildPlanReadFromContext(loaded.context, records, generatedAt, cards);
}
