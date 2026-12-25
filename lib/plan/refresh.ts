import { analyzeHoles, type HoleAnalysis } from "@/lib/plan/holes";
import { loadPlanContext, type PlanContext, type PlanDb, type LoadPlanContextInput } from "@/lib/plan/context";
import { planKeyForUrl } from "@/lib/plan/identity";
import { resolveCurrentJobSlug } from "@/lib/research/job-map";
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

export type PlanCollisionDiscardedRow = {
  id: string;
  oldKey: string;
  status: string;
  decidedBy: string | null;
  decidedAt: string | null;
};

export type PlanCollisionReport = {
  successorKey: string;
  kept: { id: string; status: string };
  discarded: PlanCollisionDiscardedRow[];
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
  collisions: PlanCollisionReport[];
};

/** One-line collision report shared by the CLI and worker logs. */
export function formatPlanCollision(collision: PlanCollisionReport): string {
  const discarded = collision.discarded
    .map((row) =>
      `${row.id} (old key ${row.oldKey}, status ${row.status}, ` +
      `decidedBy ${row.decidedBy ?? "—"}, decidedAt ${row.decidedAt ?? "—"})`
    )
    .join("; ");
  return `successor key ${collision.successorKey}; kept ${collision.kept.id} (${collision.kept.status}); discarded ${discarded}`;
}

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
    collisions: [],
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

type ExistingPlanRow = {
  id: string;
  key: string;
  jobSlug: string | null;
  status: string;
  source: string;
  hole: string | null;
  targetUrl: string | null;
  pages: unknown;
  decidedBy: string | null;
  decidedAt: Date | string | null;
  createdAt: Date | string;
  [key: string]: unknown;
};

function isoDecisionTime(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === "string" && value) return value;
  return null;
}

function rowTime(row: ExistingPlanRow): number {
  const value = row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt);
  const time = value.getTime();
  return Number.isFinite(time) ? time : 0;
}

/** Existing target rows and open retired rows compete for one successor key. */
function planRowPriority(row: ExistingPlanRow): number {
  if (row.source !== "hole") return 6;
  if (row.status === "dismissed" || row.status === "done") return 4;
  if (row.status === "accepted") return 3;
  if (row.status === "proposed") return 2;
  return 1;
}

function compareCollisionRows(a: ExistingPlanRow, b: ExistingPlanRow, targetKey: string): number {
  const priority = planRowPriority(b) - planRowPriority(a);
  if (priority !== 0) return priority;
  const created = rowTime(a) - rowTime(b);
  if (created !== 0) return created;
  const atTarget = (a.key === targetKey ? 0 : 1) - (b.key === targetKey ? 0 : 1);
  if (atTarget !== 0) return atTarget;
  return a.id.localeCompare(b.id);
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
    const identity = planKeyForUrl(ctx, url);
    if (identity && analysis.unknownByIdentity.has(identity)) return true;
  }
  const rest = item.key.startsWith("no_next_step:") ? item.key.slice("no_next_step:".length) : "";
  if (rest.startsWith("job:")) {
    const slug = rest.slice("job:".length);
    for (const record of ctx.attribution) {
      if (record.segments.length === 0 || record.role === "action") continue;
      if (record.job !== slug) continue;
      const identity = record.path || planKeyForUrl(ctx, record.url || record.path);
      if (identity && analysis.unknownByIdentity.has(identity)) return true;
    }
    return false;
  }
  const target = item.targetUrl ?? rest;
  const identity = target ? planKeyForUrl(ctx, target) : null;
  return Boolean(identity && analysis.unknownByIdentity.has(identity));
}

function itemPageUrls(item: {
  key: string;
  hole: string | null;
  targetUrl: string | null;
  pages: unknown;
}): string[] {
  const urls = storedPageUrls(item.pages);
  if (item.targetUrl) urls.push(item.targetUrl);
  const hole = item.hole ?? item.key.split(":")[0] ?? "";
  const rest = item.key.startsWith(`${hole}:`) ? item.key.slice(hole.length + 1) : "";
  if (rest && !rest.startsWith("job:") && !rest.startsWith("segment:")) urls.push(rest);
  return urls;
}

/**
 * An unjudged page has no job, no page-job verdict and no evidence segment yet.
 * The plan proposes no item for it and never closes an item because its page is
 * unjudged; the next cycle's page-job tranche judges it.
 */
function itemTouchesUnjudgedPage(
  ctx: PlanContext,
  item: { key: string; hole: string | null; targetUrl: string | null; pages: unknown }
): boolean {
  for (const url of itemPageUrls(item)) {
    const identity = planKeyForUrl(ctx, url);
    if (!identity) continue;
    if (ctx.attributionByPageIdentity.get(identity)?.status === "unjudged") return true;
  }
  return false;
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

  // Job retirements are read from the saved job map, so every refresh path
  // (job-map end, CLI, and the end of a CRAWL job) moves open items the same way.
  const rowsById = new Map((existing as ExistingPlanRow[]).map((row) => [row.id, row]));
  const candidateTarget = new Map<string, { key: string; slug: string }>();
  for (const row of existing as ExistingPlanRow[]) {
    if (row.status !== "proposed" && row.status !== "accepted") continue;
    const match = /^([^:]+):job:(.+)$/.exec(row.key);
    if (!match) continue;
    const currentSlug = resolveCurrentJobSlug(loaded.context.jobMap, match[2]!);
    if (currentSlug === match[2]) continue;
    candidateTarget.set(row.id, { key: `${match[1]}:job:${currentSlug}`, slug: currentSlug });
  }
  const collisionGroups = new Map<string, { slug: string; ids: Set<string> }>();
  for (const [id, target] of candidateTarget) {
    const group = collisionGroups.get(target.key) ?? { slug: target.slug, ids: new Set<string>() };
    group.ids.add(id);
    const atTarget = (existing as ExistingPlanRow[]).find((row) => row.key === target.key);
    if (atTarget) group.ids.add(atTarget.id);
    collisionGroups.set(target.key, group);
  }
  const deletedIds = new Set<string>();
  const movedIds = new Set<string>();
  const collisions: PlanCollisionReport[] = [];
  for (const [targetKey, group] of collisionGroups) {
    const participants = [...group.ids]
      .map((id) => rowsById.get(id))
      .filter((row): row is ExistingPlanRow => Boolean(row));
    if (participants.length === 0) continue;
    participants.sort((left, right) => compareCollisionRows(left, right, targetKey));
    const survivor = participants[0]!;
    const discardedRows = participants.slice(1);
    for (const loser of discardedRows) {
      await db.planItem.delete({ where: { id: loser.id } });
      deletedIds.add(loser.id);
    }
    if (discardedRows.length > 0) {
      collisions.push({
        successorKey: targetKey,
        kept: { id: survivor.id, status: survivor.status },
        discarded: discardedRows.map((row) => ({
          id: row.id,
          oldKey: row.key,
          status: row.status,
          decidedBy: typeof row.decidedBy === "string" && row.decidedBy ? row.decidedBy : null,
          decidedAt: isoDecisionTime(row.decidedAt),
        })),
      });
    }
    if (candidateTarget.has(survivor.id)) {
      await db.planItem.update({
        where: { id: survivor.id },
        data: { key: targetKey, jobSlug: group.slug },
      });
      survivor.key = targetKey;
      survivor.jobSlug = group.slug;
      movedIds.add(survivor.id);
    }
  }
  const currentRows = (existing as ExistingPlanRow[]).filter((row) => !deletedIds.has(row.id));
  const existingByKey = new Map(currentRows.map((item) => [item.key, item]));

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

  for (const item of currentRows) {
    if (item.source !== "hole") continue;
    if (item.status !== "proposed" && item.status !== "accepted") continue;
    if (analysis.holesByKey.has(item.key)) continue;
    // Moving to a successor keeps status, decision and baseline; this refresh
    // never closes an item because its job retired.
    if (movedIds.has(item.id)) continue;
    // An unjudged page gets no item and never closes one; the next cycle's
    // page-job tranche judges it.
    if (itemTouchesUnjudgedPage(loaded.context, item)) continue;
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
    collisions,
  };
}
