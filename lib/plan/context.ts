import type { PrismaClient } from "@prisma/client";

import { readBrandscriptStory } from "@/lib/brandscript/story";
import { normalizeQuery } from "@/lib/funnel/cluster-resolver";
import { cleanQuery } from "@/lib/funnel/query-hygiene";
import {
  latestKeywordDate,
  readPagePerformance,
  readQueryPagePerformance,
} from "@/lib/funnel/gsc-performance";
import { previousWindow, performanceWindowEndingAt } from "@/lib/funnel/performance-window";
import { BOARD_EVIDENCE_WINDOW_DAYS } from "@/lib/opportunities/board";
import { contactLinkWhere } from "@/lib/contact-links";
import { loadJobMap, pageTypeFromRules, storyMapPathKey, type JobMap, type StoryMapPageType } from "@/lib/research/job-map";
import {
  attributeStoryPages,
  foldLocalePath,
  STORY_PAGE_WINDOW_DAYS,
  type StoryPageAttribution,
  type StoryPageTrafficRow,
} from "@/lib/research/story-pages";
import { parseSiteLocales } from "@/lib/site-locales";
import { planKeyForUrl } from "@/lib/plan/identity";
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
  | "opportunity"
  | "crawlIssue"
  | "planItem"
  | "$queryRaw"
> &
  Partial<Pick<PrismaClient, "monthlySiteReview" | "researchAction">>;

export type PlanStorySegment = { key: string; name: string };

export type PlanPageStats = { clicks: number; impressions: number };

export type PlanCrawledPage = {
  url: string;
  path: string;
  rawPath: string;
  pageType: StoryMapPageType;
  indexable: boolean;
  /** Crawl title and first H1, used to name pages in owner text. */
  title?: string | null;
  h1?: string | null;
};

export type PlanLocaleVariant = { url: string; path: string };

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
  /** Internal followed links and stored contact links, used to find a next step. */
  links: Array<{ sourceUrl: string; targetUrl: string }>;
  /** By plan page key: AuditPage.internalLinks vs distinct stored internal targets. */
  linkCoverage: Map<string, PlanPageLinkEvidence>;
  /** Plan page key of every page in the crawl. */
  crawledPageIdentities: Set<string>;
  /** One redirect hop: plan page key -> plan page key. */
  redirects: Map<string, string>;
  hasSearchConsole: boolean;
  window28: PlanBaselineWindow | null;
  windowPrevious28: PlanBaselineWindow | null;
  window90: PlanBaselineWindow | null;
  pageStatsCurrent: Map<string, PlanPageStats>;
  pageStatsPrevious: Map<string, PlanPageStats>;
  /** 28-day Search Console impressions by normalized query, on any page. */
  queryImpressions28: Map<string, number>;
  /** 28-day Search Console impressions landed on each plan page, by normalized query. */
  pageQueries28?: Map<string, Map<string, number>>;
  /** Stored bundle keyword volume by normalized query; used only without Search Console. */
  volumes: Map<string, number>;
  volumeWindow: PlanBaselineWindow | null;
  /** Locale codes whose leading path segment folds a translation to its source page. */
  localeCodes?: string[];
  /** Raw normalized path -> plan page key (canonical target and locale fold). */
  canonicalPaths?: Map<string, string>;
  /** Every crawled page folded to its plan key, including non-indexable pages. */
  crawledPages?: Map<string, PlanCrawledPage>;
  /** Translation pages folded under a source page, for slot sub-rows. */
  localeVariants?: Map<string, PlanLocaleVariant[]>;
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

type PageStatsRow = { url: string; clicks: number; impressions: number };

function aggregatePageStats(
  rows: readonly PageStatsRow[],
  resolveKey: (url: string) => string
): Map<string, PlanPageStats> {
  const stats = new Map<string, PlanPageStats>();
  for (const row of rows) {
    const identity = resolveKey(row.url);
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
    const rawQuery = typeof dimensions.query === "string" ? dimensions.query.trim() : "";
    const query = rawQuery ? cleanQuery(rawQuery) : "";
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

type AuditPageRow = {
  url: string;
  indexable: boolean;
  redirectUrl: string | null;
  internalLinks: number;
  canonical: string | null;
  title?: string | null;
  h1s?: unknown;
};

function canonicalUrlForPage(page: AuditPageRow, planKey: string, resolve: (value: string) => string): string {
  if (page.canonical && /^https?:\/\//i.test(page.canonical) && resolve(page.canonical) === planKey) {
    return page.canonical;
  }
  return page.url;
}

function choosePrimaryPage(
  pages: readonly AuditPageRow[],
  planKey: string,
  resolve: (value: string) => string
): { page: AuditPageRow; url: string; rawPath: string } | null {
  const ranked = pages
    .map((page) => {
      const rawPath = storyMapPathKey(page.url);
      const canonicalUrl = canonicalUrlForPage(page, planKey, resolve);
      const candidatePath = storyMapPathKey(canonicalUrl);
      const isSource = candidatePath === planKey;
      const hasQuery = /[?#]/.test(page.url);
      const score = (isSource ? 0 : 4) + (hasQuery ? 2 : 0) + (page.indexable ? 0 : 1);
      return { page, url: canonicalUrl, rawPath, score };
    })
    .sort((left, right) => left.score - right.score || left.url.localeCompare(right.url));
  return ranked[0] ?? null;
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

  const [crawl, profileRow] = await Promise.all([
    db.crawl.findFirst({
      where: { siteId: input.siteId, status: "COMPLETED" },
      orderBy: { finishedAt: "desc" },
      select: { id: true, finishedAt: true, startedAt: true },
    }),
    db.siteProfile.findUnique({
      where: { siteId: input.siteId },
      select: { locales: true },
    }),
  ]);
  if (!crawl) {
    return {
      ok: false,
      code: "no_completed_crawl",
      reason: "No completed crawl for this site, so pages and links cannot be attributed",
    };
  }

  const locales = parseSiteLocales(profileRow?.locales);
  const configuredLocaleCodes = locales?.variants.map((variant) => variant.code) ?? [];

  const [auditPages, storedLinks] = await Promise.all([
    db.auditPage.findMany({
      where: { crawlId: crawl.id },
      select: { url: true, indexable: true, redirectUrl: true, internalLinks: true, canonical: true, title: true, h1s: true },
    }) as Promise<AuditPageRow[]>,
    db.auditLink.findMany({
      where: {
        crawlId: crawl.id,
        OR: [{ isInternal: true }, ...contactLinkWhere()] as never,
      },
      select: { sourceUrl: true, targetUrl: true, isInternal: true, isNofollow: true },
    }),
  ]);

  // Resolve canonical targets first, then fold locale translations. One map
  // gives every spelling of a page one plan key.
  let localeCodes = configuredLocaleCodes;
  if (localeCodes.length === 0) {
    const rawPaths = new Set(auditPages.map((page) => storyMapPathKey(page.url)));
    const auto = new Set<string>();
    for (const raw of rawPaths) {
      const match = /^\/([a-z]{2}(?:-[a-z]{2})?)(\/.*)?$/i.exec(raw);
      if (!match) continue;
      const prefix = match[1]!.toLowerCase();
      const rest = match[2] || "/";
      if (rawPaths.has(rest)) auto.add(prefix);
    }
    localeCodes = [...auto];
  }
  const canonicalTargetByRaw = new Map<string, string>();
  for (const page of auditPages) {
    const raw = storyMapPathKey(page.url);
    if (!raw || !page.canonical) continue;
    const target = storyMapPathKey(page.canonical);
    if (target && target !== raw) canonicalTargetByRaw.set(raw, target);
  }
  const resolveCanonicalRaw = (raw: string): string => {
    let current = raw;
    const seen = new Set<string>();
    for (let hop = 0; hop < 10; hop += 1) {
      if (seen.has(current)) break;
      seen.add(current);
      const next = canonicalTargetByRaw.get(current);
      if (!next) break;
      current = next;
    }
    return foldLocalePath(current, localeCodes);
  };
  const canonicalPaths = new Map<string, string>();
  const rememberPath = (value: string | null | undefined) => {
    if (!value) return;
    const raw = storyMapPathKey(value);
    if (!raw) return;
    canonicalPaths.set(raw, resolveCanonicalRaw(raw));
  };
  for (const page of auditPages) {
    rememberPath(page.url);
    rememberPath(page.canonical);
    rememberPath(page.redirectUrl);
  }
  for (const [from, to] of canonicalTargetByRaw) {
    rememberPath(from);
    rememberPath(to);
  }
  const resolveKey = (value: string): string =>
    planKeyForUrl({ canonicalPaths, localeCodes }, value);

  const pagesByPlanKey = new Map<string, AuditPageRow[]>();
  for (const page of auditPages) {
    const planKey = resolveKey(page.url);
    if (!planKey) continue;
    const bucket = pagesByPlanKey.get(planKey) ?? [];
    bucket.push(page);
    pagesByPlanKey.set(planKey, bucket);
  }

  const crawledPages = new Map<string, PlanCrawledPage>();
  const primaryUrlByPlanKey = new Map<string, string>();
  const indexablePages: Array<{ url: string; path: string }> = [];
  const localeVariants = new Map<string, PlanLocaleVariant[]>();
  for (const [planKey, pages] of pagesByPlanKey) {
    const best = choosePrimaryPage(pages, planKey, resolveKey);
    if (!best) continue;
    const indexable = pages.some((page) => page.indexable);
    const h1s = Array.isArray(best.page.h1s)
      ? best.page.h1s.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      : [];
    crawledPages.set(planKey, {
      url: best.url,
      path: planKey,
      rawPath: best.rawPath,
      pageType: pageTypeFromRules(planKey, jobMap.pageTypeRules),
      indexable,
      title: typeof best.page.title === "string" && best.page.title.trim() ? best.page.title.trim() : null,
      h1: h1s[0]?.trim() ?? null,
    });
    if (!indexable) continue;
    primaryUrlByPlanKey.set(planKey, best.url);
    indexablePages.push({ url: best.url, path: planKey });
    const variants = new Map<string, PlanLocaleVariant>();
    for (const page of pages) {
      if (!page.indexable) continue;
      const raw = storyMapPathKey(page.url);
      if (!raw || raw === planKey) continue;
      const url = canonicalUrlForPage(page, planKey, resolveKey);
      if (!variants.has(raw)) variants.set(raw, { url, path: raw });
    }
    if (variants.size > 0) localeVariants.set(planKey, [...variants.values()]);
  }

  const storedTargetsBySource = new Map<string, Set<string>>();
  for (const link of storedLinks) {
    if (!link.isInternal) continue;
    const source = resolveKey(link.sourceUrl);
    if (!source) continue;
    const targets = storedTargetsBySource.get(source) ?? new Set<string>();
    targets.add(link.targetUrl);
    storedTargetsBySource.set(source, targets);
  }
  const linkCoverage = new Map<string, PlanPageLinkEvidence>();
  const crawledPageIdentities = new Set<string>();
  for (const page of auditPages) {
    const identity = resolveKey(page.url);
    if (!identity) continue;
    crawledPageIdentities.add(identity);
    if (!page.indexable) continue;
    const previous = linkCoverage.get(identity);
    linkCoverage.set(identity, {
      internalLinks: Math.max(previous?.internalLinks ?? 0, page.internalLinks),
      storedTargets: Math.max(previous?.storedTargets ?? 0, storedTargetsBySource.get(identity)?.size ?? 0),
    });
  }
  const links = storedLinks
    .filter((link) => !link.isNofollow)
    .map((link) => ({ sourceUrl: link.sourceUrl, targetUrl: link.targetUrl }));

  const redirects = new Map<string, string>();
  for (const page of auditPages) {
    if (!page.redirectUrl) continue;
    const source = resolveKey(page.url);
    const target = resolveKey(page.redirectUrl);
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
  const pageQueries28 = new Map<string, Map<string, number>>();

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
      traffic90 = query90Rows.flatMap((row) => {
        if (!row.query || !row.url) return [];
        const planKey = resolveKey(row.url);
        return [{
          query: row.query,
          page: primaryUrlByPlanKey.get(planKey) ?? row.url,
          impressions: row.impressions,
        } satisfies StoryPageTrafficRow];
      });
      for (const row of query28Rows) {
        const key = normalizeQuery(cleanQuery(row.query));
        if (!key) continue;
        queryImpressions28.set(key, (queryImpressions28.get(key) ?? 0) + row.impressions);
        const pageKey = row.url ? resolveKey(row.url) : "";
        if (!pageKey) continue;
        const byQuery = pageQueries28.get(pageKey) ?? new Map<string, number>();
        byQuery.set(key, (byQuery.get(key) ?? 0) + row.impressions);
        pageQueries28.set(pageKey, byQuery);
      }
      pageStatsCurrent = aggregatePageStats(page28Rows, resolveKey);
      pageStatsPrevious = aggregatePageStats(pagePreviousRows, resolveKey);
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
    localeCodes,
  });
  const attributionByPageIdentity = new Map<string, StoryPageAttribution>();
  for (const record of attribution) {
    attributionByPageIdentity.set(record.path, record);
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
      pageQueries28,
      volumes,
      volumeWindow,
      localeCodes,
      canonicalPaths,
      crawledPages,
      localeVariants,
    },
  };
}
