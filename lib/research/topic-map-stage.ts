import type { PrismaClient } from "@prisma/client";

import { renderTopicMapMarkdown, topicMapKey, type TopicMap } from "@/lib/research/topic-map";
import { mapStaleness, matchesMapScope, readTopicMapStaleness } from "@/lib/research/map-staleness";
import type { SiteOwner } from "@/lib/projects/site-ownership";
import { runTopicMap, TopicMapRunError } from "@/lib/research/topic-map-run";
import type { JobMapRefreshGate } from "@/lib/research/job-map";

export type TopicMapStageDb = PrismaClient;

export type TopicMapStageInput = {
  siteId: string;
  expectedSite?: SiteOwner;
  month: string;
  mode: "dry-run" | "execute";
  /** Required for execute unless a completed run can be reused. */
  approval?: string | null;
  ai?: boolean;
  refresh?: boolean;
  refreshJobMap?: boolean;
  reports?: { write: (name: string, body: string) => Promise<void> | void } | null;
  onNote?: (message: string) => void;
};

export type TopicMapStageResult = {
  status: "completed" | "skipped" | "failed";
  runId: string | null;
  map: TopicMap | null;
  detail: string;
  jobMapRefresh?: JobMapRefreshGate | null;
};

export async function runTopicMapStage(
  db: TopicMapStageDb,
  input: TopicMapStageInput
): Promise<TopicMapStageResult> {
  const approval = input.approval?.trim() || null;
  const site = await db.site.findUnique({
    where: { id: input.siteId, retiredAt: null, project: { is: { retiredAt: null } } },
    select: { projectId: true, domain: true },
  });
  if (!site?.projectId || (input.expectedSite &&
      (input.expectedSite.projectId !== site.projectId || input.expectedSite.domain !== site.domain))) {
    return { status: "failed", runId: null, map: null, detail: "topic map site changed or retired" };
  }
  const expectedSite = { projectId: site.projectId, domain: site.domain };
  const existing = input.mode === "execute" && !input.refresh
    ? await db.researchRun.findFirst({
        where: { siteId: input.siteId, projectId: site.projectId, idempotencyKey: topicMapKey(input.siteId, input.month) },
        select: { id: true, status: true, report: true },
      })
    : null;

  // Reusing a completed run is read-only and does not require fresh approval.
  // The canonical runner also owns idempotency, but this preflight lets the
  // adapter enforce approval before its execute path can write or call a model.
  if (existing?.status === "COMPLETED") {
    const map = (existing.report as { map?: TopicMap } | null)?.map ?? null;
    const scope = { ...expectedSite, siteId: input.siteId, month: input.month };
    if (!matchesMapScope(map, scope)) {
      return { status: "failed", runId: null, map: null, detail: "stored topic map does not match the active site" };
    }
    const staleness = await readTopicMapStaleness(db, scope);
    const state = staleness?.state ?? mapStaleness({
      mapBundleRunId: map?.inputs?.bundleRunId ?? null,
      latestBundleRunId: null,
    });
    return {
      status: "skipped",
      runId: existing.id,
      map,
      detail: state === "current"
        ? `existing topic map ${existing.id} is current against its bundle and returned without rebuilding (pass refresh to rebuild)`
        : `existing topic map ${existing.id} is ${state}: ${staleness?.detail ?? "its inputs cannot be confirmed"}; pass refresh to rebuild`,
    };
  }

  if (input.mode === "execute" && !approval) {
    return { status: "failed", runId: null, map: null, detail: "execute requires an approval reference" };
  }

  try {
    const result = await runTopicMap(db, {
      siteId: input.siteId,
      expectedSite,
      month: input.month,
      mode: input.mode,
      approval,
      ai: input.ai,
      // The stage historically previews a fresh map in dry-run mode even when
      // a completed run exists; the canonical runner otherwise reuses it.
      refresh: input.mode === "dry-run" ? true : input.refresh,
      refreshJobMap: input.refreshJobMap,
    });
    const map = result.map ?? (result.report as { map?: TopicMap } | null)?.map ?? null;
    const notes = result.warnings;
    for (const warning of notes) input.onNote?.(warning);
    if (map && input.reports) {
      const site = result.site;
      await input.reports.write(
        `${site.domain}-topic-map-${result.month}.md`,
        renderTopicMapMarkdown(map)
      );
    }
    const detail = result.status === "planned"
      ? `dry run: ${map ? `${map.clusters.length} clusters, ${map.counts.queries} queries (${map.counts.clusteredQueries} clustered, ${map.counts.unmappedQueries} unmapped)` : "no map"}`
      : result.status === "existing"
        ? `existing topic map ${result.runId ?? ""} returned without rebuilding`
        : `${map ? `${map.clusters.length} clusters, ${map.counts.queries} queries (${map.counts.clusteredQueries} clustered, ${map.counts.unmappedQueries} unmapped)` : "topic map completed"}; stored ${result.stored?.created ?? 0} created, ${result.stored?.updated ?? 0} updated, ${result.stored?.memberships ?? 0} memberships`;
    return {
      status: result.status === "existing" ? "skipped" : "completed",
      runId: result.runId,
      map,
      detail: notes.length ? `${detail}; ${notes.join("; ")}` : detail,
      jobMapRefresh: result.jobMapRefresh,
    };
  } catch (error) {
    if (error instanceof TopicMapRunError) {
      return { status: "failed", runId: null, map: null, detail: error.message };
    }
    throw error;
  }
}
