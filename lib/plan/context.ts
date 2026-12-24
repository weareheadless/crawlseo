import type { PrismaClient } from "@prisma/client";

import { readBrandscriptStory } from "@/lib/brandscript/story";
import { normalizeQuery } from "@/lib/funnel/cluster-resolver";
import {
  latestKeywordDate,
  readPagePerformance,
  readQueryPagePerformance,
} from "@/lib/funnel/gsc-performance";
import { previousWindow, performanceWindowEndingAt } from "@/lib/funnel/performance-window";
import { pageIdentity } from "@/lib/opportunities/page-identity";
import { BOARD_EVIDENCE_WINDOW_DAYS } from "@/lib/opportunities/board";
import { loadJobMap, type JobMap } from "@/lib/research/job-map";
import {
  attributeStoryPages,
  STORY_PAGE_WINDOW_DAYS,
  type StoryPageAttribution,
  type StoryPageTrafficRow,
} from "@/lib/research/story-pages";
import type { PlanBaselineWindow, PlanPageLinkEvidence, PlanReasonCode } from "@/lib/plan/types";

/**
 * Everything the plan needs, read once from the tenant's own records.
 *
 * The story is read through `readBrandscriptStory` and the map through the
 * stored job map (or a dry-run file); attribution is always computed by
 * `attributeStoryPages`, never recomputed here. Search Console is read only
 * when `--no-search-console` is not set; a site with no Search Console data
 * falls back to stored keyword volume for demand, labelled an estimate.
 */

export type PlanDb = Pick<
  PrismaClient,
  | "site"
  | "siteProfile"
  | "businessKnowledgeDocument"
  | "crawl"
  | "auditPage"
  | "auditLink"
  | "keyword"
  | "page"
  | "evidenceRecord"
  | "planItem"
  | "$queryRaw"
>;

export type PlanStorySegment = { key: string; name: string };

export type PlanPageStats = { clicks: number; impressions: number };

export type PlanContext = {
  siteId: string;
  projectId: string;
  storySegments: PlanStorySegment[];
  segmentKeys: string[];
  segmentOrder: Map<string, number>;
  jobMap: JobMap;
  crawl: { id: string; window: PlanBaselineWindow };
  attribution: StoryPageAttribution[];
  attributionByPageIdentity: Map<string, StoryPageAttribution>;
  /** Internal followed links, used to find a next step even on incomplete evidence. */
  links: Array<{ sourceUrl: string; targetUrl: string }>;
  /** By pageIdentity(url): AuditPage.internalLinks vs distinct stored internal targets. */
  linkCoverage: Map<string, PlanPageLinkEvidence>;
  /** pageIdentity(url) of every page in the crawl. */
  crawledPageIdentities: Set<string>;
  /** One redirect hop: pageIdentity(source url) -> pageIdentity(redirect target). */
  redirects: Map<string, string>;
  hasSearchConsole: boolean;
  window28: PlanBaselineWindow | null;
  windowPrevious28: PlanBaselineWindow | null;
  window90: PlanBaselineWindow | null;
  pageStatsCurrent: Map<string, PlanPageStats>;
  pageStatsPrevious: Map<string, PlanPageStats>;
  /** 28-day Search Console impressions by normalized query, on any page. */
  queryImpressions28: Map<string, number>;
  /** Stored bundle keyword volume by normalized query; used only without Search Console. */
  volumes: Map<string, number>;
  volumeWindow: PlanBaselineWindow | null;
};

export type LoadPlanContextInput = {
  siteId: string;
  projectId: string;
  now?: Date;
  noSearchConsole?: boolean;
  /** Read the job map from a dry-run file; `hasJobMapOverride` says the caller passed one. */
  jobMapOverride?: JobMap | null;
  hasJobMapOverride?: boolean;
  /** Reorder the trusted story's segments in memory for this run only. */
  segmentOrderOverride?: readonly string[] | null;
};

export type PlanContextBlock =
  | { ok: false; code: PlanReasonCode; reason: string }
  | { ok: true; context: PlanContext };

function formatDay(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function formatWindow(window: { start: Date; end: Date }): PlanBaselineWindow {
  return { start: formatDay(window.start), end: formatDay(window.end) };
}

function uniqueInOrder<T>(values: readonly T[], key: (value: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const value of values) {
    const identity = key(value);
    if (!identity || seen.has(identity)) continue;
    seen.add(identity);
    out.push(value);
  }
  return out;
}

/** Reorder the trusted story's segments in memory; unknown or duplicate keys fail. */
export function reorderStorySegments(
  segments: readonly PlanStorySegment[],
  order: readonly string[] | null | undefined
): PlanStorySegment[] {
  if (!order || order.length === 0) return [...segments];
  const byKey = new Map(segments.map((segment) => [segment.key, segment]));
  const seen = new Set<string>();
  const ordered: PlanStorySegment[] = [];
  for (const raw of order) {
    const key = raw.trim();
    if (!key) continue;
    if (seen.has(key)) throw new Error(`duplicate segment key in --segment-order: ${key}`);
    const segment = byKey.get(key);
    if (!segment) throw new Error(`unknown segment key in --segment-order: ${key}`);
    seen.add(key);
    ordered.push(segment);
  }
  for (const segment of segments) {
    if (!seen.has(segment.key)) ordered.push(segment);
  }
  return ordered;
}

function aggregatePageStats(rows: readonly { url: string; clicks: number; impressions: number }[]): Map<string, PlanPageStats> {
  const stats = new Map<string, PlanPageStats>();
  for (const row of rows) {
    const identity = pageIdentity(row.url);
    if (!identity) continue;
    const current = stats.get(identity) ?? { clicks: 0, impressions: 0 };
    current.clicks += row.clicks;
    current.impressions += row.impressions;
    stats.set(identity, current);
  }
  return stats;
}

async function loadKeywordVolumes(
  db: PlanDb,
  siteId: string,
  projectId: string
): Promise<{ volumes: Map<string, number>; window: PlanBaselineWindow | null }> {
  const rows = await db.evidenceRecord.findMany({
    where: { projectId, siteId, kind: "keyword_metrics", supersededById: null },
    select: { dimensions: true, metrics: true, observedAt: true },
  });
  const volumes = new Map<string, number>();
  let latest: Date | null = null;
  for (const row of rows) {
    const dimensions = row.dimensions && typeof row.dimensions === "object"
      ? (row.dimensions as Record<string, unknown>)
      : {};
    const metrics = row.metrics && typeof row.metrics === "object"
      ? (row.metrics as Record<string, unknown>)
      : {};
    const query = typeof dimensions.query === "string" ? dimensions.query.trim() : "";
    if (!query) continue;
    const volumeEntry = metrics["provider:volume"];
    const volume = volumeEntry && typeof volumeEntry === "object"
      ? Number((volumeEntry as { value?: unknown }).value ?? 0)
      : 0;
    if (!Number.isFinite(volume) || volume <= 0) continue;
    const key = normalizeQuery(query);
    if (!key) continue;
    volumes.set(key, Math.max(volumes.get(key) ?? 0, volume));
    if (!latest || row.observedAt > latest) latest = row.observedAt;
  }
  return {
    volumes,
    window: latest ? { start: formatDay(latest), end: formatDay(latest) } : null,
  };
}

export async function loadPlanContext(
  db: PlanDb,
  input: LoadPlanContextInput
): Promise<PlanContextBlock> {
  const now = input.now ?? new Date();
  const story = await readBrandscriptStory(db as never, input.projectId);
  if (story.status !== "trusted") {
    return {
      ok: false,
      code: "no_trusted_story",
      reason:
        story.status === "unconfirmed"
          ? "Draft story, unconfirmed: the owner has not accepted the story in Settings, so no plan is proposed"
          : "No trusted story: the owner has not accepted a story in Settings, so no plan is proposed",
    };
  }
  const rawSegments =
    story.value?.segments
      .filter((segment) => segment.key.trim())
      .map((segment) => ({ key: segment.key, name: segment.name })) ?? [];
  if (rawSegments.length === 0) {
    return {
      ok: false,
      code: "no_trusted_story",
      reason: "The trusted story has no segments, so no plan is proposed",
    };
  }
  let storySegments: PlanStorySegment[];
  try {
    storySegments = reorderStorySegments(rawSegments, input.segmentOrderOverride);
  } catch (error) {
    throw error;
  }
  if (storySegments.length !== rawSegments.length) {
    throw new Error("segment order changed the number of story segments");
  }

  const jobMap = input.hasJobMapOverride ? input.jobMapOverride ?? null : await loadJobMap(db, input.siteId);
  if (!jobMap) {
    return {
      ok: false,
      code: "no_story_map",
      reason: "No stored story map for this site, so no holes are proposed",
    };
  }

  const crawl = await db.crawl.findFirst({
    where: { siteId: input.siteId, status: "COMPLETED" },
    orderBy: { finishedAt: "desc" },
    select: { id: true, finishedAt: true, startedAt: true },
  });
  if (!crawl) {
    return {
      ok: false,
      code: "no_completed_crawl",
      reason: "No completed crawl for this site, so pages and links cannot be attributed",
    };
  }

  const [auditPages, internalLinks] = await Promise.all([
    db.auditPage.findMany({
      where: { crawlId: crawl.id },
      select: { url: true, indexable: true, redirectUrl: true, internalLinks: true },
    }),
    db.auditLink.findMany({
      where: { crawlId: crawl.id, isInternal: true },
      select: { sourceUrl: true, targetUrl: true, isNofollow: true },
    }),
  ]);
  const storedTargetsBySource = new Map<string, Set<string>>();
  for (const link of internalLinks) {
    const source = pageIdentity(link.sourceUrl);
    if (!source) continue;
    const targets = storedTargetsBySource.get(source) ?? new Set<string>();
    targets.add(link.targetUrl);
    storedTargetsBySource.set(source, targets);
  }
  const linkCoverage = new Map<string, PlanPageLinkEvidence>();
  const crawledPageIdentities = new Set<string>();
  for (const page of auditPages) {
    const identity = pageIdentity(page.url);
    if (!identity) continue;
    crawledPageIdentities.add(identity);
    const previous = linkCoverage.get(identity);
    linkCoverage.set(identity, {
      internalLinks: Math.max(previous?.internalLinks ?? 0, page.internalLinks),
      storedTargets: storedTargetsBySource.get(identity)?.size ?? 0,
    });
  }
  const links = internalLinks
    .filter((link) => !link.isNofollow)
    .map((link) => ({ sourceUrl: link.sourceUrl, targetUrl: link.targetUrl }));
  const indexablePages = uniqueInOrder(
    auditPages
      .filter((page) => page.indexable && page.url)
      .map((page) => ({ url: page.url })),
    (page) => pageIdentity(page.url)
  );
  const redirects = new Map<string, string>();
  for (const page of auditPages) {
    if (!page.redirectUrl) continue;
    const source = pageIdentity(page.url);
    const target = pageIdentity(page.redirectUrl);
    if (source && target) redirects.set(source, target);
  }

  const window28Start = crawl.finishedAt ?? crawl.startedAt ?? now;
  const crawlWindow: PlanBaselineWindow = {
    start: formatDay(window28Start),
    end: formatDay(window28Start),
  };

  const segmentKeys = storySegments.map((segment) => segment.key);
  const segmentOrder = new Map(segmentKeys.map((key, index) => [key, index]));

  let hasSearchConsole = false;
  let window28: PlanBaselineWindow | null = null;
  let windowPrevious28: PlanBaselineWindow | null = null;
  let window90: PlanBaselineWindow | null = null;
  let traffic90: StoryPageTrafficRow[] = [];
  let pageStatsCurrent = new Map<string, PlanPageStats>();
  let pageStatsPrevious = new Map<string, PlanPageStats>();
  const queryImpressions28 = new Map<string, number>();

  if (!input.noSearchConsole) {
    const latestKeyword = await latestKeywordDate(db as never, input.siteId);
    const latestPageRow = await db.page.findFirst({
      where: { siteId: input.siteId },
      orderBy: { date: "desc" },
      select: { date: true },
    });
    const latestDates = [latestKeyword, latestPageRow?.date ?? null].filter((date): date is Date => Boolean(date));
    const latest = latestDates.length
      ? new Date(Math.max(...latestDates.map((date) => date.getTime())))
      : null;
    if (latest) {
      hasSearchConsole = true;
      const currentWindow = performanceWindowEndingAt(latest, BOARD_EVIDENCE_WINDOW_DAYS);
      const previous = previousWindow(currentWindow);
      const evidenceWindow = performanceWindowEndingAt(latest, STORY_PAGE_WINDOW_DAYS);
      window28 = formatWindow(currentWindow);
      windowPrevious28 = formatWindow(previous);
      window90 = formatWindow(evidenceWindow);

      const [query90Rows, query28Rows, page28Rows, pagePreviousRows] = await Promise.all([
        readQueryPagePerformance(db as never, input.siteId, evidenceWindow),
        readQueryPagePerformance(db as never, input.siteId, currentWindow),
        readPagePerformance(db as never, input.siteId, currentWindow),
        readPagePerformance(db as never, input.siteId, previous),
      ]);
      traffic90 = query90Rows.flatMap((row) =>
        row.query && row.url
          ? [{ query: row.query, page: row.url, impressions: row.impressions } satisfies StoryPageTrafficRow]
          : []
      );
      for (const row of query28Rows) {
        const key = normalizeQuery(row.query);
        if (!key) continue;
        queryImpressions28.set(key, (queryImpressions28.get(key) ?? 0) + row.impressions);
      }
      pageStatsCurrent = aggregatePageStats(page28Rows);
      pageStatsPrevious = aggregatePageStats(pagePreviousRows);
    }
  }

  let volumes = new Map<string, number>();
  let volumeWindow: PlanBaselineWindow | null = null;
  if (!hasSearchConsole) {
    const loadedVolumes = await loadKeywordVolumes(db, input.siteId, input.projectId);
    volumes = loadedVolumes.volumes;
    volumeWindow = loadedVolumes.window;
  }

  const attribution = attributeStoryPages({
    jobMap,
    segmentKeys,
    pages: indexablePages,
    traffic: traffic90,
  });
  const attributionByPageIdentity = new Map<string, StoryPageAttribution>();
  for (const record of attribution) {
    const identity = pageIdentity(record.url || record.path);
    if (identity) attributionByPageIdentity.set(identity, record);
  }

  return {
    ok: true,
    context: {
      siteId: input.siteId,
      projectId: input.projectId,
      storySegments,
      segmentKeys,
      segmentOrder,
      jobMap,
      crawl: { id: crawl.id, window: crawlWindow },
      attribution,
      attributionByPageIdentity,
      links,
      linkCoverage,
      crawledPageIdentities,
      redirects,
      hasSearchConsole,
      window28,
      windowPrevious28,
      window90,
      pageStatsCurrent,
      pageStatsPrevious,
      queryImpressions28,
      volumes,
      volumeWindow,
    },
  };
}
