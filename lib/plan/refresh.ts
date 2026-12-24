import { analyzeHoles } from "@/lib/plan/holes";
import { loadPlanContext, type PlanDb, type LoadPlanContextInput } from "@/lib/plan/context";
import type { PlanReasonCode } from "@/lib/plan/types";

/**
 * Keep the hole items current (SPEC §3).
 *
 * One function runs from the CLI and at the end of a crawl job and of the
 * job-map refresh: upsert a proposed item per hole, leave dismissed items
 * dismissed forever, mark an open item done when its hole is gone, and update
 * an open item's current segment, role and pages without touching its baseline.
 */

export type PlanRefreshOptions = {
  now?: Date;
  noSearchConsole?: boolean;
  jobMapOverride?: LoadPlanContextInput["jobMapOverride"];
  hasJobMapOverride?: boolean;
  segmentOrderOverride?: readonly string[] | null;
};

export type RefreshPlanResult = {
  status: "refreshed" | PlanReasonCode;
  reason: string | null;
  holes: number;
  created: number;
  updated: number;
  completed: number;
  skippedDismissed: number;
  skippedDone: number;
};

function blockedResult(
  code: PlanReasonCode,
  reason: string
): RefreshPlanResult {
  return {
    status: code,
    reason,
    holes: 0,
    created: 0,
    updated: 0,
    completed: 0,
    skippedDismissed: 0,
    skippedDone: 0,
  };
}

export async function refreshPlanForSite(
  db: PlanDb,
  siteId: string,
  options: PlanRefreshOptions = {}
): Promise<RefreshPlanResult> {
  const site = await db.site.findUnique({
    where: { id: siteId },
    select: { id: true, projectId: true },
  });
  if (!site) throw new Error(`site ${siteId} not found`);
  if (!site.projectId) {
    return blockedResult(
      "no_trusted_story",
      "Site is not attached to a project, so no trusted story or plan can be read"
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
  if (!loaded.ok) return blockedResult(loaded.code, loaded.reason);

  const analysis = analyzeHoles(loaded.context);
  const existing = await db.planItem.findMany({ where: { siteId } });
  const existingByKey = new Map(existing.map((item) => [item.key, item]));

  let created = 0;
  let updated = 0;
  let completed = 0;
  let skippedDismissed = 0;
  let skippedDone = 0;

  for (const hole of analysis.holes) {
    const current = existingByKey.get(hole.key);
    if (!current) {
      await db.planItem.create({
        data: {
          projectId: site.projectId,
          siteId,
          reviewId: null,
          key: hole.key,
          segment: hole.segment,
          role: hole.role,
          targetUrl: hole.targetUrl,
          newPage: hole.newPage,
          jobSlug: hole.jobSlug,
          pages: hole.pages as never,
          source: "hole",
          hole: hole.hole,
          measure: hole.measure,
          baseline: hole.baseline as never,
          doneWhen: hole.doneWhen,
          status: "proposed",
        },
      });
      created += 1;
      continue;
    }
    if (current.status === "dismissed") {
      skippedDismissed += 1;
      continue;
    }
    if (current.status === "done") {
      skippedDone += 1;
      continue;
    }
    await db.planItem.update({
      where: { id: current.id },
      data: {
        segment: hole.segment,
        role: hole.role,
        pages: hole.pages as never,
      },
    });
    updated += 1;
  }

  for (const item of existing) {
    if (item.source !== "hole") continue;
    if (item.status !== "proposed" && item.status !== "accepted") continue;
    if (analysis.holesByKey.has(item.key)) continue;
    await db.planItem.update({
      where: { id: item.id },
      data: { status: "done" },
    });
    completed += 1;
  }

  return {
    status: "refreshed",
    reason: null,
    holes: analysis.holes.length,
    created,
    updated,
    completed,
    skippedDismissed,
    skippedDone,
  };
}
