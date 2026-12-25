import type { PrismaClient } from "@prisma/client";

import { normalizeQuery } from "@/lib/funnel/cluster-resolver";
import { cleanQuery } from "@/lib/funnel/query-hygiene";
import { latestKeywordDate, readQueryPagePerformance } from "@/lib/funnel/gsc-performance";
import { performanceWindowEndingAt } from "@/lib/funnel/performance-window";
import {
  jobStageRole,
  pageTypeFromRules,
  storyMapPathKey,
  storyMapRuleMatches,
  type Job,
  type JobMap,
  type JobVerdict,
  type PageJobVerdict,
  type StoryMapPageType,
  type StoryMapRole,
} from "@/lib/research/job-map";

/**
 * The story attribution: which story segments each indexable page serves, why
 * its role and status, and the search evidence reported beside its intent.
 *
 * Intent comes from the settled job map: the jobs whose own page this is, plus
 * the page's page-job verdict. A page with no intent job takes its evidence
 * segments (the searchers placed it). Search Console is reported next to
 * intent, never merged into it: a page with no search demand still has the
 * segments of the job it is written to answer, so nothing with segments falls
 * outside the plan.
 *
 * Same rules every tenant. Constants live here in one place.
 */

/** The Search Console window for evidence. */
export const STORY_PAGE_WINDOW_DAYS = 90;
/** Judged non-brand impressions a page needs before its evidence counts. */
export const STORY_PAGE_MIN_JUDGED_IMPRESSIONS = 10;
/** Share of judged non-brand impressions a segment needs to be an evidence segment. */
export const STORY_PAGE_MIN_SEGMENT_SHARE = 0.25;

export type StoryPageBasis =
  | "intent"
  | "evidence"
  | "home"
  | "action"
  | "excluded"
  | "utility"
  | "no_job"
  | "unjudged";

export type StoryPageStatus =
  | "excluded"
  | "utility"
  | "off_story"
  | "not_ranking"
  | "ranking"
  | "wrong_audience"
  | "unjudged";

/** A non-blocking issue about a page's attribution coverage. */
export type StoryPageIssue = { title: string; reason: string };

export type StoryPageAttribution = {
  /** Normalized URL path, the record's identity inside one crawl. */
  path: string;
  url: string;
  pageType: StoryMapPageType;
  /** The one job the page is written to answer: verdict job, else a targeting job. */
  job: string | null;
  /** All jobs that give this page intent (page targets and the page-job verdict). */
  intentJobs: string[];
  /** Effective segments the page serves, highest-priority story order. */
  segments: string[];
  /** Segments from the page's intent jobs (every segment for home/action). */
  intentSegments: string[];
  /** Segments from judged non-brand search demand; reported beside intent. */
  evidenceSegments: string[];
  role: StoryMapRole;
  basis: StoryPageBasis;
  status: StoryPageStatus;
  /** An off_story page's job reason or no_job note (`no_job` only for a legacy carried verdict); an unjudged page says it has no verdict; other pages keep their job/verdict reason. */
  reason: string;
  /** All measured Search Console impressions on this page in the window. */
  impressions: number;
  /** Impressions from judged non-brand queries tied to a job (the evidence denominator). */
  judgedImpressions: number;
  /** Share of judged non-brand impressions per trusted story segment. */
  share: Record<string, number>;
};

export type StoryPageTrafficRow = {
  query: string;
  page: string;
  impressions: number;
};

export type AttributeStoryPagesInput = {
  jobMap: Pick<JobMap, "jobs" | "verdicts" | "pageTypeRules" | "excludePaths" | "pageJobs">;
  /** Trusted story segment keys, in priority order. */
  segmentKeys: readonly string[];
  /** Latest crawl's indexable pages. `canonical` folds a page to its declared canonical. */
  pages: readonly { url: string; path?: string; canonical?: string | null }[];
  /** Search Console query × page impressions for the window. */
  traffic: readonly StoryPageTrafficRow[];
  /** Locale codes whose leading path segment is a translation of the source page. */
  localeCodes?: readonly string[];
};

/** A leading locale segment such as /en, /es or /pt-br, for any supplied locale code. */
export function localeCodePrefixes(codes: readonly string[] | undefined): string[] {
  const out = new Set<string>();
  for (const raw of codes ?? []) {
    const code = raw.trim().toLowerCase();
    if (/^[a-z]{2}(?:-[a-z]{2})?$/.test(code)) out.add(code);
  }
  return [...out];
}

/** Strip a leading locale segment from a normalized path key, returning `/` for the locale home. */
export function foldLocalePath(path: string, localeCodes: readonly string[] | undefined): string {
  const prefixes = localeCodePrefixes(localeCodes);
  if (prefixes.length === 0 || !path || path === "/") return path;
  const match = /^\/([^/]+)(\/.*)?$/.exec(path);
  if (!match) return path;
  if (!prefixes.includes(match[1]!.toLowerCase())) return path;
  const rest = match[2] ?? "";
  return rest ? rest.replace(/\/+$/, "") || "/" : "/";
}

/**
 * One page-job verdict per folded plan path.
 *
 * A translation is the same page as its source, so two locale variants can
 * carry conflicting stored verdicts. A verdict that answers no story segment
 * (a null job, or a job with no story segment) is decisive: if any spelling of
 * the page was judged to serve no segment, the folded page serves none. That
 * keeps a no-segment verdict on a translation from becoming a plan page.
 * Otherwise the source path's verdict wins, then the lexicographically
 * first path; nothing depends on the order rows were written.
 */
export function foldPageJobVerdicts(input: {
  pageJobs: readonly PageJobVerdict[];
  jobs: readonly Job[];
  localeCodes: readonly string[] | undefined;
}): Map<string, PageJobVerdict> {
  const jobSegments = new Map(input.jobs.map((job) => [job.slug, job.segments ?? []]));
  const candidates = new Map<string, Array<{ rawPath: string; verdict: PageJobVerdict; serves: boolean }>>();
  for (const verdict of input.pageJobs) {
    const rawPath = storyMapPathKey(verdict.path);
    if (!rawPath) continue;
    const key = foldLocalePath(rawPath, input.localeCodes);
    if (!key) continue;
    const serves = Boolean(verdict.job && (jobSegments.get(verdict.job)?.length ?? 0) > 0);
    const bucket = candidates.get(key) ?? [];
    bucket.push({ rawPath, verdict, serves });
    candidates.set(key, bucket);
  }
  const chosen = new Map<string, PageJobVerdict>();
  for (const [key, list] of candidates) {
    const sorted = [...list].sort((left, right) => {
      const serves = Number(left.serves) - Number(right.serves);
      if (serves !== 0) return serves;
      const source = Number(right.rawPath === key) - Number(left.rawPath === key);
      if (source !== 0) return source;
      const path = left.rawPath.localeCompare(right.rawPath);
      if (path !== 0) return path;
      const job = (left.verdict.job ?? "").localeCompare(right.verdict.job ?? "");
      if (job !== 0) return job;
      return left.verdict.reason.localeCompare(right.verdict.reason);
    });
    if (sorted[0]) chosen.set(key, sorted[0].verdict);
  }
  return chosen;
}

function uniqueInOrder(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/**
 * Attribute every supplied indexable page.
 *
 * Intent jobs are the jobs whose `page` is this page plus the page's page-job
 * verdict. Their segments (in trusted story order) are the page's intent;
 * home and action pages serve every trusted segment ahead of utility and no_job
 * verdicts. A page with no intent job takes its evidence segments, so it still
 * has segments from the searchers.
 *
 * Evidence counts only impressions from judged non-brand queries whose verdict
 * ties them to a job (a demand verdict, or a context verdict with a job).
 * Noise, out_of_market, job-less context and unjudged queries are not in the
 * denominator; brand jobs are skipped entirely. A job without segments still
 * counts in the denominator as no segment. Evidence counts at 10+ judged
 * impressions; a segment counts at 25% or more of them.
 */
export function attributeStoryPages(input: AttributeStoryPagesInput): StoryPageAttribution[] {
  // Without an explicit locale list, a leading two-letter segment folds when the
  // source path exists in the same inventory (`/en/guide` + `/guide`). This is
  // the same fact the stored map records, derived only when no config exists.
  let effectiveLocaleCodes = localeCodePrefixes(input.localeCodes);
  if (effectiveLocaleCodes.length === 0) {
    const rawPaths = new Set(input.pages.map((page) => storyMapPathKey(page.url || page.path || "")));
    const auto = new Set<string>();
    for (const raw of rawPaths) {
      const match = /^\/([a-z]{2}(?:-[a-z]{2})?)(\/.*)?$/i.exec(raw);
      if (!match) continue;
      const prefix = match[1]!.toLowerCase();
      const rest = match[2] || "/";
      if (rawPaths.has(rest)) auto.add(prefix);
    }
    effectiveLocaleCodes = [...auto];
  }
  input = { ...input, localeCodes: effectiveLocaleCodes };
  const segmentKeys = uniqueInOrder(input.segmentKeys);
  const segmentOrder = new Map(segmentKeys.map((key, index) => [key, index]));
  const jobBySlug = new Map<string, Job>(input.jobMap.jobs.map((job) => [job.slug, job]));

  const verdictByQuery = new Map<string, JobVerdict>();
  for (const verdict of input.jobMap.verdicts) {
    const key = normalizeQuery(cleanQuery(verdict.query));
    if (key) verdictByQuery.set(key, verdict);
  }
  const pageJobByPath = foldPageJobVerdicts({
    pageJobs: input.jobMap.pageJobs ?? [],
    jobs: input.jobMap.jobs,
    localeCodes: input.localeCodes,
  });

  const targetJobsByPath = new Map<string, Job[]>();
  for (const job of input.jobMap.jobs) {
    if (!job.page) continue;
    const key = foldLocalePath(storyMapPathKey(job.page), input.localeCodes);
    if (!key) continue;
    const bucket = targetJobsByPath.get(key) ?? [];
    bucket.push(job);
    targetJobsByPath.set(key, bucket);
  }

  // Fold query variants, canonical targets and locale translations to one page
  // path before anything is counted. The source path is the preferred spelling.
  const canonicalByRawPath = new Map<string, string>();
  for (const page of input.pages) {
    const raw = storyMapPathKey(page.url || page.path || "");
    if (!raw || !page.canonical) continue;
    const target = storyMapPathKey(page.canonical);
    if (target && target !== raw) canonicalByRawPath.set(raw, target);
  }
  const resolvePath = (raw: string): string => {
    let current = raw;
    const seen = new Set<string>();
    for (let hop = 0; hop < 10; hop += 1) {
      if (seen.has(current)) break;
      seen.add(current);
      const next = canonicalByRawPath.get(current);
      if (!next) break;
      current = next;
    }
    return foldLocalePath(current, input.localeCodes);
  };
  const pathRemap = new Map<string, string>();
  const pageByPath = new Map<string, { url: string; rawPath: string; path: string; hasQuery: boolean }>();
  for (const page of input.pages) {
    const rawUrl = page.url || page.path || "";
    const rawPath = storyMapPathKey(rawUrl);
    if (!rawPath) continue;
    const path = resolvePath(rawPath);
    pathRemap.set(rawPath, path);
    const existing = pageByPath.get(path);
    const candidate = {
      url: rawUrl,
      rawPath,
      path,
      hasQuery: /[?#]/.test(rawUrl),
    };
    if (!existing) {
      pageByPath.set(path, candidate);
      continue;
    }
    const candidateIsSource = candidate.rawPath === path;
    const existingIsSource = existing.rawPath === path;
    if (candidateIsSource && !existingIsSource) pageByPath.set(path, candidate);
    else if (candidateIsSource === existingIsSource && existing.hasQuery && !candidate.hasQuery) {
      pageByPath.set(path, candidate);
    }
  }

  // Aggregate Search Console rows by page path and query. A page can be
  // recorded under more than one URL spelling (trailing slash, http/https).
  const trafficByPath = new Map<string, Map<string, { query: string; impressions: number }>>();
  for (const row of input.traffic) {
    if (!row.page || !row.query || !Number.isFinite(row.impressions) || row.impressions <= 0) continue;
    const rawPath = storyMapPathKey(row.page);
    if (!rawPath) continue;
    const path = pathRemap.get(rawPath) ?? resolvePath(rawPath);
    const query = normalizeQuery(cleanQuery(row.query));
    if (!path || !query) continue;
    const byQuery = trafficByPath.get(path) ?? new Map<string, { query: string; impressions: number }>();
    const current = byQuery.get(query);
    if (current) current.impressions += row.impressions;
    else byQuery.set(query, { query: row.query, impressions: row.impressions });
    trafficByPath.set(path, byQuery);
  }

  const records: StoryPageAttribution[] = [];
  for (const page of pageByPath.values()) {
    const url = page.url;
    const path = page.path;
    if (!path) continue;
    const pageType = pageTypeFromRules(path, input.jobMap.pageTypeRules);
    // A listing page is never a job's page or a page-job verdict target; it is
    // utility unless its own job-tied search evidence reaches the threshold.
    const targetJobs = pageType === "listing" ? [] : targetJobsByPath.get(path) ?? [];
    const pageJob = pageType === "listing" ? null : pageJobByPath.get(path) ?? null;
    const verdictJob = pageJob?.job ? jobBySlug.get(pageJob.job) ?? null : null;
    const intentJobs = [
      ...new Set([
        ...targetJobs.map((job) => job.slug),
        ...(verdictJob ? [verdictJob.slug] : []),
      ]),
    ];
    const hasIntentJob = targetJobs.length > 0 || verdictJob !== null;

    const evidenceIntentSet = new Set<string>();
    for (const job of [...targetJobs, ...(verdictJob ? [verdictJob] : [])]) {
      for (const segment of job.segments) {
        if (segmentOrder.has(segment)) evidenceIntentSet.add(segment);
      }
    }
    const intentSegments =
      pageType === "home" || pageType === "action"
        ? [...segmentKeys]
        : segmentKeys.filter((key) => evidenceIntentSet.has(key));

    let impressions = 0;
    let judgedImpressions = 0;
    const segmentImpressions = new Map<string, number>();
    const trafficRows = trafficByPath.get(path);
    if (trafficRows) {
      for (const row of trafficRows.values()) {
        impressions += row.impressions;
        const verdict = verdictByQuery.get(normalizeQuery(cleanQuery(row.query)));
        if (!verdict) continue;
        // Only a verdict that ties the query to a job enters the evidence
        // denominator: demand, or context carrying a job. Noise, out_of_market
        // and job-less context say nothing about the page's audience.
        if (verdict.verdict !== "demand" && verdict.verdict !== "context") continue;
        if (!verdict.job) continue;
        const job = jobBySlug.get(verdict.job);
        if (!job) continue;
        // A brand job's traffic is skipped entirely, including from the
        // denominator; it is not evidence for any story segment.
        if (job.topic.kind === "brand") continue;
        judgedImpressions += row.impressions;
        // A job without segments still counts as no segment in the denominator.
        for (const segment of job.segments) {
          if (!segmentOrder.has(segment)) continue;
          segmentImpressions.set(segment, (segmentImpressions.get(segment) ?? 0) + row.impressions);
        }
      }
    }

    const share: Record<string, number> = {};
    for (const key of segmentKeys) {
      const segmentImpressionsValue = segmentImpressions.get(key) ?? 0;
      const raw = judgedImpressions > 0 ? segmentImpressionsValue / judgedImpressions : 0;
      share[key] = Math.round(raw * 10_000) / 10_000;
    }

    const evidencePresent = judgedImpressions >= STORY_PAGE_MIN_JUDGED_IMPRESSIONS;
    const evidenceSegments = evidencePresent
      ? segmentKeys.filter((key) => {
          const segmentImpressionsValue = segmentImpressions.get(key) ?? 0;
          return segmentImpressionsValue > 0 && segmentImpressionsValue >= judgedImpressions * STORY_PAGE_MIN_SEGMENT_SHARE;
        })
      : [];
    let role: StoryMapRole;
    if (pageType === "action") role = "action";
    else if (targetJobs[0]) role = jobStageRole(targetJobs[0].stage);
    else if (verdictJob) role = jobStageRole(verdictJob.stage);
    else if (pageType === "product" || pageType === "category" || pageType === "service") role = "offer";
    else role = "entry";

    const excluded = (input.jobMap.excludePaths ?? []).some((rule) =>
      storyMapRuleMatches(rule.path, path)
    );
    const utility =
      pageJob !== null &&
      pageJob.job === null &&
      pageJob.reason.toLowerCase() === "utility" &&
      !evidencePresent;
    const stillNoJob =
      pageJob !== null &&
      pageJob.job === null &&
      pageJob.reason.toLowerCase() === "no_job" &&
      targetJobs.length === 0;
    const unjudged =
      !hasIntentJob &&
      pageJob === null &&
      pageType !== "listing" &&
      pageType !== "home" &&
      pageType !== "action";

    let basis: StoryPageBasis;
    let segments: string[];
    let status: StoryPageStatus;
    if (pageType === "action") {
      // The conversion step serves every segment even when the page-job call
      // judged the page utility or no_job, or an exclusion matched it.
      basis = "action";
      segments = [...segmentKeys];
    } else if (excluded) {
      basis = "excluded";
      segments = [];
    } else if (pageType === "home") {
      basis = "home";
      segments = [...segmentKeys];
    } else if (pageType === "listing") {
      if (evidencePresent) {
        basis = "evidence";
        segments = evidenceSegments;
      } else {
        basis = "utility";
        segments = [];
      }
    } else if (utility) {
      basis = "utility";
      segments = [];
    } else if (stillNoJob) {
      basis = "no_job";
      segments = [];
    } else if (hasIntentJob) {
      basis = "intent";
      segments = intentSegments;
    } else if (unjudged && evidenceSegments.length === 0) {
      // No job, page-job verdict or evidence segment: report the missing
      // verdict instead of inventing an off_story verdict with reason no_job.
      basis = "unjudged";
      segments = [];
    } else {
      basis = "evidence";
      segments = evidenceSegments;
    }

    if (basis === "excluded") status = "excluded";
    else if (basis === "utility") status = "utility";
    else if (basis === "no_job") status = "off_story";
    else if (basis === "unjudged") status = "unjudged";
    else if (segments.length === 0) status = "off_story";
    else if (!evidencePresent) status = "not_ranking";
    else if (evidenceSegments.some((segment) => segments.includes(segment))) status = "ranking";
    else status = "wrong_audience";

    const attributedJob = verdictJob ?? targetJobs[0] ?? null;
    const reason = status === "off_story"
      ? basis === "no_job"
        ? pageJob?.note?.trim() || "no_job"
        : attributedJob?.reason || "no_job"
      : status === "unjudged"
        ? "No job or page-job verdict for this page yet."
        : attributedJob?.reason ?? pageJob?.reason ?? "";

    records.push({
      path,
      url,
      pageType,
      job: attributedJob?.slug ?? null,
      intentJobs,
      segments,
      intentSegments,
      evidenceSegments,
      role,
      basis,
      status,
      reason,
      impressions,
      judgedImpressions,
      share,
    });
  }
  return records;
}

/**
 * List indexable pages that have neither a job (`jobs[].page`) nor a page-job
 * verdict. Home, action, listing and excluded pages have their own attribution
 * rule and need no verdict. These pages are reported with their path as
 * non-blocking run issues; attribution never invents an off_story for them.
 */
export function storyPageVerdictIssues(input: {
  jobMap: Pick<JobMap, "jobs" | "pageTypeRules" | "excludePaths" | "pageJobs">;
  pages: readonly { url?: string; path?: string }[];
}): StoryPageIssue[] {
  const pageJobKeys = new Set(
    (input.jobMap.pageJobs ?? []).map((verdict) => storyMapPathKey(verdict.path)).filter(Boolean)
  );
  const jobPageKeys = new Set(
    input.jobMap.jobs.flatMap((job) => (job.page ? [storyMapPathKey(job.page)] : [])).filter(Boolean)
  );
  const issues: StoryPageIssue[] = [];
  const seen = new Set<string>();
  for (const page of input.pages) {
    const path = storyMapPathKey(page.url || page.path || "");
    if (!path || seen.has(path)) continue;
    seen.add(path);
    const pageType = pageTypeFromRules(path, input.jobMap.pageTypeRules ?? []);
    if (pageType === "home" || pageType === "action" || pageType === "listing") continue;
    if ((input.jobMap.excludePaths ?? []).some((rule) => storyMapRuleMatches(rule.path, path))) continue;
    if (jobPageKeys.has(path) || pageJobKeys.has(path)) continue;
    issues.push({
      title: path,
      reason: "page has no job and no page-job verdict",
    });
  }
  return issues;
}

/** Load the Search Console query × page impressions for the 90-day window. */
export type StoryPageTrafficDb = Pick<PrismaClient, "$queryRaw" | "keyword" | "page">;

export async function loadStoryPageTraffic(
  db: StoryPageTrafficDb,
  siteId: string,
  days = STORY_PAGE_WINDOW_DAYS
): Promise<StoryPageTrafficRow[]> {
  const latest = await latestKeywordDate(db, siteId);
  if (!latest) return [];
  const window = performanceWindowEndingAt(latest, days);
  const rows = await readQueryPagePerformance(db, siteId, window);
  return rows.flatMap((row) =>
    row.query && row.url
      ? [{ query: row.query, page: row.url, impressions: row.impressions }]
      : []
  );
}
