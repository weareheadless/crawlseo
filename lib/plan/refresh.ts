import { analyzeHoles, type HoleAnalysis } from "@/lib/plan/holes";
import { loadPlanContext, type PlanContext, type PlanDb, type LoadPlanContextInput } from "@/lib/plan/context";
import { pageIdentity } from "@/lib/opportunities/page-identity";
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

function storedPageUrls(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry === "string" && entry) out.push(entry);
    else if (entry && typeof entry === "object") {
      const url = (entry as { url?: unknown }).url;
      if (typeof url === "string" && url) out.push(url);
    }
  }
  return out;
}

/**
 * An open no_next_step item stays open when evidence about one of its pages is
 * unknown (links not stored, or a target outside the crawl), because unknown is
 * not proof the hole is gone.
 */
function noNextStepStillUnknown(
  ctx: PlanContext,
  analysis: HoleAnalysis,
  item: { key: string; hole: string | null; targetUrl: string | null; pages: unknown }
): boolean {
  if (item.hole !== "no_next_step" && !item.key.startsWith("no_next_step:")) return false;
  for (const url of storedPageUrls(item.pages)) {
    const identity = pageIdentity(url);
    if (identity && analysis.unknownByIdentity.has(identity)) return true;
  }
  const rest = item.key.startsWith("no_next_step:") ? item.key.slice("no_next_step:".length) : "";
  if (rest.startsWith("job:")) {
    const slug = rest.slice("job:".length);
    for (const record of ctx.attribution) {
      if (record.segments.length === 0 || record.role === "action") continue;
      if (record.job !== slug) continue;
      const identity = pageIdentity(record.url || record.path);
      if (identity && analysis.unknownByIdentity.has(identity)) return true;
    }
    return false;
  }
  const target = item.targetUrl ?? rest;
  const identity = target ? pageIdentity(target) : null;
  return Boolean(identity && analysis.unknownByIdentity.has(identity));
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
    if (noNextStepStillUnknown(loaded.context, analysis, item)) continue;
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
