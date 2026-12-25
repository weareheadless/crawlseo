import { normalizeQuery } from "@/lib/funnel/cluster-resolver";
import { cleanQuery } from "@/lib/funnel/query-hygiene";
import { isContactLinkTarget } from "@/lib/contact-links";
import { planKeyForUrl } from "@/lib/plan/identity";
import {
  jobStageRole,
  type Job,
  type JobMap,
  type StoryMapRole,
} from "@/lib/research/job-map";
import {
  foldPageJobVerdicts,
  type StoryPageAttribution,
} from "@/lib/research/story-pages";
import type { PlanContext } from "@/lib/plan/context";
import type {
  PlanBaseline,
  PlanDemand,
  PlanHole,
  PlanLinkCoverage,
  PlanMeasure,
  PlanPageRef,
} from "@/lib/plan/types";

/**
 * The holes between a segment and a working path from search to the offer to
 * the call to action. Every hole is arithmetic over the trusted story, the
 * stored story map, the computed attribution, the crawl's internal followed
 * links and Search Console; there is no model call and no tenant branch.
 */

export type HoleProposal = {
  key: string;
  hole: PlanHole;
  segment: string | null;
  role: StoryMapRole;
  targetUrl: string | null;
  newPage: boolean;
  jobSlug: string | null;
  pages: string[];
  measure: PlanMeasure;
  value: number | null;
  baseline: PlanBaseline;
  doneWhen: string;
};

export type HoleAnalysis = {
  holes: HoleProposal[];
  holesByKey: Map<string, HoleProposal>;
  /** Eligible pages (segments, role before action) that link to no later-role page sharing a segment. */
  failingByIdentity: Map<string, StoryPageAttribution>;
  /** The group of a failing page: its job slug, or null for a page with no job. */
  failingGroupByIdentity: Map<string, string | null>;
  /** Eligible pages whose links or targets are incomplete and show no next step: no item. */
  unknownByIdentity: Map<string, StoryPageAttribution>;
};

/** Story flow order (entry to action); not the plan slot order in `order.ts`. */
export const STORY_ROLE_FLOW_ORDER: readonly StoryMapRole[] = ["entry", "guide", "offer", "action"];

export function roleRank(role: string): number {
  const index = STORY_ROLE_FLOW_ORDER.indexOf(role as StoryMapRole);
  return index === -1 ? STORY_ROLE_FLOW_ORDER.length : index;
}

/**
 * A page's links are complete when the crawl stored as many distinct internal
 * targets for it as AuditPage.internalLinks reported. Incomplete links are
 * unknown evidence, never a no_next_step hole.
 */
export function pageLinksComplete(ctx: PlanContext, record: StoryPageAttribution): boolean {
  const identity = record.path || planKeyForUrl(ctx, record.url || record.path);
  if (!identity) return false;
  const evidence = ctx.linkCoverage.get(identity);
  if (!evidence) return false;
  return evidence.storedTargets >= evidence.internalLinks;
}

type LinkEvidenceStatus = "complete" | "links_not_stored" | "links_outside_crawl";

type ResolvedLinkGraph = {
  /** Plan key -> distinct page targets after one redirect hop. Contact links are not page targets. */
  linksBySource: Map<string, Set<string>>;
  /** Plan key -> the page links to a tel/mail/SMS/messaging destination. */
  contactSources: Set<string>;
};

function resolvedLinkGraph(ctx: PlanContext): ResolvedLinkGraph {
  const linksBySource = new Map<string, Set<string>>();
  const contactSources = new Set<string>();
  for (const link of ctx.links) {
    const source = planKeyForUrl(ctx, link.sourceUrl);
    if (!source) continue;
    if (isContactLinkTarget(link.targetUrl)) {
      contactSources.add(source);
      continue;
    }
    let target = planKeyForUrl(ctx, link.targetUrl);
    if (!target) continue;
    const hop = ctx.redirects.get(target);
    if (hop) target = hop;
    if (!target) continue;
    const bucket = linksBySource.get(source) ?? new Set<string>();
    bucket.add(target);
    linksBySource.set(source, bucket);
  }
  return { linksBySource, contactSources };
}

function linkEvidenceStatus(
  ctx: PlanContext,
  record: StoryPageAttribution,
  graph: ResolvedLinkGraph
): LinkEvidenceStatus {
  if (!pageLinksComplete(ctx, record)) return "links_not_stored";
  const identity = record.path || planKeyForUrl(ctx, record.url || record.path);
  for (const target of graph.linksBySource.get(identity) ?? []) {
    if (!ctx.crawledPageIdentities.has(target)) return "links_outside_crawl";
  }
  return "complete";
}

export function linkCoverageForContext(ctx: PlanContext): PlanLinkCoverage {
  const graph = resolvedLinkGraph(ctx);
  let pagesWithSegments = 0;
  let complete = 0;
  let linksNotStored = 0;
  let linksOutsideCrawl = 0;
  for (const record of ctx.attribution) {
    if (record.segments.length === 0) continue;
    pagesWithSegments += 1;
    const status = linkEvidenceStatus(ctx, record, graph);
    if (status === "complete") complete += 1;
    else if (status === "links_not_stored") linksNotStored += 1;
    else linksOutsideCrawl += 1;
  }
  return { pagesWithSegments, complete, linksNotStored, linksOutsideCrawl };
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

export function jobSegmentKey(ctx: PlanContext, job: Job): string | null {
  let best: { key: string; index: number } | null = null;
  for (const segment of job.segments) {
    const index = ctx.segmentOrder.get(segment);
    if (index === undefined) continue;
    if (!best || index < best.index) best = { key: segment, index };
  }
  return best?.key ?? null;
}

export function pageSegmentKey(record: StoryPageAttribution): string | null {
  return record.segments[0] ?? null;
}

/**
 * Every measured query that expresses a job: its demand verdicts, its mapped
 * queries, and the Search Console queries that land on pages the job answers
 * (its own page and its attributed pages). Deduped by normalized query, so the
 * two sources never double-count. Mapped queries alone miss a grounded job whose
 * hub page earns searches before the job map has a verdict for them.
 */
export function jobDemandQueries(ctx: PlanContext, jobSlug: string): string[] {
  const queries = new Set<string>();
  const add = (raw: string | null | undefined) => {
    if (!raw) return;
    const key = normalizeQuery(cleanQuery(raw));
    if (key) queries.add(key);
  };
  const job = ctx.jobMap.jobs.find((entry) => entry.slug === jobSlug) ?? null;
  for (const query of job?.queries ?? []) add(query);
  for (const verdict of ctx.jobMap.verdicts) {
    if (verdict.verdict !== "demand" || verdict.job !== jobSlug) continue;
    add(verdict.query);
  }
  const pageKeys = new Set<string>();
  if (job?.page) {
    const key = planKeyForUrl(ctx, job.page);
    if (key) pageKeys.add(key);
  }
  for (const record of ctx.attribution) {
    if (record.job === jobSlug || record.intentJobs.includes(jobSlug)) pageKeys.add(record.path);
  }
  for (const verdict of ctx.jobMap.pageJobs ?? []) {
    if (verdict.job !== jobSlug) continue;
    const key = planKeyForUrl(ctx, verdict.path);
    if (key) pageKeys.add(key);
  }
  for (const pageKey of pageKeys) {
    for (const query of ctx.pageQueries28?.get(pageKey)?.keys() ?? []) add(query);
  }
  return [...queries];
}

function segmentBuyJobQueries(ctx: PlanContext, segmentKey: string): string[] {
  const queries = new Set<string>();
  for (const job of ctx.jobMap.jobs) {
    if (job.topic.kind === "brand" || job.stage !== "buy") continue;
    if (!job.segments.includes(segmentKey)) continue;
    for (const query of jobDemandQueries(ctx, job.slug)) queries.add(query);
  }
  return [...queries];
}

function volumeSum(ctx: PlanContext, queries: readonly string[]): number | null {
  let total = 0;
  let found = false;
  for (const query of queries) {
    const volume = ctx.volumes.get(normalizeQuery(query));
    if (volume === undefined) continue;
    total += volume;
    found = true;
  }
  return found ? total : null;
}

function demandFromQueries(ctx: PlanContext, queries: readonly string[]): PlanDemand {
  const unique = uniqueStrings(queries.map(normalizeQuery));
  if (unique.length === 0) return { value: null, label: "absent", source: "none" };
  if (ctx.hasSearchConsole) {
    let total = 0;
    for (const query of unique) total += ctx.queryImpressions28.get(query) ?? 0;
    return { value: total, label: "measured", source: "search_console" };
  }
  const volume = volumeSum(ctx, unique);
  if (volume === null) return { value: null, label: "absent", source: "none" };
  return { value: volume, label: "estimate", source: "keyword_volume" };
}

function pageDemand(ctx: PlanContext, targetUrl: string, jobSlug: string | null): PlanDemand {
  const identity = planKeyForUrl(ctx, targetUrl);
  if (ctx.hasSearchConsole) {
    const stats = identity ? ctx.pageStatsCurrent.get(identity) : undefined;
    return { value: stats?.impressions ?? 0, label: "measured", source: "search_console" };
  }
  const record = identity ? ctx.attributionByPageIdentity.get(identity) : undefined;
  const job = jobSlug ?? record?.job ?? null;
  if (!job) return { value: null, label: "absent", source: "none" };
  return demandFromQueries(ctx, jobDemandQueries(ctx, job));
}

export type PlanDemandItem = {
  key: string;
  hole: string | null;
  targetUrl: string | null;
  jobSlug: string | null;
  newPage: boolean;
};

export function demandForItem(ctx: PlanContext, item: PlanDemandItem): PlanDemand {
  const hole = item.hole ?? item.key.split(":")[0] ?? "";
  const rest = item.key.startsWith(`${hole}:`) ? item.key.slice(hole.length + 1) : "";
  if (hole === "missing_page" && rest.startsWith("segment:")) {
    const segmentKey = rest.slice("segment:".length);
    return demandFromQueries(ctx, segmentBuyJobQueries(ctx, segmentKey));
  }
  if (item.jobSlug) return demandFromQueries(ctx, jobDemandQueries(ctx, item.jobSlug));
  if (item.targetUrl) return pageDemand(ctx, item.targetUrl, null);
  return { value: null, label: "absent", source: "none" };
}

export function urgencyForItem(ctx: PlanContext, pages: readonly string[]): number {
  if (!ctx.hasSearchConsole || pages.length === 0) return 0;
  let previous = 0;
  let current = 0;
  for (const url of uniqueStrings(pages)) {
    const identity = planKeyForUrl(ctx, url);
    if (!identity) continue;
    previous += ctx.pageStatsPrevious.get(identity)?.clicks ?? 0;
    current += ctx.pageStatsCurrent.get(identity)?.clicks ?? 0;
  }
  return Math.max(0, previous - current);
}

function findAttributionByUrl(ctx: PlanContext, url: string | null): StoryPageAttribution | undefined {
  if (!url) return undefined;
  const identity = planKeyForUrl(ctx, url);
  if (!identity) return undefined;
  return ctx.attributionByPageIdentity.get(identity);
}

function jobDemandMeasureValue(ctx: PlanContext, jobSlug: string): { value: number | null; baseline: PlanBaseline } {
  const queries = jobDemandQueries(ctx, jobSlug);
  if (ctx.hasSearchConsole) {
    const value = queries.length === 0
      ? null
      : queries.reduce((sum, query) => sum + (ctx.queryImpressions28.get(query) ?? 0), 0);
    return {
      value,
      baseline: { value, window: ctx.window28, source: "search_console:keyword" },
    };
  }
  const value = queries.length === 0 ? null : volumeSum(ctx, queries);
  return {
    value,
    baseline: {
      value,
      window: value === null ? null : ctx.volumeWindow,
      source: "keyword_volume",
    },
  };
}

function wrongAudienceShare(record: StoryPageAttribution): number {
  if (record.segments.length === 0) return 0;
  return Math.max(...record.segments.map((segment) => record.share[segment] ?? 0));
}

function offStoryClicks(ctx: PlanContext, record: StoryPageAttribution): number | null {
  if (!ctx.hasSearchConsole) return null;
  const identity = record.path || planKeyForUrl(ctx, record.url || record.path);
  return ctx.pageStatsCurrent.get(identity)?.clicks ?? 0;
}

function analyzeNextStep(
  ctx: PlanContext,
  graph: ResolvedLinkGraph
): Pick<HoleAnalysis, "failingByIdentity" | "failingGroupByIdentity" | "unknownByIdentity"> {
  const jobBySlug = new Map(ctx.jobMap.jobs.map((job) => [job.slug, job]));
  const failingByIdentity = new Map<string, StoryPageAttribution>();
  const failingGroupByIdentity = new Map<string, string | null>();
  const unknownByIdentity = new Map<string, StoryPageAttribution>();
  for (const record of ctx.attribution) {
    if (record.segments.length === 0 || record.role === "action") continue;
    const source = record.path || planKeyForUrl(ctx, record.url || record.path);
    if (!source) continue;
    // A direct contact link is the action step even though its destination is
    // not a crawled page.
    let hasNext = graph.contactSources.has(source);
    if (!hasNext) {
      for (const target of graph.linksBySource.get(source) ?? []) {
        const targetRecord = ctx.attributionByPageIdentity.get(target);
        if (!targetRecord) continue;
        if (roleRank(targetRecord.role) <= roleRank(record.role)) continue;
        if (!targetRecord.segments.some((segment) => record.segments.includes(segment))) continue;
        hasNext = true;
        break;
      }
    }
    // A stored next step counts even when the page's links are incomplete or
    // another target is outside the crawl.
    if (hasNext) continue;
    const status = linkEvidenceStatus(ctx, record, graph);
    if (status !== "complete") {
      unknownByIdentity.set(source, record);
      continue;
    }
    failingByIdentity.set(source, record);
    failingGroupByIdentity.set(source, record.job && jobBySlug.has(record.job) ? record.job : null);
  }
  return { failingByIdentity, failingGroupByIdentity, unknownByIdentity };
}

export function analyzeHoles(ctx: PlanContext): HoleAnalysis {
  const jobBySlug = new Map(ctx.jobMap.jobs.map((job) => [job.slug, job]));
  const graph = resolvedLinkGraph(ctx);
  const holes: HoleProposal[] = [];
  const crawlBaseline = (value: number | null): PlanBaseline => ({
    value,
    window: ctx.crawl.window,
    source: `crawl:${ctx.crawl.id}`,
  });
  const searchBaseline = (value: number | null, window: PlanBaseline["window"], source: string): PlanBaseline => ({
    value,
    window,
    source,
  });

  // not_ranking: group the job's not_ranking pages (action pages left out); a
  // not_ranking page with no job is its own item. Brand jobs get no item.
  const notRankingGroups = new Map<
    string,
    { targetType: "job" | "page"; jobSlug: string | null; url: string | null; records: StoryPageAttribution[] }
  >();
  for (const record of ctx.attribution) {
    if (record.status !== "not_ranking" || record.role === "action") continue;
    // A product/item detail page is measured by indexed + linked from its job
    // hub, not by whether it ranks; hubs, categories, services and content keep
    // the ranking measure below.
    if (record.pageType === "product") continue;
    if (record.job) {
      const job = jobBySlug.get(record.job);
      if (!job || job.topic.kind === "brand") continue;
      const key = `job:${record.job}`;
      const group = notRankingGroups.get(key) ?? { targetType: "job" as const, jobSlug: record.job, url: null, records: [] };
      group.records.push(record);
      notRankingGroups.set(key, group);
    } else {
      const key = `page:${record.url}`;
      const group = notRankingGroups.get(key) ?? { targetType: "page" as const, jobSlug: null, url: record.url, records: [] };
      group.records.push(record);
      notRankingGroups.set(key, group);
    }
  }
  for (const group of notRankingGroups.values()) {
    const pages = uniqueStrings(group.records.map((record) => record.url));
    if (pages.length === 0) continue;
    if (group.targetType === "job" && group.jobSlug) {
      const job = jobBySlug.get(group.jobSlug);
      if (!job) continue;
      const segment = jobSegmentKey(ctx, job) ?? pageSegmentKey(group.records[0]!);
      if (!segment) continue;
      const value = pages.length;
      holes.push({
        key: `not_ranking:job:${job.slug}`,
        hole: "not_ranking",
        segment,
        role: jobStageRole(job.stage),
        targetUrl: null,
        newPage: false,
        jobSlug: job.slug,
        pages,
        measure: "not_ranking_pages",
        value,
        baseline: crawlBaseline(value),
        doneWhen: "0 not-ranking pages (action pages excluded)",
      });
    } else if (group.url) {
      const record = group.records[0]!;
      const segment = pageSegmentKey(record);
      if (!segment) continue;
      const value = pages.length;
      holes.push({
        key: `not_ranking:${group.url}`,
        hole: "not_ranking",
        segment,
        role: record.role,
        targetUrl: group.url,
        newPage: false,
        jobSlug: null,
        pages,
        measure: "not_ranking_pages",
        value,
        baseline: crawlBaseline(value),
        doneWhen: "0 not-ranking pages (action pages excluded)",
      });
    }
  }

  // unlinked_product: a product/item detail page is healthy when it is
  // indexable (the attribution only contains indexable pages) and linked from
  // its job's own hub page. A product page the hub does not link to — or a
  // crawled product page that is not indexable — needs a path from the hub.
  const unlinkedProductGroups = new Map<string, { job: Job | null; url: string; pages: string[]; record?: StoryPageAttribution }>();
  const addUnlinkedProduct = (
    job: Job | null,
    url: string,
    pageKey: string,
    record?: StoryPageAttribution
  ) => {
    const key = job ? `job:${job.slug}` : `page:${pageKey || url}`;
    const group = unlinkedProductGroups.get(key) ?? { job, url, pages: [], record };
    if (!group.pages.includes(url)) group.pages.push(url);
    if (record && !group.record) group.record = record;
    unlinkedProductGroups.set(key, group);
  };
  const foldedPageJobs = foldPageJobVerdicts({
    pageJobs: ctx.jobMap.pageJobs ?? [],
    jobs: ctx.jobMap.jobs,
    localeCodes: ctx.localeCodes,
  });
  for (const record of ctx.attribution) {
    // An off_story, utility, excluded or unjudged page serves no segment; it is
    // never a product-to-hub path item, and its off_story item is the only one.
    if (record.segments.length === 0 || record.status === "off_story") continue;
    if (record.pageType !== "product") continue;
    const jobSlug = record.job ?? record.intentJobs[0] ?? null;
    const job = jobSlug ? jobBySlug.get(jobSlug) ?? null : null;
    if (!job?.page) continue;
    const hubKey = planKeyForUrl(ctx, job.page);
    if (!hubKey || hubKey === record.path) continue;
    if (graph.linksBySource.get(hubKey)?.has(record.path)) continue;
    addUnlinkedProduct(job, record.url, record.path, record);
  }
  for (const [pageKey, meta] of ctx.crawledPages ?? []) {
    if (meta.pageType !== "product" || meta.indexable) continue;
    let owner: Job | null = null;
    for (const job of ctx.jobMap.jobs) {
      if (job.page && planKeyForUrl(ctx, job.page) === pageKey) {
        owner = job;
        break;
      }
    }
    if (!owner) {
      const verdict = foldedPageJobs.get(pageKey);
      if (verdict?.job) owner = jobBySlug.get(verdict.job) ?? null;
    }
    if (!owner || owner.segments.length === 0) continue;
    addUnlinkedProduct(owner, meta.url, pageKey);
  }
  for (const group of unlinkedProductGroups.values()) {
    const pages = uniqueStrings(group.pages);
    if (pages.length === 0) continue;
    if (group.job) {
      const segment = jobSegmentKey(ctx, group.job) ?? (group.record ? pageSegmentKey(group.record) : null);
      if (!segment) continue;
      const value = pages.length;
      holes.push({
        key: `unlinked_product:job:${group.job.slug}`,
        hole: "unlinked_product",
        segment,
        role: jobStageRole(group.job.stage),
        targetUrl: null,
        newPage: false,
        jobSlug: group.job.slug,
        pages,
        measure: "unlinked_product_pages",
        value,
        baseline: crawlBaseline(value),
        doneWhen: "every product page is indexable and linked from its job hub",
      });
    } else if (group.record) {
      const segment = pageSegmentKey(group.record);
      if (!segment) continue;
      const value = pages.length;
      holes.push({
        key: `unlinked_product:${group.url}`,
        hole: "unlinked_product",
        segment,
        role: group.record.role,
        targetUrl: group.url,
        newPage: false,
        jobSlug: null,
        pages,
        measure: "unlinked_product_pages",
        value,
        baseline: crawlBaseline(value),
        doneWhen: "every product page is indexable and linked from its job hub",
      });
    }
  }

  // wrong_audience: one item per page, measured by its highest own-segment share.
  for (const record of ctx.attribution) {
    if (record.status !== "wrong_audience") continue;
    const segment = pageSegmentKey(record);
    if (!segment) continue;
    const value = wrongAudienceShare(record);
    holes.push({
      key: `wrong_audience:${record.url}`,
      hole: "wrong_audience",
      segment,
      role: record.role,
      targetUrl: record.url,
      newPage: false,
      jobSlug: null,
      pages: [record.url],
      measure: "wrong_audience_share",
      value,
      baseline: searchBaseline(value, ctx.window90, "search_console:keyword"),
      doneWhen: "page status is ranking",
    });
  }

  // off_story: every off_story page, outside the plan, measured by its clicks.
  for (const record of ctx.attribution) {
    if (record.status !== "off_story") continue;
    const value = offStoryClicks(ctx, record);
    holes.push({
      key: `off_story:${record.url}`,
      hole: "off_story",
      segment: null,
      role: record.role,
      targetUrl: record.url,
      newPage: false,
      jobSlug: null,
      pages: [record.url],
      measure: "off_story_clicks_28d",
      value,
      baseline: searchBaseline(value, ctx.hasSearchConsole ? ctx.window28 : null, "search_console:page"),
      doneWhen: "page status is not off_story or page is gone from the crawl",
    });
  }

  // missing_page job: a serves job with demand and a segment that no indexable
  // page answers. Brand jobs never get one (evidence skips brand searches).
  for (const job of ctx.jobMap.jobs) {
    if (job.topic.kind === "brand") continue;
    if (job.businessFit !== "serves") continue;
    const segment = jobSegmentKey(ctx, job);
    if (!segment) continue;
    const demandQueries = jobDemandQueries(ctx, job.slug);
    if (demandQueries.length === 0) continue;
    if (ctx.attribution.some((record) => record.intentJobs.includes(job.slug))) continue;
    const { value, baseline } = jobDemandMeasureValue(ctx, job.slug);
    holes.push({
      key: `missing_page:job:${job.slug}`,
      hole: "missing_page",
      segment,
      role: jobStageRole(job.stage),
      targetUrl: null,
      newPage: true,
      jobSlug: job.slug,
      pages: [],
      measure: "demand_query_impressions_28d",
      value,
      baseline,
      doneWhen: "an indexable page has the job in intentJobs",
    });
  }

  // missing_page segment: a segment with no indexable offer page serving it.
  for (const segment of ctx.segmentKeys) {
    const offerPages = ctx.attribution.filter(
      (record) => record.role === "offer" && record.segments.includes(segment)
    );
    if (offerPages.length > 0) continue;
    const value = 0;
    holes.push({
      key: `missing_page:segment:${segment}`,
      hole: "missing_page",
      segment,
      role: "offer",
      targetUrl: null,
      newPage: true,
      jobSlug: null,
      pages: [],
      measure: "segment_offer_pages",
      value,
      baseline: crawlBaseline(value),
      doneWhen: "at least 1 offer page serves the segment",
    });
  }

  // no_next_step: job groups (a page with no job is its own item) of pages with
  // segments and a role before action that link to no later-role page sharing a segment.
  const next = analyzeNextStep(ctx, graph);
  const nextJobGroups = new Map<string, StoryPageAttribution[]>();
  const nextPageGroups = new Map<string, StoryPageAttribution>();
  for (const record of next.failingByIdentity.values()) {
    const identity = record.path || planKeyForUrl(ctx, record.url || record.path);
    const group = next.failingGroupByIdentity.get(identity) ?? null;
    if (group) {
      const bucket = nextJobGroups.get(group) ?? [];
      bucket.push(record);
      nextJobGroups.set(group, bucket);
    } else {
      nextPageGroups.set(record.url, record);
    }
  }
  for (const [jobSlug, records] of nextJobGroups) {
    const job = jobBySlug.get(jobSlug);
    if (!job) continue;
    const pages = uniqueStrings(records.map((record) => record.url));
    if (pages.length === 0) continue;
    const segment = jobSegmentKey(ctx, job) ?? pageSegmentKey(records[0]!);
    if (!segment) continue;
    const value = pages.length;
    holes.push({
      key: `no_next_step:job:${job.slug}`,
      hole: "no_next_step",
      segment,
      role: jobStageRole(job.stage),
      targetUrl: null,
      newPage: false,
      jobSlug: job.slug,
      pages,
      measure: "no_next_step_pages",
      value,
      baseline: crawlBaseline(value),
      doneWhen: "0 pages with no next step",
    });
  }
  for (const record of nextPageGroups.values()) {
    const segment = pageSegmentKey(record);
    if (!segment) continue;
    const value = 1;
    holes.push({
      key: `no_next_step:${record.url}`,
      hole: "no_next_step",
      segment,
      role: record.role,
      targetUrl: record.url,
      newPage: false,
      jobSlug: null,
      pages: [record.url],
      measure: "no_next_step_pages",
      value,
      baseline: crawlBaseline(value),
      doneWhen: "0 pages with no next step",
    });
  }

  const holesByKey = new Map(holes.map((hole) => [hole.key, hole]));
  return { holes, holesByKey, ...next };
}

export function currentMeasureForItem(
  ctx: PlanContext,
  analysis: HoleAnalysis,
  item: PlanDemandItem
): number | null {
  const hole = item.hole ?? item.key.split(":")[0] ?? "";
  const rest = item.key.startsWith(`${hole}:`) ? item.key.slice(hole.length + 1) : "";
  const targetUrl =
    item.targetUrl ??
    (rest && !rest.startsWith("job:") && !rest.startsWith("segment:") ? rest : null);
  const jobSlug = item.jobSlug ?? (rest.startsWith("job:") ? rest.slice("job:".length) : null);
  const segmentKey = rest.startsWith("segment:") ? rest.slice("segment:".length) : null;
  const jobBySlug = new Map(ctx.jobMap.jobs.map((job) => [job.slug, job]));

  if (hole === "not_ranking") {
    if (jobSlug) {
      const job = jobBySlug.get(jobSlug);
      if (!job || job.topic.kind === "brand") return 0;
      return ctx.attribution.filter(
        (record) =>
          record.status === "not_ranking" &&
          record.role !== "action" &&
          record.pageType !== "product" &&
          record.job === jobSlug
      ).length;
    }
    const record = findAttributionByUrl(ctx, targetUrl);
    return record && record.status === "not_ranking" && record.role !== "action" && record.pageType !== "product" && !record.job
      ? 1
      : 0;
  }
  if (hole === "wrong_audience") {
    const record = findAttributionByUrl(ctx, targetUrl);
    return record ? wrongAudienceShare(record) : 0;
  }
  if (hole === "off_story") {
    const record = findAttributionByUrl(ctx, targetUrl);
    if (!record) return ctx.hasSearchConsole ? 0 : null;
    return offStoryClicks(ctx, record);
  }
  if (hole === "unlinked_product") {
    return analysis.holesByKey.get(item.key)?.pages.length ?? 0;
  }
  if (hole === "missing_page") {
    if (segmentKey) {
      return ctx.attribution.filter(
        (record) => record.role === "offer" && record.segments.includes(segmentKey)
      ).length;
    }
    if (jobSlug) {
      const job = jobBySlug.get(jobSlug);
      if (!job) return ctx.hasSearchConsole ? 0 : null;
      return jobDemandMeasureValue(ctx, jobSlug).value;
    }
    return null;
  }
  if (hole === "no_next_step") {
    if (jobSlug) {
      let count = 0;
      for (const identity of analysis.failingByIdentity.keys()) {
        if (analysis.failingGroupByIdentity.get(identity) === jobSlug) count += 1;
      }
      return count;
    }
    const identity = targetUrl ? planKeyForUrl(ctx, targetUrl) : "";
    if (!identity) return 0;
    return analysis.failingByIdentity.has(identity) &&
      analysis.failingGroupByIdentity.get(identity) === null
      ? 1
      : 0;
  }
  return null;
}

/**
 * A page's plain name for owner text: the crawl's H1, then its title, then its path.
 * The page's own data, never a rewritten slug.
 */
export function pageLabelForUrl(ctx: PlanContext, url: string | null | undefined): string {
  if (!url) return "";
  const identity = planKeyForUrl(ctx, url);
  const crawled = identity ? ctx.crawledPages?.get(identity) : undefined;
  if (crawled?.h1) return crawled.h1;
  if (crawled?.title) return crawled.title;
  const record = identity ? ctx.attributionByPageIdentity.get(identity) : undefined;
  return record?.path ?? (identity || url);
}

/**
 * Why one page is in a hole, in plain words, from the crawl's facts. For an
 * unlinked product page this is the distinction the owner needs: linked from
 * the hub vs not indexable (two different fixes, two different sentences).
 */
export function pageReasonForHole(
  ctx: PlanContext,
  hole: string | null | undefined,
  jobSlug: string | null | undefined,
  url: string
): string | null {
  if (hole !== "unlinked_product") return null;
  const identity = planKeyForUrl(ctx, url);
  const crawled = identity ? ctx.crawledPages?.get(identity) : undefined;
  if (crawled && crawled.indexable === false) return "not indexable";
  const job = jobSlug ? ctx.jobMap.jobs.find((entry) => entry.slug === jobSlug) : undefined;
  const hub = job?.page ? pageLabelForUrl(ctx, job.page) : null;
  return hub ? `not linked from your ${hub} page` : "not linked from its job page";
}

export function pageRefsForUrls(
  ctx: PlanContext,
  urls: readonly string[],
  options: { hole?: string | null; jobSlug?: string | null } = {}
): PlanPageRef[] {
  return uniqueStrings(urls).map((url) => {
    const identity = planKeyForUrl(ctx, url);
    const record = identity ? ctx.attributionByPageIdentity.get(identity) : undefined;
    const crawled = identity ? ctx.crawledPages?.get(identity) : undefined;
    const title = crawled?.h1 ?? crawled?.title ?? null;
    const reason =
      record && record.status === "off_story"
        ? record.reason
        : pageReasonForHole(ctx, options.hole, options.jobSlug ?? record?.job ?? null, url);
    return {
      url,
      path: record?.path ?? (identity || url),
      ...(record ? { role: record.role, status: record.status, job: record.job, pageType: record.pageType } : {}),
      ...(title ? { title } : {}),
      ...(reason ? { reason } : {}),
    };
  });
}

/** All jobs and page-level links needed to explain a hole; exported for tests. */
export type { JobMap };
