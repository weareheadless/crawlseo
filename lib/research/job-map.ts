
import type { PrismaClient } from "@prisma/client";

import { chatJson, type ChatUsage } from "@/lib/ai/chat";
import { contentWriterConfig } from "@/lib/ai-seo/writer";
import { normalizeQuery } from "@/lib/funnel/cluster-resolver";

/**
 * The job map: what the searcher is trying to do, before any topic is named.
 *
 * A topic is a roll-up of one job. The model names the job, its market, its
 * language and whether the business can serve it, and assigns every measured
 * query to a job or to a not-served bucket. The code checks the contract and
 * the arithmetic; it never decides what the job is.
 */

export type JobStage = "research" | "compare" | "buy" | "after_sale";
export type JobMarketScope = "local" | "national" | "international";
export type JobFit = "serves" | "does_not_serve" | "unknown";
export type QueryVerdict = "demand" | "context" | "noise" | "out_of_market";
export type JobKind = "brand" | "market";
export type JobIntent = "informational" | "commercial" | "transactional" | "local" | "mixed";
export type JobRelevance = "high" | "medium" | "low";
export type JobCoverageKind = "service" | "product" | "content" | "local" | "brand" | "business" | "mixed";
export type StoryMapRole = "entry" | "guide" | "offer" | "action";

export const STORY_MAP_ROLES: StoryMapRole[] = ["entry", "guide", "offer", "action"];

/** The one role vocabulary for how close a page or job sits to the sale. */
export function jobStageRole(stage: JobStage): StoryMapRole {
  if (stage === "compare") return "guide";
  if (stage === "buy") return "offer";
  return "entry";
}

export type StoryMapExclusion = {
  /** Exact path, path prefix ending in `/`, or glob containing `*`. */
  path: string;
  reason: string;
};

export type JobMapIssue = { title: string; reason: string };

/** A retirement named by the model, moving one job's demand into its successor. */
export type JobRetirementRequest = { slug: string; successor: string; reason: string | null };

/** A settled retirement with the demand code moved from the retired job to its successor. */
export type JobRetirement = {
  slug: string;
  successor: string;
  queries: string[];
  verdicts: string[];
  reason: string | null;
};

/**
 * A retirement kept on the saved job map across cycles: which job retired into
 * which successor, and when. A later retirement of the successor appends a new
 * record, so the chain resolves to the job that exists now.
 */
export type JobRetirementRecord = {
  slug: string;
  successor: string;
  retiredAt: string;
  reason: string | null;
};

/** A non-fatal record of a page claim settled by code after the one correction. */
export type JobPageSettlement = {
  path: string;
  kept: string;
  dropped: string[];
};

/** Provider usage for one story-map call, beside the documented output ceiling sent. */
export type StoryMapCallUsage = ChatUsage & { maxOutputTokens: number | null };

/**
 * A page's page-job verdict: the one job whose searches the page is written to
 * answer, or null with reason `utility` or `no_job`. Stored with the job map
 * and carried while the page's path, title and job still exist.
 */
export type PageJobVerdict = {
  path: string;
  title: string;
  job: string | null;
  /** `utility` or `no_job` when job is null; a short reason otherwise. */
  reason: string;
  /** Why a null job was left: what kind of utility page, or who searches and why no job covers it. */
  note?: string;
  judgedAt?: string;
};

export type StoryMapPageType = "home" | "service" | "category" | "product" | "blog" | "listing" | "other" | "action";

export type StoryMapPageTypeRule = {
  type: StoryMapPageType;
  pattern: string;
};

/**
 * The topic this job rolls up. It is decided in the same call as the job, so
 * the topic map is a projection and there is no second semantic pass.
 */
export type JobTopic = {
  name: string;
  kind: JobKind;
  intent: JobIntent;
  relevance: JobRelevance;
  coverageKind: JobCoverageKind;
  offerKey: string;
  /** The forms buyers search, in their language. */
  needTerms: string[];
  /** Phrases that signal local intent without naming a place ("near me"). */
  localIntent: string[];
  actionHint: string;
};

export type Job = {
  slug: string;
  /** Buyer language: "I want to ..." */
  statement: string;
  who: string;
  stage: JobStage;
  language: string;
  market: { scope: JobMarketScope; places: string[] };
  businessFit: JobFit;
  /** The topic projection, decided with the job. */
  topic: JobTopic;
  /** Measured queries that express this job; empty when it is grounded only in a supplied offer or page. */
  queries: string[];
  /** The page that does the job, or null when none exists. */
  page: string | null;
  /** The trusted story segment keys this job serves, highest-priority first. Empty when none. */
  segments: string[];
  reason: string;
};

export type JobVerdict = {
  query: string;
  verdict: QueryVerdict;
  /** The job slug for a `demand` verdict; null otherwise. */
  job: string | null;
  reason: string;
  /**
   * When the model last judged this query. Verdicts are carried across cycles,
   * so coverage accumulates; the oldest verdicts are the ones re-validated when
   * the unjudged pool is smaller than the tranche.
   */
  judgedAt?: string;
};

export type JobMap = {
  version: 1;
  proposedBy: "ai" | "human";
  model: string | null;
  generatedAt: string;
  jobs: Job[];
  verdicts: JobVerdict[];
  summary: string | null;
  /** Site-level config, decided in the same call as the jobs. */
  pageTypeRules: StoryMapPageTypeRule[];
  /** Pages excluded from story attribution, each with a reason. */
  excludePaths: StoryMapExclusion[];
  /** One page-job verdict per judged indexable page (not job-owned pages). */
  pageJobs: PageJobVerdict[];
  /** Retired jobs kept across cycles: slug, successor and when it happened. */
  retirements: JobRetirementRecord[];
  newsQueries: string[];
  counts: {
    /** Unique measured queries in the window. */
    queries: number;
    /** Queries in this cycle's tranche that the model saw. */
    sent: number;
    /** Sent queries that received a verdict. */
    assigned: number;
    /** Sent queries with no verdict. */
    unassigned: number;
    /** Queries outside the tranche, deferred to a later cycle. */
    deferred: number;
    /** Queries in the window with a verdict, carried or judged this cycle. */
    judged: number;
    /** Verdicts carried from previous cycles without asking the model again. */
    carried: number;
  };
};

export type QueryLandingPage = { path: string; title: string };

export type JobMapInput = {
  domain: string;
  language: string;
  country: string | null;
  market?: string | null;
  audienceMarket?: string | null;
  audienceCountry?: string | null;
  audienceCountries?: string[];
  audienceLanguages?: string[];
  business: {
    name: string | null;
    services: string[];
    location: string | null;
    serviceArea: string[];
    audience: string | null;
    audienceMotivations?: string[];
    differentiators: string[];
    concerns: string[];
  };
  offers: Array<{ offer: string; scope: string; markets?: string[] }>;
  pages: Array<{ url?: string; path: string; title: string; h1: string; wordCount: number; description?: string }>;
  queries: Array<{ query: string; impressions: number; volume: number | null }>;
  /** Search Console's top landing page per normalized query, for the verdict call. */
  queryLandingPages?: Record<string, QueryLandingPage>;
  /** The trusted owner-accepted story, when one exists. */
  story?: {
    segments: Array<{ key: string; name: string; desire?: string; externalProblem?: string }>;
  } | null;
  /** The previous job map, so a pass revises instead of re-inventing. */
  previous?: JobMap | null;
};

export type JobMapDb = Pick<PrismaClient, "siteProfile">;

const STAGES: JobStage[] = ["research", "compare", "buy", "after_sale"];
const SCOPES: JobMarketScope[] = ["local", "national", "international"];
const FITS: JobFit[] = ["serves", "does_not_serve", "unknown"];
const VERDICTS: QueryVerdict[] = ["demand", "context", "noise", "out_of_market"];
const KINDS: JobKind[] = ["brand", "market"];
const INTENTS: JobIntent[] = ["informational", "commercial", "transactional", "local", "mixed"];
const RELEVANCES: JobRelevance[] = ["high", "medium", "low"];
const COVERAGE_KINDS: JobCoverageKind[] = ["service", "product", "content", "local", "brand", "business", "mixed"];
const PAGE_TYPES = ["home", "service", "category", "product", "blog", "listing", "other", "action"] as const;

/**
 * How many queries one job-map call sends. This is the cycle's tranche, not a
 * sample of a complete map: the highest-demand queries are processed now and
 * the rest are deferred, counted and left for a later cycle. A thousand
 * keywords are not a completeness target.
 */
export const JOB_SAMPLE_LIMIT = 250;

/** A query sample that includes the high-volume queries, not only the visible ones. */
export function sampleForJobs(
  queries: Array<{ query: string; impressions: number; volume: number | null }>,
  limit = JOB_SAMPLE_LIMIT
): Array<{ query: string; impressions: number; volume: number | null }> {
  if (queries.length <= limit) return [...queries];
  const byImpressions = [...queries].sort((a, b) => b.impressions - a.impressions);
  const byVolume = [...queries].sort((a, b) => (b.volume ?? 0) - (a.volume ?? 0));
  const picked = new Map<string, { query: string; impressions: number; volume: number | null }>();
  // Reserve at least one slot for the high-volume tail, which is often the
  // part with zero impressions and the part that inflates a demand number.
  const impressionShare = Math.max(0, Math.min(limit - 1, Math.ceil(limit * 0.6)));
  for (const row of byImpressions.slice(0, impressionShare)) picked.set(row.query, row);
  for (const row of byVolume) {
    if (picked.size >= limit) break;
    picked.set(row.query, row);
  }
  return [...picked.values()];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function stringList(value: unknown, limit: number): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0).map((entry) => entry.trim()))].slice(0, limit)
    : [];
}

function slugify(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function pathKey(path: string): string {
  return path.trim().replace(/%[0-9a-f]{2}/gi, (match) => match.toUpperCase());
}

/** A supplied page reference compared as an origin-free path + query, case/escape-normalized. */
function pageReferenceKey(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  let pathPart = trimmed;
  let search = "";
  try {
    if (/^https?:\/\//i.test(trimmed)) {
      const parsed = new URL(trimmed);
      pathPart = parsed.pathname || "/";
      search = parsed.search || "";
    } else {
      const query = trimmed.indexOf("?");
      if (query !== -1) {
        pathPart = trimmed.slice(0, query);
        search = trimmed.slice(query);
      }
    }
  } catch {
    pathPart = trimmed;
  }
  if (!pathPart.startsWith("/")) pathPart = `/${pathPart}`;
  pathPart = pathPart.replace(/\/+$/, "") || "/";
  try {
    pathPart = decodeURIComponent(pathPart).toLowerCase();
  } catch {
    pathPart = pathPart.toLowerCase();
  }
  return `${pathPart}${search}`;
}

/** Normalized URL path used to compare a map entry, a crawl page and a card target. */
export function storyMapPathKey(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  let path = trimmed;
  try {
    if (/^https?:\/\//i.test(trimmed)) path = new URL(trimmed).pathname || "/";
  } catch {
    path = trimmed;
  }
  path = path.split(/[?#]/)[0] || "/";
  if (!path.startsWith("/")) path = `/${path}`;
  path = path.length > 1 ? path.replace(/\/+$/, "") : path;
  try {
    return decodeURIComponent(path).toLowerCase();
  } catch {
    return path.toLowerCase();
  }
}

/**
 * The page each query lands on most in Search Console traffic, keyed by
 * normalized query. A title comes from the site's page inventory; the path is
 * the fact the verdict batch shows beside the query.
 */
export function buildQueryLandingPages(
  rows: readonly { query: string; page: string; impressions: number }[],
  pages: readonly { url?: string; path: string; title: string }[]
): Record<string, QueryLandingPage> {
  const titleByPath = new Map<string, string>();
  for (const page of pages) {
    const key = storyMapPathKey(page.path || page.url || "");
    if (key && !titleByPath.has(key)) titleByPath.set(key, page.title ?? "");
  }
  const byQuery = new Map<string, Map<string, { path: string; title: string; impressions: number }>>();
  for (const row of rows) {
    if (!row.query || !row.page || !Number.isFinite(row.impressions) || row.impressions <= 0) continue;
    const queryKey = normalizeQuery(row.query);
    const path = storyMapPathKey(row.page);
    if (!queryKey || !path) continue;
    const byPath = byQuery.get(queryKey) ?? new Map<string, { path: string; title: string; impressions: number }>();
    const existing = byPath.get(path);
    if (existing) existing.impressions += row.impressions;
    else byPath.set(path, { path, title: titleByPath.get(path) ?? "", impressions: row.impressions });
    byQuery.set(queryKey, byPath);
  }
  const out: Record<string, QueryLandingPage> = {};
  for (const [queryKey, byPath] of byQuery) {
    const top = [...byPath.values()].sort(
      (left, right) => right.impressions - left.impressions || left.path.localeCompare(right.path)
    )[0];
    if (top) out[queryKey] = { path: top.path, title: top.title };
  }
  return out;
}

const UNDECIDED_SEGMENTS = Symbol("undecidedSegments");
const JOB_CONTRACT_ISSUES = Symbol("jobContractIssues");

/**
 * Whether a stored job has segments this code decided: a non-empty list, or an
 * explicit [] with its reason. A legacy stored map without a segments array
 * carries no decision even when its reason is non-empty.
 */
export function hasDecidedSegments(job: Job): boolean {
  if ((job as unknown as Record<symbol, boolean>)[UNDECIDED_SEGMENTS]) return false;
  return job.segments.length > 0 || job.reason.trim().length > 0;
}

/** Whether a job voices every segment of the trusted story. */
function voicesEveryStorySegment(
  job: Pick<Job, "segments" | "topic">,
  storySegments: ReadonlyArray<{ key: string }>
): boolean {
  if (storySegments.length === 0 || job.topic?.kind !== "brand") return false;
  const segments = Array.isArray(job.segments) ? job.segments : [];
  const keys = new Set(storySegments.map((segment) => segment.key));
  if (keys.size === 0) return false;
  return [...keys].every((key) => segments.includes(key));
}

function copyAttachedJobIssues(from: Job, to: Job): Job {
  const attached = (from as unknown as Record<symbol, JobMapIssue[] | undefined>)[JOB_CONTRACT_ISSUES];
  if (Array.isArray(attached)) {
    Object.defineProperty(to, JOB_CONTRACT_ISSUES, {
      value: attached,
      enumerable: false,
    });
  }
  return to;
}

/**
 * The site's page type for a URL path, from the job map's pageTypeRules.
 * "/" is always home; a rule pattern is a URL prefix or glob; an unclassified
 * path is other. "action" is a page where the call to action completes.
 */
export function pageTypeFromRules(
  path: string,
  rules: readonly StoryMapPageTypeRule[] = []
): StoryMapPageType {
  if (path === "/") return "home";
  const pathKey = normalizeRuleMatch(path);
  const exactPath = pathKey.length > 1 ? pathKey.replace(/\/+$/, "") : pathKey;
  let best: { type: StoryMapPageType; specificity: number } | null = null;
  for (const rule of rules) {
    if (!rule.pattern || rule.pattern === "/") continue;
    const pattern = normalizeRuleMatch(rule.pattern);
    if (!pattern) continue;
    const glob = pattern.includes("*");
    const matched = glob
      ? storyMapRuleMatches(pattern, pathKey)
      : rule.type === "listing"
        ? exactPath === (pattern.length > 1 ? pattern.replace(/\/+$/, "") : pattern)
        : pathKey.startsWith(pattern);
    if (!matched) continue;
    // A more specific prefix or glob wins over a broad prefix such as "/es".
    const specificity = glob ? pattern.replace(/\*/g, "").length : pattern.length;
    if (!best || specificity > best.specificity) best = { type: rule.type, specificity };
  }
  return best?.type ?? "other";
}

function listingPageClaimWarning(slug: string, page: string): JobMapIssue {
  return {
    title: `job ${slug}`,
    reason: `page ${page} is a listing page; a listing page is never a job's page, so the page claim was dropped`,
  };
}

/**
 * Drop every settled job's page claim that resolves to a listing page under
 * the map's final rules. Parsing handles proposed jobs; this sweep also catches
 * restored carried jobs and stored jobs that bypassed a parse.
 */
export function sweepListingJobPages(
  map: Pick<JobMap, "jobs" | "pageTypeRules">
): { jobs: Job[]; warnings: JobMapIssue[] } {
  const warnings: JobMapIssue[] = [];
  const jobs = map.jobs.map((job) => {
    if (!job.page) return job;
    const path = storyMapPathKey(job.page);
    if (!path || pageTypeFromRules(path, map.pageTypeRules) !== "listing") return job;
    warnings.push(listingPageClaimWarning(job.slug, job.page));
    const updated = copyAttachedJobIssues(job, { ...job, page: null });
    return updated;
  });
  return { jobs: warnings.length > 0 ? jobs : map.jobs, warnings };
}

/** Two jobs may share a page only when one is the brand job and the page is the home page. */
function pageClaimGroupIsAllowed(group: readonly Job[], path: string): boolean {
  if (group.length <= 1) return true;
  return group.length === 2 && path === "/" && group.filter((job) => job.topic.kind === "brand").length === 1;
}

function jobPageClaimGroups(
  jobs: readonly Job[],
  pageTypeRules: readonly StoryMapPageTypeRule[]
): Array<{ path: string; jobs: Job[] }> {
  const groups = new Map<string, Job[]>();
  for (const job of jobs) {
    if (!job.page) continue;
    const path = storyMapPathKey(job.page);
    if (!path) continue;
    if (pageTypeFromRules(path, pageTypeRules) === "listing") continue;
    const group = groups.get(path) ?? [];
    group.push(job);
    groups.set(path, group);
  }
  return [...groups.entries()]
    .filter(([path, group]) => !pageClaimGroupIsAllowed(group, path))
    .map(([path, jobs]) => ({ path, jobs }));
}

function pageConflictIssue(path: string, jobs: readonly Job[]): JobMapIssue {
  return {
    title: `page ${path}`,
    reason: `page ${path} is named by more than one job (${jobs.map((job) => job.slug).join(", ")}); one page answers one job`,
  };
}

/**
 * Finds every page still named by two jobs after the one correction. Brand
 * sharing is allowed only with the home page; two non-brand jobs never share
 * a page. This is a whole-map check and triggers the correction contract.
 */
export function jobPageConflictIssues(
  jobs: readonly Job[],
  pageTypeRules: readonly StoryMapPageTypeRule[] = []
): JobMapIssue[] {
  return jobPageClaimGroups(jobs, pageTypeRules).map(({ path, jobs: group }) => pageConflictIssue(path, group));
}

/**
 * Settles a remaining page conflict without another model call. The page stays
 * with the job that already answered it: first the stored page-job verdict for
 * that path, then the single stored job page claim, then the first job in the
 * merged list. Every other job keeps its demand and gets page null.
 */
export function settleJobPageClaims(input: {
  jobs: readonly Job[];
  pageTypeRules: readonly StoryMapPageTypeRule[];
  previous?: JobMap | null;
  previousPageJobs?: JobMap["pageJobs"];
}): { jobs: Job[]; warnings: JobMapIssue[]; settlements: JobPageSettlement[] } {
  const conflicts = jobPageClaimGroups(input.jobs, input.pageTypeRules);
  if (conflicts.length === 0) return { jobs: [...input.jobs], warnings: [], settlements: [] };
  const losersByPath = new Map<string, { kept: string; dropped: string[] }>();
  const warnings: JobMapIssue[] = [];
  const settlements: JobPageSettlement[] = [];
  for (const { path, jobs: group } of conflicts) {
    const candidateSlugs = new Set(group.map((job) => job.slug));
    const priorVerdict = (input.previousPageJobs ?? []).find((verdict) => {
      if (!verdict.job || storyMapPathKey(verdict.path) !== path) return false;
      return candidateSlugs.has(verdict.job);
    });
    const priorJobPage = input.previous?.jobs.filter(
      (job) => job.page && storyMapPathKey(job.page) === path && candidateSlugs.has(job.slug)
    ) ?? [];
    const kept =
      (priorVerdict?.job && group.find((job) => job.slug === priorVerdict.job)) ||
      (priorJobPage.length === 1 ? group.find((job) => job.slug === priorJobPage[0]?.slug) : undefined) ||
      group[0];
    if (!kept) continue;
    const dropped = group.filter((job) => job.slug !== kept.slug).map((job) => job.slug);
    losersByPath.set(path, { kept: kept.slug, dropped });
    settlements.push({ path, kept: kept.slug, dropped });
    warnings.push({
      title: `page ${path}`,
      reason: `page ${path} was named by jobs ${group.map((job) => job.slug).join(", ")}; kept the page on job ${kept.slug} and dropped the page claim from ${dropped.map((slug) => `job ${slug}`).join(", ")}`,
    });
  }
  const jobs = input.jobs.map((job) => {
    if (!job.page) return job;
    const path = storyMapPathKey(job.page);
    const settled = losersByPath.get(path);
    if (!settled || settled.kept === job.slug) return job;
    return copyAttachedJobIssues(job, { ...job, page: null });
  });
  return { jobs, warnings, settlements };
}

/**
 * Parses the model's named retirements. A retirement names the stored or
 * current job being merged into its successor; code moves the demand.
 */
function parseJobRetirements(record: Record<string, unknown>): {
  retirements: JobRetirementRequest[];
  issues: JobMapIssue[];
} {
  const retirements: JobRetirementRequest[] = [];
  const issues: JobMapIssue[] = [];
  for (const raw of Array.isArray(record.retirements) ? record.retirements : []) {
    const row = asRecord(raw);
    const slug = text(row.slug);
    const successor = text(row.successor);
    const reason = text(row.reason);
    if (!slug || !successor) {
      issues.push({
        title: "job retirement",
        reason: "a retirement needs the retired job slug and its successor job slug",
      });
      continue;
    }
    if (slug === successor) {
      issues.push({ title: `job retirement ${slug}`, reason: "a job cannot retire into itself" });
      continue;
    }
    retirements.push({ slug, successor, reason: reason ? reason.slice(0, 300) : null });
  }
  return { retirements, issues };
}

/**
 * Applies named retirements to a merged job list: removes the retired jobs,
 * moves their queries into their terminal successor, and returns the successor
 * map so carried verdicts can be re-pointed to a job that exists.
 */
export function applyJobRetirements(input: {
  jobs: readonly Job[];
  requests: readonly JobRetirementRequest[];
  previous?: Pick<JobMap, "jobs"> | null;
}): {
  jobs: Job[];
  retirements: Array<Pick<JobRetirement, "slug" | "successor" | "queries" | "reason">>;
  successorBySlug: Map<string, string>;
  issues: JobMapIssue[];
} {
  const issues: JobMapIssue[] = [];
  const bySlug = new Map(input.jobs.map((job) => [job.slug, job]));
  const previousBySlug = new Map((input.previous?.jobs ?? []).map((job) => [job.slug, job]));
  const requested = new Map<string, JobRetirementRequest>();
  for (const request of input.requests) {
    const existing = requested.get(request.slug);
    if (existing && existing.successor !== request.successor) {
      issues.push({
        title: `job retirement ${request.slug}`,
        reason: `retirement names conflicting successors "${existing.successor}" and "${request.successor}"`,
      });
      continue;
    }
    if (!existing) requested.set(request.slug, request);
  }
  for (const slug of [...requested.keys()]) {
    if (!bySlug.has(slug) && !previousBySlug.has(slug)) {
      issues.push({
        title: `job retirement ${slug}`,
        reason: `retired job "${slug}" is not in the map or the stored map`,
      });
      requested.delete(slug);
    }
  }
  // Resolve successor chains and drop entries whose terminal successor is missing or cyclic.
  const invalid = new Set<string>();
  const resolved = new Map<string, string>();
  const visit = (slug: string): string | null => {
    if (invalid.has(slug)) return null;
    const seen: string[] = [];
    let current = slug;
    while (requested.has(current)) {
      if (seen.includes(current)) return null;
      seen.push(current);
      current = requested.get(current)!.successor;
    }
    return bySlug.has(current) ? current : null;
  };
  for (const slug of requested.keys()) {
    const terminal = visit(slug);
    if (!terminal) {
      invalid.add(slug);
      issues.push({
        title: `job retirement ${slug}`,
        reason: `successor chain from "${slug}" does not end at a job in the map`,
      });
      continue;
    }
    resolved.set(slug, terminal);
  }
  // An invalid intermediate slug invalidates any chain that passed through it.
  for (let changed = true; changed; ) {
    changed = false;
    for (const slug of [...requested.keys()]) {
      if (invalid.has(slug)) continue;
      const terminal = visit(slug);
      if (!terminal) {
        invalid.add(slug);
        issues.push({
          title: `job retirement ${slug}`,
          reason: `successor chain from "${slug}" does not end at a job in the map`,
        });
        changed = true;
      }
    }
  }
  for (const slug of invalid) {
    requested.delete(slug);
    resolved.delete(slug);
  }
  const validRequests = [...requested.values()];
  const successorBySlug = new Map<string, string>();
  const queriesBySuccessor = new Map<string, string[]>();
  const retirements: Array<Pick<JobRetirement, "slug" | "successor" | "queries" | "reason">> = [];
  for (const request of validRequests) {
    const terminal = resolved.get(request.slug);
    if (!terminal) continue;
    successorBySlug.set(request.slug, terminal);
    const current = bySlug.get(request.slug);
    const stored = previousBySlug.get(request.slug);
    const queries = [
      ...new Set([
        ...(current?.queries ?? []),
        ...(stored?.queries ?? []),
      ]),
    ];
    const existing = queriesBySuccessor.get(terminal) ?? [];
    for (const query of queries) if (!existing.includes(query)) existing.push(query);
    queriesBySuccessor.set(terminal, existing);
    retirements.push({
      slug: request.slug,
      successor: terminal,
      queries,
      reason: request.reason,
    });
  }
  const retiredSlugs = new Set(successorBySlug.keys());
  const jobs = input.jobs
    .filter((job) => !retiredSlugs.has(job.slug))
    .map((job) => {
      const moved = queriesBySuccessor.get(job.slug);
      if (!moved || moved.length === 0) return job;
      const merged = [...job.queries];
      for (const query of moved) if (!merged.includes(query)) merged.push(query);
      return copyAttachedJobIssues(job, { ...job, queries: merged });
    });
  return { jobs, retirements, successorBySlug, issues };
}

/**
 * Keep earlier retirements and record this cycle's additions with their time.
 * A duplicate slug with the same successor keeps its first retirement time.
 */
export function mergeJobRetirementHistory(
  previous: readonly JobRetirementRecord[] | null | undefined,
  additions: readonly Pick<JobRetirement, "slug" | "successor" | "reason">[],
  retiredAt: string
): JobRetirementRecord[] {
  const bySlug = new Map<string, JobRetirementRecord>();
  for (const record of previous ?? []) {
    if (!record || !record.slug || !record.successor || record.slug === record.successor) continue;
    bySlug.set(record.slug, {
      slug: record.slug,
      successor: record.successor,
      retiredAt: record.retiredAt,
      reason: record.reason ?? null,
    });
  }
  for (const addition of additions) {
    if (!addition.slug || !addition.successor || addition.slug === addition.successor) continue;
    const existing = bySlug.get(addition.slug);
    if (existing && existing.successor === addition.successor) continue;
    bySlug.set(addition.slug, {
      slug: addition.slug,
      successor: addition.successor,
      retiredAt,
      reason: addition.reason ?? null,
    });
  }
  return [...bySlug.values()].sort((left, right) => left.slug.localeCompare(right.slug));
}

/**
 * Follow persisted retirements from a slug to the job that exists now. An
 * active job stays itself; a chain A -> B -> C resolves to C.
 */
export function resolveCurrentJobSlug(
  jobMap: Pick<JobMap, "jobs" | "retirements"> | null | undefined,
  slug: string
): string {
  if (!jobMap) return slug;
  const active = new Set(jobMap.jobs.map((job) => job.slug));
  const successors = new Map((jobMap.retirements ?? []).map((record) => [record.slug, record.successor]));
  const seen = new Set<string>();
  let current = slug;
  while (!active.has(current)) {
    if (seen.has(current)) break;
    const next = successors.get(current);
    if (!next) break;
    seen.add(current);
    current = next;
  }
  return current;
}

/** Re-point every verdict that named a retired job to its terminal successor. */
export function remapJobVerdicts<T extends { job: string | null }>(
  verdicts: readonly T[],
  successorBySlug: ReadonlyMap<string, string>
): T[] {
  if (successorBySlug.size === 0) return [...verdicts];
  return verdicts.map((verdict) => {
    if (!verdict.job) return verdict;
    const successor = successorBySlug.get(verdict.job);
    return successor ? { ...verdict, job: successor } : verdict;
  });
}

function urlIdentity(value: string): string {
  const trimmed = value.trim();
  try {
    const parsed = new URL(trimmed);
    return `${parsed.hostname.toLowerCase()}:${storyMapPathKey(parsed.pathname)}${parsed.search}`;
  } catch {
    return storyMapPathKey(trimmed);
  }
}

/**
 * The existing crawler definition of an indexable page: a 2xx response, not
 * marked noindex, and either no canonical or a self-canonical.
 */
export function isIndexableAuditPage(row: {
  url: string;
  statusCode: number;
  indexable?: boolean | null;
  canonical?: string | null;
}): boolean {
  if (typeof row.statusCode !== "number" || row.statusCode < 200 || row.statusCode >= 300) return false;
  if (row.indexable === false) return false;
  if (row.canonical && row.canonical.trim()) {
    try {
      const canonical = new URL(row.canonical, row.url).href;
      if (urlIdentity(canonical) !== urlIdentity(row.url)) return false;
    } catch {
      if (urlIdentity(row.canonical) !== urlIdentity(row.url)) return false;
    }
  }
  return true;
}

function normalizeRulePath(value: string): string {
  let raw = value.trim();
  if (/^https?:\/\//i.test(raw)) {
    try {
      raw = new URL(raw).pathname || "/";
    } catch {
      // Keep the supplied path.
    }
  }
  if (!raw.startsWith("/")) raw = `/${raw}`;
  return raw.replace(/\/{2,}/g, "/");
}

function normalizeRuleMatch(value: string): string {
  let raw = normalizeRulePath(value);
  try {
    raw = decodeURIComponent(raw);
  } catch {
    // Keep the supplied spelling when the escape is malformed.
  }
  return raw.toLowerCase();
}

/** Match a URL path rule: a glob with `*`, a prefix ending `/`, or an exact path. */
export function storyMapRuleMatches(rule: string, pathKeyValue: string): boolean {
  const normalized = normalizeRuleMatch(rule);
  if (!normalized) return false;
  if (normalized.includes("*")) {
    const escaped = normalized
      .split("*")
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*");
    return new RegExp(`^${escaped}$`).test(pathKeyValue);
  }
  if (normalized === "/") return pathKeyValue === "/";
  if (normalized.endsWith("/")) {
    const prefix = normalized.replace(/\/+$/, "");
    return pathKeyValue === prefix || pathKeyValue.startsWith(normalized);
  }
  return pathKeyValue === normalized.replace(/\/+$/, "");
}

export type TrancheSelection = {
  /** The queries this cycle sends to the model. */
  tranche: Array<{ query: string; impressions: number; volume: number | null }>;
  /** Prior verdicts that stay as they are, outside this cycle's tranche. */
  carried: JobVerdict[];
  /** How many tranche queries are a refresh of an existing verdict. */
  revalidated: number;
  /** How many tranche queries had never been judged. */
  fresh: number;
};

/**
 * This cycle's tranche. Unjudged queries come first, highest demand first, so
 * every cycle extends coverage instead of re-asking the same head. Only when
 * the unjudged pool is smaller than the tranche does the cycle spend the
 * remaining slots on the oldest verdicts; that keeps a fully judged map from
 * going stale without ever crowding out a query nobody has judged yet.
 *
 * The whole query set is never dropped: a verdict is carried forward while its
 * query is still in the window, and `deferred` counts what remains unjudged.
 */
export function selectTranche(
  queries: Array<{ query: string; impressions: number; volume: number | null }>,
  previous: JobVerdict[] | null | undefined,
  limit = JOB_SAMPLE_LIMIT
): TrancheSelection {
  const inWindow = new Set(queries.map((query) => query.query));
  const rowByQuery = new Map(queries.map((query) => [query.query, query]));
  const prior = new Map<string, JobVerdict>();
  for (const verdict of previous ?? []) {
    if (!inWindow.has(verdict.query)) continue;
    prior.set(verdict.query, verdict);
  }
  const unjudged = queries.filter((query) => !prior.has(query.query));
  const fresh = sampleForJobs(unjudged, limit);
  const chosen = new Set(fresh.map((query) => query.query));
  let revalidated = 0;
  if (fresh.length < limit) {
    const oldest = [...prior.values()]
      .filter((verdict) => !chosen.has(verdict.query))
      .sort((a, b) => {
        const age = (a.judgedAt ?? "").localeCompare(b.judgedAt ?? "");
        if (age !== 0) return age;
        const left = rowByQuery.get(a.query)?.impressions ?? 0;
        const right = rowByQuery.get(b.query)?.impressions ?? 0;
        if (left !== right) return right - left;
        return a.query.localeCompare(b.query);
      })
      .slice(0, limit - fresh.length);
    for (const verdict of oldest) {
      const row = rowByQuery.get(verdict.query);
      if (row) fresh.push(row);
      chosen.add(verdict.query);
      revalidated += 1;
    }
  }
  const carried = [...prior.values()].filter((verdict) => !chosen.has(verdict.query));
  return { tranche: fresh, carried, revalidated, fresh: fresh.length - revalidated };
}

const SYSTEM = [
  "You map search demand to the jobs people are trying to do for this business.",
  "A job is what the searcher is trying to accomplish, in their words: 'I want to buy the product this business sells', 'I want to check whether this provider is legitimate', 'I want to learn a skill this business teaches'. A keyword is not a job.",
  "A job is a need a searcher has, never a site section or content format such as a blog, news or resources; a content page goes to the need its text answers.",
  "Read the crawled business facts, the services and offers it sells, and the page inventory. Those facts are authoritative: a job is served only when the supplied services or offers include it, or a supplied page sells or answers it. A page that only teaches is not an offer, but it still serves the research job its text answers. If the facts do not say, use unknown; do not invent an offer or a page. Every distinct offer and every catalog group the supplied pages sell is a job the business serves: include a job for it, grouped rather than one per record, even when no measured query in this cycle expresses it. Under a trusted story, a brand job (topic.kind brand) that voices every segment is grounded by the story itself: it needs no measured query, supplied offer or page; when no indexable page answers it, set its page to null. Every other job keeps the grounding rule.",
  "When a job names a supplied offer or page but no measured query expresses it, set queries to [] and say in its reason that it comes from the supplied offer or page. When a job does have measured queries, list the tranche queries that express it.",
  "A topic is a roll-up of one job. Decide the topic in the same response: topicName (the short label), kind (brand or market), intent (informational, commercial, transactional, local or mixed), relevance (high, medium or low), coverageKind (service, product, content, local, brand, business or mixed), offerKey (the supplied offer, or the topic name when no offer fits), needTerms (the forms buyers search, in their language, including singular/plural and word order), localIntent (phrases that signal local intent without naming a place, in the buyer language), and actionHint (one sentence).",
  "For every job set statement (buyer language), who, stage (research, compare, buy, after_sale), language (two-letter ISO 639-1), marketScope (local, national, international), marketPlaces, businessFit (serves, does_not_serve, unknown), segments, topic, the tranche queries that express it (or [] when none does and the job is grounded in a supplied offer or page), and the page that does the job or null (a listing page is never a job's page).",
  "Stage meanings: research is learning about the problem; compare is weighing options or providers; buy is ready to act on an offer (for sale, price, book); after_sale is owning or using it.",
  "The supplied page inventory lists the site's indexable pages with their path, title and H1: use it to set each job's page to the page that does the job, or null. A job may have no page: set page to null. Do not classify a query as context or noise only because no page exists.",
  "One page answers one job. No two non-brand jobs name the same page, and the brand job may share only the home page. Two jobs are one need only when one page answers both: the same thing wanted, in the same place, at the same stage, where one only narrows the other by wording, type, size or price and has no page of its own. A product, service or place the site gives its own category, service or place page (not a single listing, product record or article; another language version of a page is the same page) is its own job: never retire it into a broader job, even when the broader job's searches also name it. When two jobs are one need, keep one successor job and retire the other in top-level retirements: [{ slug: retired job slug, successor: successor job slug, reason }], whether the retired job is stored or proposed in this call; never return the retired slug as a job. Code removes the retired job and moves its queries and every verdict that pointed at it to the successor. When two jobs are different needs on one page, only the job whose searches the page answers names that page; the other keeps its demand and has page null. A refresh of an unchanged site keeps about the same number of jobs: add a job only for demand no existing job covers or for a product, service or place page that has no job of its own. The number of jobs has no limit: never retire or merge jobs to make the map smaller.",
  "language is the ISO 639-1 code the buyers search in for this job. market.scope is local, national or international; a local or national job must name its places.",
  "businessFit is serves, does_not_serve or unknown. Use unknown when the facts do not say; do not invent an offer or a page.",
  "queries is this cycle's tranche, not the whole query set: list the tranche queries that express this job, or [] for a job grounded only in its supplied offer or page. A later call assigns every tranche query to a verdict.",
  "Do not create a job for a query the business does not serve. A query about buying what a supplied offer or catalog page sells is demand for that job, not noise or context. A supplied page the business published to answer a need for a segment's hero makes that research job served even when the business sells nothing for that exact need.",
  "story.segments is the owner-accepted trusted story with its segments in priority order. Each segment carries its key, name, desire (what its people want) and externalProblem (the external problem they face): read name, desire and externalProblem, not only the key, to decide which segments a job serves. Segments name the story's heroes, and a job takes the segment whose hero makes that search. The hero is defined by what they want: someone who wants what a segment's desire is about, in any type, size, place or price the business offers, is that segment's hero, even when the search names only the product or the place and not the desire's own words, and even when the segment names a narrower form of it. A demand search for something the business sells to its heroes never gets [] because the segment names a narrower form of it. Buyers who want a segment's outcome in another form are that segment's heroes: a finished piece instead of having their own made or repaired, a product instead of a service, another type, size, place or price; give the job the segment whose desire is nearest and say in its reason the outcome they share. A search whose purpose is the benefit or outcome a segment's desire names serves that segment. A research need that a supplied page answers for a segment's hero (a guide, an agenda of makers or events, a comparison) is that segment's research job, served by that page, even when the business sells nothing for that exact need. When a supplied segment's externalProblem is a specific risk, condition or requirement, list that segment only when the queries actually voice that risk, condition or requirement, never merely because that segment's people would face it. Most jobs serve one segment; list another only when another segment's hero makes the search just as much, never because that segment's people might also make the search. Decide every job's segments fresh from that job's current searches even when previous lists old segments; never copy an old empty segments array without checking it. A job with no measured query decides segments from its statement, who, page and offer the same way: read the supplied offer and the page's title, h1 and description, and assign the segment whose hero wants what that offer or page supplies. A job grounded in something the business sells (a supplied offer or a catalog page that sells it) gets [] only when its searchers want an outcome no segment's hero wants (to rent where every segment buys, to find a hospital, to visit as a tourist); it never gets [] because no segment names that product, piece or form. Research and content jobs keep the rule that a segment is listed only when its hero makes the search. Use [] only when the people making the search want an outcome no segment's hero wants, and say in the job's reason who those people are. Brand searches (topic.kind is brand) voice every story segment. Use only supplied segment keys; never invent one. If no story is supplied, set every job's segments to [].",
  "excludePaths entries are { path, reason }: a URL path, a prefix ending with /, or a glob containing *, for pages excluded from story attribution (legal, account, checkout, utility). Every exclusion must carry a reason.",
  "Also return the site config: pageTypeRules (map the inventory's URL paths to home, service, category, product, blog, listing, other or action; listing is a page that only lists articles or posts, such as a blog or news index or an article category, tag, archive or author page; a product or service category stays category; action is a page where the call to action completes, such as contact, quote, booking or checkout; a more specific pattern wins; a pattern is a URL prefix or a glob containing *; a listing rule without * matches only its exact path, never the articles under it; article and post paths are blog), excludePaths, and newsQueries (4 to 6 searches in the site language that find current news or regulation for this business).",
  "previous lists the job map in use, including the measured queries each job already owns. Revise it; do not replace it with a fresh guess. Keep a job whose carried queries still express it: verdicts from earlier cycles are carried forward and are not sent again, so a job may cite a query outside this cycle's tranche when previous lists it. Its segments may be stale or empty: decide them fresh from the job's current queries as above.",
  "Return exactly one JSON object: { summary, jobs: [{ slug, statement, who, stage, language, marketScope, marketPlaces, businessFit, segments, topic: { name, kind, intent, relevance, coverageKind, offerKey, needTerms, localIntent, actionHint }, queries, page, reason }], retirements: [{ slug, successor, reason }], pageTypeRules: [{ type, pattern }], excludePaths: [{ path, reason }], newsQueries: [] }. Keep summary under 400 characters, each reason and actionHint under 200.",
].join("\n");

const SYSTEM_VERDICTS = [
  "You receive the jobs already decided for this business and one batch of measured queries.",
  "Assign every query in the batch to exactly one verdict: demand (this job, this market, this buyer intent), context (names the market or the business but not the job), noise (shares a word but serves a different job or meaning), or out_of_market (another place or audience).",
  "For a demand verdict, set job to the job slug. For every other verdict, job is null.",
  "Each query carries the page it lands on most (path and title). Use that page only to see what the site offers under that name; the query's own words still decide the verdict.",
  "A bare place ('tulum') is context, never demand. A bare category noun is context unless the query also carries the specific job. A query that names a different job with the same word is noise.",
  "Do not leave a query unassigned. If it fits no job, mark it context, noise or out_of_market and say why.",
  "Return exactly one JSON object: { verdicts: [{ query, verdict, job, reason }] }. Keep each reason under 160 characters.",
].join("\n");

/**
 * Parse one verdict batch against the jobs already decided. It is the only
 * per-query check: membership, the verdict enum and the job link. It does not
 * decide what the query means.
 */
export function parseVerdicts(
  record: Record<string, unknown>,
  queries: Array<{ query: string }>,
  jobs: Job[]
): { verdicts: JobVerdict[]; rejected: Array<{ title: string; reason: string }> } {
  const rejected: Array<{ title: string; reason: string }> = [];
  const byKey = new Map(queries.map((query) => [query.query.toLowerCase(), query.query]));
  const jobSlugs = new Set(jobs.map((job) => job.slug));
  const fitBySlug = new Map(jobs.map((job) => [job.slug, job.businessFit]));
  const verdicts: JobVerdict[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(record.verdicts) ? record.verdicts : []) {
    const row = asRecord(raw);
    const query = text(row.query);
    const verdict = text(row.verdict) as QueryVerdict | null;
    if (!query || !verdict || !VERDICTS.includes(verdict)) continue;
    const matched = byKey.get(query.toLowerCase());
    if (!matched || seen.has(matched)) continue;
    const job = text(row.job);
    if (verdict === "demand") {
      if (!job || !jobSlugs.has(job)) {
        rejected.push({ title: query, reason: "demand verdict names no supplied job" });
        continue;
      }
      // A job the business does not serve cannot own demand.
      if (fitBySlug.get(job) === "does_not_serve") {
        rejected.push({ title: query, reason: "demand assigned to a job the business does not serve" });
        continue;
      }
    }
    if (verdict !== "demand" && job && !jobSlugs.has(job)) {
      rejected.push({ title: query, reason: "verdict names an unknown job" });
      continue;
    }
    seen.add(matched);
    verdicts.push({ query: matched, verdict, job: verdict === "demand" ? job : null, reason: text(row.reason)?.slice(0, 240) ?? "" });
  }
  return { verdicts, rejected };
}

function isConfigRejection(row: { title: string; reason: string }): boolean {
  return row.title.startsWith("pageTypeRule ") || row.title.startsWith("excludePath ");
}

function rawConfigValue(value: unknown): string {
  if (value === undefined) return "undefined";
  if (typeof value === "string") return JSON.stringify(value);
  try {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? String(value) : encoded;
  } catch {
    return String(value);
  }
}

/** Mechanically fixable config path: a full URL becomes its path, and a missing leading / is added. */
function normalizeConfigPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let path = value.trim();
  if (!path) return null;
  if (/^https?:\/\//i.test(path)) {
    try {
      path = new URL(path).pathname || "/";
    } catch {
      return null;
    }
  }
  if (!path.startsWith("/")) path = `/${path}`;
  path = path.replace(/\/{2,}/g, "/");
  return path || null;
}

function parsePageTypeRules(record: Record<string, unknown>): {
  pageTypeRules: StoryMapPageTypeRule[];
  rejected: Array<{ title: string; reason: string }>;
} {
  const pageTypeRules: StoryMapPageTypeRule[] = [];
  const rejected: Array<{ title: string; reason: string }> = [];
  for (const raw of Array.isArray(record.pageTypeRules) ? record.pageTypeRules : []) {
    const row = typeof raw === "string" ? {} : asRecord(raw);
    const rawType = row.type;
    const rawPattern = typeof raw === "string" ? raw : row.pattern;
    const type = text(rawType) as StoryMapPageType | null;
    const pattern = normalizeConfigPath(rawPattern);
    if (!type || !(PAGE_TYPES as readonly string[]).includes(type) || !pattern) {
      rejected.push({
        title: `pageTypeRule type=${rawConfigValue(rawType)} pattern=${rawConfigValue(rawPattern)}`,
        reason: "page type rule needs a known type and a valid URL path",
      });
      continue;
    }
    pageTypeRules.push({ type, pattern: pattern.slice(0, 200) });
  }
  return { pageTypeRules, rejected };
}

function parseExcludePaths(record: Record<string, unknown>): {
  excludePaths: StoryMapExclusion[];
  rejected: Array<{ title: string; reason: string }>;
} {
  const excludePaths: StoryMapExclusion[] = [];
  const rejected: Array<{ title: string; reason: string }> = [];
  for (const raw of Array.isArray(record.excludePaths) ? record.excludePaths : []) {
    const row = typeof raw === "string" ? {} : asRecord(raw);
    const rawPath = typeof raw === "string" ? raw : row.path ?? row.pattern;
    const path = normalizeConfigPath(rawPath);
    const reason = text(row.reason);
    if (!path || !reason) {
      rejected.push({
        title: `excludePath path=${rawConfigValue(rawPath)} reason=${rawConfigValue(row.reason)}`,
        reason: "each exclusion needs a path and a reason",
      });
      continue;
    }
    excludePaths.push({ path: path.slice(0, 300), reason: reason.slice(0, 300) });
  }
  return { excludePaths, rejected };
}

export function mergeJobs(current: readonly Job[], updates: readonly Job[]): Job[] {
  const bySlug = new Map(current.map((job) => [job.slug, job]));
  for (const job of updates) bySlug.set(job.slug, job);
  return [...bySlug.values()];
}

/** Words that name a site section or content format, never a job's need. */
const CONTENT_FORMAT_SECTION_WORDS = new Set(["blog", "blogs", "news", "resources", "resource"]);

function formatSectionWords(value: string): string[] {
  return value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * A job's slug or topic name with a format word fails unless its supplied offer
 * name includes that word and names something beyond the section.
 */
export function jobIsContentFormat(job: Job, offers: readonly { offer: string }[] = []): boolean {
  const formatWords = new Set(
    [job.slug, job.topic.name]
      .flatMap(formatSectionWords)
      .filter((word) => CONTENT_FORMAT_SECTION_WORDS.has(word))
  );
  if (formatWords.size === 0) return false;
  const offer = offers.find((entry) => entry.offer === job.topic.offerKey);
  if (!offer) return true;
  const offerWords = formatSectionWords(offer.offer);
  const fromOffer = [...formatWords].every((word) => offerWords.includes(word));
  const beyondSection = offerWords.some((word) => !CONTENT_FORMAT_SECTION_WORDS.has(word));
  return !(fromOffer && beyondSection);
}

export type RetiredJob = { slug: string; queries: string[] };

/**
 * Stored jobs that fail the format check are retired before a refresh: they are
 * not sent in previous and their carried verdicts are removed so they are judged
 * again against the current jobs instead of becoming orphans.
 */
export function retireStoredFormatJobs(
  previous: JobMap | null | undefined,
  offers: readonly { offer: string }[]
): { previous: JobMap | null; retiredJobs: RetiredJob[] } {
  if (!previous) return { previous: null, retiredJobs: [] };
  const retiredSlugs = new Set<string>();
  const retiredJobs: RetiredJob[] = [];
  for (const job of previous.jobs) {
    if (!jobIsContentFormat(job, offers)) continue;
    retiredSlugs.add(job.slug);
    retiredJobs.push({
      slug: job.slug,
      queries: [
        ...new Set(
          previous.verdicts
            .filter((verdict) => verdict.job === job.slug)
            .map((verdict) => verdict.query)
        ),
      ],
    });
  }
  if (retiredSlugs.size === 0) return { previous, retiredJobs: [] };
  return {
    previous: {
      ...previous,
      jobs: previous.jobs.filter((job) => !retiredSlugs.has(job.slug)),
      verdicts: previous.verdicts.filter((verdict) => !verdict.job || !retiredSlugs.has(verdict.job)),
    },
    retiredJobs,
  };
}

/**
 * Whole-map checks over a merged job list: every trusted segment must lead a
 * non-brand job, a trusted story needs a brand job, required carried jobs must
 * exist, no unsupplied job is a blog/news/resources section, and no verdict may
 * point at a job missing from the map.
 */
export function wholeMapJobIssues(
  jobs: readonly Job[],
  storySegments: ReadonlyArray<{ key: string }>,
  options: {
    verdicts?: readonly JobVerdict[];
    requiredJobSlugs?: readonly string[];
    offers?: readonly { offer: string }[];
    pageTypeRules?: readonly StoryMapPageTypeRule[];
  } = {}
): JobMapIssue[] {
  const issues: JobMapIssue[] = [];
  for (const job of jobs) {
    if (jobIsContentFormat(job, options.offers ?? [])) {
      issues.push({
        title: `job ${job.slug}`,
        reason: "a job is a need, never a blog, news or resources section",
      });
    }
  }
  issues.push(...jobPageConflictIssues(jobs, options.pageTypeRules ?? []));
  if (storySegments.length > 0) {
    for (const segment of storySegments) {
      const hasLead = jobs.some((job) => job.topic.kind !== "brand" && job.segments[0] === segment.key);
      if (!hasLead) {
        issues.push({
          title: `story segment ${segment.key}`,
          reason: `no non-brand job has "${segment.key}" as its first story segment`,
        });
      }
    }
    if (!jobs.some((job) => job.topic.kind === "brand")) {
      issues.push({ title: "story brand", reason: "a trusted story needs a brand job voicing every segment" });
    }
  }
  const slugs = new Set(jobs.map((job) => job.slug));
  for (const slug of options.requiredJobSlugs ?? []) {
    if (!slugs.has(slug)) {
      issues.push({ title: `job ${slug}`, reason: "a job that still owns carried demand is missing from the job map" });
    }
  }
  for (const verdict of options.verdicts ?? []) {
    if (verdict.job && !slugs.has(verdict.job)) {
      issues.push({
        title: `verdict ${verdict.query}`,
        reason: `verdict points at job "${verdict.job}" missing from the job map`,
      });
    }
  }
  return issues;
}

/** Validate every job in the final map, including carried jobs not returned by a call. */
export function finalJobContractIssues(
  jobs: readonly Job[],
  input: Pick<JobMapInput, "offers" | "pages" | "story">
): JobMapIssue[] {
  const issues: JobMapIssue[] = [];
  const storySegments = Array.isArray(input.story?.segments) ? input.story.segments : [];
  const storyKeys = new Set(storySegments.map((segment) => segment.key));
  const offerKeys = new Set(input.offers.map((offer) => offer.offer));
  const pageKeys = new Set(
    input.pages.flatMap((page) => [
      pageReferenceKey(page.path),
      ...(page.url ? [pageReferenceKey(page.url)] : []),
    ])
  );
  for (const job of jobs) {
    const title = `job ${job.slug || "(missing)"}`;
    const attached = (job as unknown as Record<symbol, JobMapIssue[] | undefined>)[JOB_CONTRACT_ISSUES];
    if (Array.isArray(attached)) issues.push(...attached);
    if (!job.slug?.trim() || !job.statement?.trim()) {
      issues.push({ title, reason: "missing statement" });
    }
    if (!STAGES.includes(job.stage)) {
      issues.push({ title, reason: "stage must be research, compare, buy or after_sale" });
    }
    if (!FITS.includes(job.businessFit)) {
      issues.push({ title, reason: "businessFit must be serves, does_not_serve or unknown" });
    }
    if (!job.market || !SCOPES.includes(job.market.scope)) {
      issues.push({ title, reason: "marketScope must be local, national or international" });
    } else if (job.market.scope !== "international" && (job.market.places ?? []).length === 0) {
      issues.push({ title, reason: "local or national job needs market places" });
    }
    if (!job.language || !/^[a-z]{2}$/.test(job.language)) {
      issues.push({ title, reason: "language must be a two-letter code" });
    }
    const topic = job.topic;
    const storyGroundedBrand = voicesEveryStorySegment(job, storySegments);
    if (
      !topic ||
      !topic.name ||
      !KINDS.includes(topic.kind) ||
      !INTENTS.includes(topic.intent) ||
      !RELEVANCES.includes(topic.relevance) ||
      !COVERAGE_KINDS.includes(topic.coverageKind) ||
      !topic.offerKey
    ) {
      issues.push({ title, reason: "incomplete topic contract" });
    } else {
      if (!Array.isArray(topic.needTerms) || topic.needTerms.length === 0) {
        issues.push({ title, reason: "topic has no need terms" });
      }
      if (!storyGroundedBrand && input.offers.length > 0 && !offerKeys.has(topic.offerKey)) {
        issues.push({ title, reason: "offerKey is not a supplied offer" });
      }
    }
    if (job.page && !pageKeys.has(pageReferenceKey(job.page))) {
      issues.push({ title, reason: "page is not in the supplied inventory" });
    }
    const groundedInOffer = input.offers.some((offer) => offer.offer === topic?.offerKey);
    if ((job.queries?.length ?? 0) === 0 && !groundedInOffer && !job.page && !storyGroundedBrand) {
      issues.push({ title, reason: "cites no measured query and names no supplied offer or page" });
    }
    if (storyKeys.size > 0) {
      const segments = Array.isArray(job.segments) ? job.segments : [];
      for (const segment of segments) {
        if (!storyKeys.has(segment)) {
          issues.push({ title, reason: `segment "${segment}" is not a key of the trusted story` });
        }
      }
      if (segments.length === 0 && !job.reason?.trim()) {
        issues.push({ title, reason: "job voices no story segment and its reason does not say why" });
      }
      if (
        topic?.kind === "brand" &&
        new Set(segments.filter((segment) => storyKeys.has(segment))).size !== storyKeys.size
      ) {
        issues.push({ title, reason: "a brand job voices every segment of the trusted story" });
      }
    }
  }
  return issues;
}

/** The final map must carry both config arrays and be able to type a non-home inventory. */
export function jobMapConfigIssues(
  jobMap: Pick<JobMap, "pageTypeRules" | "excludePaths">,
  pages: JobMapInput["pages"] = []
): JobMapIssue[] {
  const issues: JobMapIssue[] = [];
  if (!Array.isArray(jobMap.pageTypeRules)) {
    issues.push({ title: "pageTypeRules", reason: "pageTypeRules must be an array" });
  } else {
    const hasRule = jobMap.pageTypeRules.some(
      (rule) =>
        rule &&
        (PAGE_TYPES as readonly string[]).includes(rule.type) &&
        typeof rule.pattern === "string" &&
        rule.pattern.startsWith("/")
    );
    const hasOtherPages = pages.some((page) => {
      const key = storyMapPathKey(page.path || page.url || "");
      return Boolean(key) && key !== "/";
    });
    if (!hasRule && hasOtherPages) {
      issues.push({
        title: "pageTypeRules",
        reason: "the inventory has pages other than / but the map has no valid page type rule",
      });
    }
  }
  if (!Array.isArray(jobMap.excludePaths)) {
    issues.push({ title: "excludePaths", reason: "excludePaths must be an array" });
  }
  return issues;
}

export type JobMapRefreshGate = { status: "saved" | "refused"; issues: JobMapIssue[] };

/**
 * The save gate: a refresh saves only the final map after every correction and
 * the no_job revision, when all jobs meet the contract, the whole-map story
 * checks pass, the site config is valid, and every story-map call succeeded.
 * Rejected rows, deferrals and page-level page-job issues stay warnings.
 */
export function evaluateJobMapRefreshGate(input: {
  jobMap: JobMap | null;
  proposal: Pick<JobMapInput, "offers" | "pages" | "queries" | "story" | "previous">;
  callErrors?: readonly JobMapIssue[];
  /** Settled retirements: carried demand moved to their successors. */
  retirements?: readonly JobRetirement[];
}): JobMapRefreshGate {
  const issues: JobMapIssue[] = [...(input.callErrors ?? [])];
  if (!input.jobMap) {
    if (!issues.some((issue) => issue.title === "job map call")) {
      issues.push({ title: "job map", reason: "no usable job map" });
    }
    return { status: "refused", issues: dedupeIssues(issues) };
  }
  if (input.jobMap.jobs.length === 0) {
    issues.push({ title: "job map", reason: "the job map has no jobs" });
  }
  issues.push(...jobMapConfigIssues(input.jobMap, input.proposal.pages));
  issues.push(...finalJobContractIssues(input.jobMap.jobs, input.proposal));
  const storySegments = Array.isArray(input.proposal.story?.segments) ? input.proposal.story.segments : [];
  const activePrevious = retireStoredFormatJobs(input.proposal.previous, input.proposal.offers).previous;
  const selection = selectTranche(input.proposal.queries, activePrevious?.verdicts);
  const successorBySlug = new Map((input.retirements ?? []).map((retirement) => [retirement.slug, retirement.successor]));
  const resolveSuccessor = (slug: string): string => {
    const seen = new Set<string>();
    let current = slug;
    while (successorBySlug.has(current) && !seen.has(current)) {
      seen.add(current);
      current = successorBySlug.get(current) as string;
    }
    return current;
  };
  const requiredJobSlugs = [
    ...new Set(
      selection.carried
        .filter((verdict) => verdict.verdict === "demand" && verdict.job)
        .map((verdict) => resolveSuccessor(verdict.job as string))
    ),
  ];
  issues.push(
    ...wholeMapJobIssues(input.jobMap.jobs, storySegments, {
      verdicts: input.jobMap.verdicts,
      requiredJobSlugs,
      offers: input.proposal.offers,
      pageTypeRules: input.jobMap.pageTypeRules,
    })
  );
  const unique = dedupeIssues(issues);
  return { status: unique.length > 0 ? "refused" : "saved", issues: unique };
}

function dedupeIssues(issues: readonly JobMapIssue[]): JobMapIssue[] {
  const seen = new Set<string>();
  const out: JobMapIssue[] = [];
  for (const issue of issues) {
    const key = `${issue.title}\u0000${issue.reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(issue);
  }
  return out;
}

export function parseJobMap(
  record: Record<string, unknown>,
  input: Pick<JobMapInput, "pages" | "queries" | "offers" | "story">,
  meta: { proposedBy: "ai" | "human"; model: string | null; generatedAt?: string },
  tranche?: Array<{ query: string; impressions: number; volume: number | null }>,
  citeable?: Array<{ query: string; impressions: number; volume: number | null }>,
  options: { wholeMap?: boolean } = {}
): {
  jobMap: JobMap;
  rejected: Array<{ title: string; reason: string }>;
  issues: JobMapIssue[];
  retirements: JobRetirementRequest[];
} {
  const rejected: Array<{ title: string; reason: string }> = [];
  const issues: JobMapIssue[] = [];
  const parsedRetirements = parseJobRetirements(record);
  issues.push(...parsedRetirements.issues);
  const storySegments = Array.isArray(input.story?.segments) ? input.story.segments : [];
  const storySegmentOrder = new Map(storySegments.map((segment, index) => [segment.key, index]));
  const storySegmentKeys = new Set(storySegmentOrder.keys());
  // This cycle's tranche: only these queries can be judged. A job may also cite
  // a query it already owned in a previous cycle, so carried jobs survive a
  // cycle whose tranche is full of newer demand.
  const sample = tranche ?? sampleForJobs(input.queries);
  const citeableByKey = new Map([...(citeable ?? sample)].map((query) => [query.query.toLowerCase(), query.query]));
  const pageReferenceKeys = new Set(
    input.pages.flatMap((page) => [
      pageReferenceKey(page.path),
      ...(page.url ? [pageReferenceKey(page.url)] : []),
    ])
  );
  const offerKeys = new Set(input.offers.map((offer) => offer.offer));
  const parsedRules = parsePageTypeRules(record);
  const pageTypeRules = parsedRules.pageTypeRules;
  rejected.push(...parsedRules.rejected);
  const parsedExclusions = parseExcludePaths(record);
  const excludePaths = parsedExclusions.excludePaths;
  rejected.push(...parsedExclusions.rejected);
  const jobs: Job[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(record.jobs) ? record.jobs : []) {
    const row = asRecord(raw);
    const statement = text(row.statement);
    const slug = text(row.slug) ?? (statement ? slugify(statement) : null);
    if (!statement || !slug) {
      rejected.push({ title: text(row.slug) ?? "job", reason: "missing statement" });
      continue;
    }
    if (seen.has(slug)) {
      rejected.push({ title: statement, reason: "duplicate job slug" });
      continue;
    }
    const stage = text(row.stage)?.toLowerCase() as JobStage | null;
    const fit = text(row.businessFit)?.toLowerCase() as JobFit | null;
    const scope = text(row.marketScope)?.toLowerCase() as JobMarketScope | null;
    const language = text(row.language)?.toLowerCase() ?? null;
    if (!stage || !STAGES.includes(stage)) {
      rejected.push({ title: statement, reason: "stage must be research, compare, buy or after_sale" });
      continue;
    }
    if (!fit || !FITS.includes(fit)) {
      rejected.push({ title: statement, reason: "businessFit must be serves, does_not_serve or unknown" });
      continue;
    }
    if (!scope || !SCOPES.includes(scope)) {
      rejected.push({ title: statement, reason: "marketScope must be local, national or international" });
      continue;
    }
    if (!language || !/^[a-z]{2}$/.test(language)) {
      rejected.push({ title: statement, reason: "language must be a two-letter code" });
      continue;
    }
    const places = stringList(row.marketPlaces, 20);
    if (scope !== "international" && places.length === 0) {
      rejected.push({ title: statement, reason: "local or national job needs market places" });
      continue;
    }
    const topicRow = asRecord(row.topic);
    const topicName = text(topicRow.name);
    const kind = text(topicRow.kind)?.toLowerCase() as JobKind | null;
    const intent = text(topicRow.intent)?.toLowerCase() as JobIntent | null;
    const relevance = text(topicRow.relevance)?.toLowerCase() as JobRelevance | null;
    const coverageKind = text(topicRow.coverageKind)?.toLowerCase() as JobCoverageKind | null;
    const offerKey = text(topicRow.offerKey);
    const needTerms = stringList(topicRow.needTerms, 30);
    if (!topicName || !kind || !KINDS.includes(kind) || !intent || !INTENTS.includes(intent) || !relevance || !RELEVANCES.includes(relevance) || !coverageKind || !COVERAGE_KINDS.includes(coverageKind) || !offerKey) {
      rejected.push({ title: statement, reason: "incomplete topic contract" });
      continue;
    }
    if (needTerms.length === 0) {
      rejected.push({ title: statement, reason: "topic has no need terms" });
      continue;
    }
    const suppliedPage = text(row.page);
    if (suppliedPage && !pageReferenceKeys.has(pageReferenceKey(suppliedPage))) {
      rejected.push({ title: statement, reason: "page is not in the supplied inventory" });
      continue;
    }
    const resolvedPage = suppliedPage ? pageKey(suppliedPage, input.pages) : null;
    let page = resolvedPage;
    if (resolvedPage && pageTypeFromRules(resolvedPage, pageTypeRules) === "listing") {
      issues.push(listingPageClaimWarning(slug, resolvedPage));
      page = null;
    }
    const queries = stringList(row.queries, 60)
      .map((query) => citeableByKey.get(query.toLowerCase()))
      .filter((query): query is string => Boolean(query));
    const jobReason = text(row.reason)?.slice(0, 400) ?? "";
    const segments: string[] = [];
    const contractIssues: JobMapIssue[] = [];
    if (storySegmentKeys.size > 0) {
      if (!Array.isArray(row.segments)) {
        contractIssues.push({ title: `job ${slug}`, reason: "segments must be an array of story segment keys" });
      } else {
        let invalidKey = false;
        for (const rawKey of row.segments) {
          if (typeof rawKey !== "string" || !rawKey.trim()) {
            contractIssues.push({ title: `job ${slug}`, reason: "segment key is empty" });
            invalidKey = true;
            continue;
          }
          const key = rawKey.trim();
          if (!storySegmentKeys.has(key)) {
            contractIssues.push({ title: `job ${slug}`, reason: `segment "${key}" is not a key of the trusted story` });
            invalidKey = true;
            continue;
          }
          if (!segments.includes(key)) segments.push(key);
        }
        segments.sort((left, right) => (storySegmentOrder.get(left) ?? 0) - (storySegmentOrder.get(right) ?? 0));
        if (!invalidKey && kind === "brand" && segments.length !== storySegmentKeys.size) {
          contractIssues.push({ title: `job ${slug}`, reason: "a brand job voices every segment of the trusted story" });
        }
      }
      if (segments.length === 0 && !jobReason) {
        contractIssues.push({ title: `job ${slug}`, reason: "job voices no story segment and its reason does not say why" });
      }
    }
    const storyGroundedBrand =
      storySegmentKeys.size > 0 &&
      kind === "brand" &&
      [...storySegmentKeys].every((key) => segments.includes(key));
    if (input.offers.length > 0 && !offerKeys.has(offerKey) && !storyGroundedBrand) {
      rejected.push({ title: statement, reason: "offerKey is not a supplied offer" });
      continue;
    }
    const groundedInOffer = input.offers.some((offer) => offer.offer === offerKey);
    const groundedInPage = page !== null;
    if (queries.length === 0 && !groundedInOffer && !groundedInPage && !storyGroundedBrand) {
      rejected.push({ title: statement, reason: "cites no measured query and names no supplied offer or page" });
      continue;
    }
    issues.push(...contractIssues);
    seen.add(slug);
    const parsedJob: Job = {
      slug,
      statement: statement.slice(0, 240),
      who: text(row.who)?.slice(0, 200) ?? "",
      stage,
      language,
      market: { scope, places },
      businessFit: fit,
      topic: {
        name: topicName.slice(0, 160),
        kind,
        intent,
        relevance,
        coverageKind,
        offerKey: offerKey.slice(0, 120),
        needTerms,
        localIntent: stringList(topicRow.localIntent, 20),
        actionHint: text(topicRow.actionHint)?.slice(0, 240) ?? "",
      },
      queries,
      page,
      segments,
      reason: jobReason,
    };
    if (contractIssues.length > 0) {
      Object.defineProperty(parsedJob, JOB_CONTRACT_ISSUES, {
        value: contractIssues,
        enumerable: false,
      });
    }
    jobs.push(parsedJob);
  }

  const parsedVerdicts = parseVerdicts(record, sample, jobs);
  rejected.push(...parsedVerdicts.rejected);
  const verdicts = parsedVerdicts.verdicts;
  if (options.wholeMap !== false) {
    issues.push(...wholeMapJobIssues(jobs, storySegments, { verdicts, offers: input.offers, pageTypeRules }));
  }

  const newsQueries = stringList(record.newsQueries, 8);

  const assignedQueries = new Set(verdicts.map((verdict) => verdict.query));
  const assigned = [...sample].filter((query) => assignedQueries.has(query.query)).length;
  const unassigned = sample.length - assigned;

  return {
    jobMap: {
      version: 1,
      proposedBy: meta.proposedBy,
      model: meta.model,
      generatedAt: meta.generatedAt ?? new Date().toISOString(),
      jobs,
      verdicts,
      summary: text(record.summary)?.slice(0, 600) ?? null,
      pageTypeRules,
      excludePaths,
      pageJobs: [],
      retirements: [],
      newsQueries,
      counts: {
        queries: input.queries.length,
        sent: sample.length,
        assigned,
        unassigned,
        deferred: input.queries.length - sample.length,
        judged: assigned,
        carried: 0,
      },
    },
    rejected,
    issues,
    retirements: parsedRetirements.retirements,
  };
}

function pageKey(path: string, pages: Array<{ url?: string; path: string }>): string {
  const target = pageReferenceKey(path);
  const found = pages.find((page) => pageReferenceKey(page.path) === target || (page.url && pageReferenceKey(page.url) === target));
  return found?.path ?? path;
}

export type JobMapReproposalReason = {
  /** Job rows rejected by the first proposal. */
  rejectedJobs: number;
  /** Slugs of carried demand jobs missing from the first proposal. */
  missingCarriedJobs: string[];
  /** Job contract issues in the first proposal (story segments and page references). */
  jobIssues: number;
};

export type JobMapCallInfo = {
  /** Duration of the first job-map call (one transport attempt or failure). */
  firstDurationMs: number;
  /** Total time spent in job-map calls, including inventory parts, merge and any re-proposal. */
  totalDurationMs: number;
  /** How many job-map calls were made. */
  calls: number;
  /** Transport attempts observed across the job-map calls. */
  attempts: number;
  reproposed: boolean;
  /** What failed in the first proposal when a re-proposal ran. */
  reproposalReason: JobMapReproposalReason | null;
  /** Provider usage for each job-map call response. */
  usage: StoryMapCallUsage[];
  /** Job counts before and after each follow-up call (parts, merge and the one re-proposal). */
  followUps: Array<{
    kind: string;
    jobsBefore: number;
    jobsReturned: number;
    jobsAfter: number;
    /** Missing carried slugs the correction returned. */
    carriedJobsReturned?: string[];
    /** Missing carried slugs restored from their decided stored definition. */
    carriedJobsRestored?: string[];
    /** Inventory part (1-based) and total parts on part and merge follow-ups. */
    part?: number;
    of?: number;
    pages?: number;
    offers?: number;
    error?: string;
  }>;
};

/**
 * Pages per job-map proposal call. A whole site's inventory in one call can
 * exceed a provider's output ceiling (Susi's 1,636 pages at 246k prompt tokens
 * and a 76k answer); a larger inventory is proposed in parts, then merged.
 */
export const JOB_MAP_PAGE_BATCH_SIZE = 250;

/**
 * Above this many pages the proposal always runs in inventory parts and a merge
 * call, even when one part covers the inventory. A single call over the whole
 * inventory also returns the site config, which can exceed a provider's output
 * ceiling with reasoning included; part calls decide jobs only and stay
 * bounded.
 */
export const JOB_MAP_CHUNK_THRESHOLD = 120;

export type JobMapInventoryPart = {
  /** 0-based part index. */
  index: number;
  /** Number of parts. */
  count: number;
  pages: JobMapInput["pages"];
  /** The offers this part proposes jobs for; `offers` on the payload still lists every offer. */
  offersToPropose: JobMapInput["offers"];
  /** The stored jobs this part owns and must keep, revise or retire. */
  previousJobs: Job[];
};

export type VerdictCallInfo = {
  calls: number;
  attempts: number;
  totalDurationMs: number;
  /** Batches whose call failed and were sent once more as two halves. */
  retriedBatches: number;
  usage: StoryMapCallUsage[];
};

type VerdictBatchQuery = {
  query: string;
  impressions: number;
  volume: number | null;
  page?: QueryLandingPage | null;
};

type VerdictJobsPayload = {
  slug: string;
  statement: string;
  stage: JobStage;
  marketScope: JobMarketScope;
  marketPlaces: string[];
  businessFit: JobFit;
  topic: { name: string; needTerms: string[]; intent: JobIntent };
};

type VerdictPayloadBase = {
  domain: string;
  language: string;
  market: string | null;
  audienceMarket: string | null;
  jobs: VerdictJobsPayload[];
};

async function runVerdictCalls(input: {
  config: NonNullable<ReturnType<typeof contentWriterConfig>>;
  payload: VerdictPayloadBase;
  queries: readonly VerdictBatchQuery[];
  call: VerdictCallInfo;
}): Promise<{
  verdicts: JobVerdict[];
  rejected: Array<{ title: string; reason: string }>;
  error: string | null;
}> {
  const batchSize = 80;
  const verdicts: JobVerdict[] = [];
  const rejected: Array<{ title: string; reason: string }> = [];
  let error: string | null = null;
  const jobs: Job[] = [];
  // parseVerdicts only needs slug, businessFit and existence; the payload jobs
  // are a projection of these supplied jobs.
  const jobSlugs = new Set(input.payload.jobs.map((job) => job.slug));
  for (const job of input.payload.jobs) {
    jobs.push({
      slug: job.slug,
      statement: job.statement,
      who: "",
      stage: job.stage,
      language: input.payload.language,
      market: { scope: job.marketScope, places: job.marketPlaces },
      businessFit: job.businessFit,
      topic: {
        name: job.topic.name,
        kind: "market",
        intent: job.topic.intent,
        relevance: "high",
        coverageKind: "product",
        offerKey: "",
        needTerms: job.topic.needTerms,
        localIntent: [],
        actionHint: "",
      },
      queries: [],
      page: null,
      segments: [],
      reason: "",
    });
  }
  if (jobs.length !== jobSlugs.size) return { verdicts, rejected, error: "duplicate job slugs" };
  for (let index = 0; index < input.queries.length; index += batchSize) {
    const batch = input.queries.slice(index, index + batchSize).map((query) => ({
      ...query,
      page: query.page ?? null,
    }));
    const runBatch = async (queries: typeof batch, extra?: Record<string, unknown>) => {
      const startedAt = Date.now();
      input.call.calls += 1;
      try {
        const parsed = await chatJson({
          config: input.config,
          system: SYSTEM_VERDICTS,
          user: JSON.stringify({ ...input.payload, queries, correction: extra }),
          temperature: 0.2,
          attempts: 3,
          timeoutMs: 300_000,
          jsonMode: false,
          onAttempt: () => {
            input.call.attempts += 1;
          },
          onUsage: (usage) => {
            input.call.usage.push({ ...usage, maxOutputTokens: input.config.maxOutputTokens ?? null });
          },
        });
        return parseVerdicts(asRecord(parsed), queries, jobs);
      } finally {
        input.call.totalDurationMs += Date.now() - startedAt;
      }
    };
    /** One batch: a call, and one more when it leaves queries unassigned. */
    const judge = async (queries: typeof batch) => {
      const parsed = await runBatch(queries);
      const missing = queries.filter((query) => !parsed.verdicts.some((verdict) => verdict.query === query.query));
      if (missing.length === 0) return parsed;
      const retry = await runBatch(queries, {
        reason: "The first pass left queries in this batch unassigned.",
        unassigned: missing.map((query) => query.query),
        instruction: "Assign every query in the batch. Return the complete batch, not a diff.",
      });
      const byQuery = new Map(parsed.verdicts.map((verdict) => [verdict.query, verdict]));
      for (const verdict of retry.verdicts) byQuery.set(verdict.query, verdict);
      return { verdicts: [...byQuery.values()], rejected: [...parsed.rejected, ...retry.rejected] };
    };
    const keep = (judged: Awaited<ReturnType<typeof judge>>) => {
      rejected.push(...judged.rejected);
      verdicts.push(...judged.verdicts);
    };
    try {
      keep(await judge(batch));
    } catch {
      // A failed call (an empty answer at the output limit, a timeout) is sent
      // once more as two halves, so one runaway answer does not refuse the map;
      // a half that fails again is the run's error.
      input.call.retriedBatches += 1;
      const middle = Math.ceil(batch.length / 2);
      const halves = batch.length > 1 ? [batch.slice(0, middle), batch.slice(middle)] : [batch];
      for (const half of halves) {
        try {
          keep(await judge(half));
        } catch (cause) {
          error ??= cause instanceof Error ? cause.message.slice(0, 300) : String(cause).slice(0, 300);
        }
      }
    }
  }
  return { verdicts, rejected, error };
}

/**
 * Splits a large page inventory into proposal parts. Pages are sorted by path
 * so related pages travel together; each offer belongs to one part's
 * `offersToPropose`; a stored job is owned by the part that holds its page,
 * else its offer, else the first part.
 */
export function partitionJobMapInventory(
  input: Pick<JobMapInput, "pages" | "offers">,
  previousJobs: readonly Job[] = []
): JobMapInventoryPart[] {
  const sorted = [...input.pages].sort((left, right) => {
    const leftKey = storyMapPathKey(left.path || left.url || "");
    const rightKey = storyMapPathKey(right.path || right.url || "");
    if (leftKey !== rightKey) return leftKey < rightKey ? -1 : 1;
    return (left.path || left.url || "").localeCompare(right.path || right.url || "");
  });
  const count = Math.max(1, Math.ceil(sorted.length / JOB_MAP_PAGE_BATCH_SIZE));
  const parts: JobMapInventoryPart[] = Array.from({ length: count }, (_, index) => {
    const offerStart = Math.floor((index * input.offers.length) / count);
    const offerEnd = Math.floor(((index + 1) * input.offers.length) / count);
    return {
      index,
      count,
      pages: sorted.slice(index * JOB_MAP_PAGE_BATCH_SIZE, (index + 1) * JOB_MAP_PAGE_BATCH_SIZE),
      offersToPropose: input.offers.slice(offerStart, offerEnd),
      previousJobs: [],
    };
  });
  const pageOwner = new Map<string, number>();
  const offerOwner = new Map<string, number>();
  for (const part of parts) {
    for (const page of part.pages) {
      for (const key of [page.path, page.url].filter((value): value is string => Boolean(value))) {
        const reference = pageReferenceKey(key);
        if (!pageOwner.has(reference)) pageOwner.set(reference, part.index);
      }
    }
    for (const offer of part.offersToPropose) {
      if (!offerOwner.has(offer.offer)) offerOwner.set(offer.offer, part.index);
    }
  }
  for (const job of previousJobs) {
    const byPage = job.page ? pageOwner.get(pageReferenceKey(job.page)) : undefined;
    const owner = byPage ?? offerOwner.get(job.topic?.offerKey ?? "") ?? 0;
    parts[Math.min(owner, parts.length - 1)]?.previousJobs.push(job);
  }
  return parts;
}

function compactInventoryPages(pages: JobMapInput["pages"]): Array<{ path: string; title: string }> {
  return pages.map((page) => ({ path: page.path, title: page.title }));
}

const SYSTEM_INVENTORY_PART =
  `${SYSTEM}\n` +
  "This call decides jobs and site config only. Do not return verdicts; a later call assigns the tranche in batches.\n" +
  "The request carries one part of the site's page inventory, named by inventoryPart: these pages are yours to judge; offers lists every supplied offer for the offerKey field, and offersToPropose are the offers this part proposes jobs for. " +
  "Return only jobs grounded in the supplied pages or in offersToPropose. For every job set page to a supplied page or null. Return pageTypeRules, excludePaths and newsQueries as empty arrays; a later merge call decides them. " +
  "previous holds only the stored jobs this part owns: keep, revise or retire them. previousOtherJobs lists the rest of the stored map by slug, statement and page: do not return those jobs and do not duplicate the need they express. " +
  "Propose the brand job (topic.kind brand) only in the part whose pages include the home page /; in every other part return no brand job. Return summary as an empty string.";

const SYSTEM_INVENTORY_MERGE =
  `${SYSTEM}\n` +
  "This call merges the job map proposed from separate parts of the site's page inventory.\n" +
  "candidateJobs lists every job the parts proposed, compact (slug, statement, who, page, segments, topic name/kind/offerKey and queries); pages lists every page of the inventory by path; trancheQueries are this cycle's tranche queries (the queries a candidate cites are also valid citations); previousJobs is the stored map.\n" +
  "Candidate jobs already cover the inventory. Return a job in jobs only when it must be added, replaced or fixed; never repeat an unchanged candidate. A returned job uses the full job contract from the rules above (including the whole topic contract).\n" +
  "Two candidates that are one need are merged by retiring one into a candidate slug in retirements: [{ slug, successor, reason }], keeping the job whose page best answers the need.\n" +
  "One page answers one job: no two non-brand jobs name the same page, and only the brand job may share the home page /. Code settles a duplicate page claim deterministically; do not spend the answer on it, but never return two non-brand jobs naming the same page.\n" +
  "Every stored job in previousJobs must stay in the map or be retired into a candidate: return a job for it or retire it when no candidate keeps it.\n" +
  "Under a trusted story every segment must be the first segment of a non-brand job and a brand job must voice every segment.\n" +
  "Return exactly one JSON object: { summary, jobs, retirements, pageTypeRules, excludePaths, newsQueries }. Decide pageTypeRules, excludePaths and newsQueries for the whole site; keep summary under 400 characters.";

function compactMergeJob(job: Job): Record<string, unknown> {
  return {
    slug: job.slug,
    statement: job.statement,
    who: job.who,
    page: job.page,
    segments: job.segments,
    topic: { name: job.topic.name, kind: job.topic.kind, offerKey: job.topic.offerKey },
    queries: job.queries,
  };
}

function filterIssuesForRetiredJobs(issues: readonly JobMapIssue[], slugs: ReadonlySet<string>): JobMapIssue[] {
  if (slugs.size === 0) return [...issues];
  return issues.filter((issue) => {
    if (!issue.title.startsWith("job ")) return true;
    return !slugs.has(issue.title.slice(4));
  });
}

export async function proposeJobMap(
  input: JobMapInput
): Promise<{
  jobMap: JobMap | null;
  rejected: Array<{ title: string; reason: string }>;
  unassigned: string[];
  error: string | null;
  model: string | null;
  /** Job contract issues after the first proposal. */
  jobIssuesBefore: JobMapIssue[];
  /** Job contract issues left after the one re-proposal. */
  jobIssues: JobMapIssue[];
  /** Stored format jobs retired before this refresh and their released queries. */
  retiredJobs: RetiredJob[];
  /** Jobs merged into their successor, with the demand code moved. */
  retirements?: JobRetirement[];
  /** Timing of the job-map proposal call(s). */
  jobMapCall?: JobMapCallInfo;
  /** Timing and usage of the verdict batches against the settled jobs. */
  verdictCall?: VerdictCallInfo;
}> {
  const config = contentWriterConfig();
  if (!config) return { jobMap: null, rejected: [], unassigned: [], error: "No model account is configured (host LLM chain or CONTENT_LLM_API_KEY)", model: null, jobIssuesBefore: [], jobIssues: [], retiredJobs: [], retirements: [] };
  if (input.queries.length === 0) return { jobMap: null, rejected: [], unassigned: [], error: "no measured query to model", model: null, jobIssuesBefore: [], jobIssues: [], retiredJobs: [], retirements: [] };

  const now = new Date().toISOString();
  const preparedPrevious = retireStoredFormatJobs(input.previous, input.offers);
  const activePrevious = preparedPrevious.previous;
  const windowByQuery = new Map(input.queries.map((query) => [query.query, query]));
  const windowByNormalized = new Map(input.queries.map((query) => [normalizeQuery(query.query), query]));
  const releasedRows = new Map<string, { query: string; impressions: number; volume: number | null }>();
  const retiredJobs: RetiredJob[] = preparedPrevious.retiredJobs.map((entry) => {
    const queries: string[] = [];
    for (const query of entry.queries) {
      const row = windowByQuery.get(query) ?? windowByNormalized.get(normalizeQuery(query));
      if (!row) continue;
      if (!queries.includes(row.query)) queries.push(row.query);
      releasedRows.set(row.query, row);
    }
    return { slug: entry.slug, queries };
  });
  const selection = selectTranche(input.queries, activePrevious?.verdicts);
  const sample = [...selection.tranche];
  const sampleQueries = sample.map((query) => query.query);
  const sampleSet = new Set(sampleQueries);
  for (const row of releasedRows.values()) {
    if (sampleSet.has(row.query)) continue;
    sample.push(row);
    sampleQueries.push(row.query);
    sampleSet.add(row.query);
  }
  // A job kept from a previous cycle may cite a query that is carried rather
  // than judged again; those queries are still measured evidence for the job.
  const citeable = [...sample];
  for (const job of activePrevious?.jobs ?? []) {
    for (const query of job.queries) {
      const row = windowByQuery.get(query);
      if (!row || sampleSet.has(query)) continue;
      citeable.push(row);
      sampleSet.add(query);
    }
  }
  const payload = {
    domain: input.domain,
    language: input.language,
    businessCountry: input.country,
    market: input.market ?? null,
    audienceMarket: input.audienceMarket ?? null,
    audienceCountry: input.audienceCountry ?? null,
    audienceCountries: input.audienceCountries ?? [],
    audienceLanguages: input.audienceLanguages ?? [],
    business: input.business,
    offers: input.offers,
    pages: input.pages,
    story: input.story ? { segments: input.story.segments } : null,
    today: new Date().toISOString().slice(0, 10),
    queries: sample,
    previous: activePrevious
      ? {
          summary: activePrevious.summary,
          jobs: activePrevious.jobs.map((job) => ({
            slug: job.slug,
            statement: job.statement,
            marketScope: job.market.scope,
            marketPlaces: job.market.places,
            businessFit: job.businessFit,
            segments: job.segments,
            topic: job.topic,
            queries: job.queries,
            page: job.page,
          })),
        }
      : null,
    queriesNotSent: Math.max(0, input.queries.length - sample.length),
    queriesAlreadyJudged: selection.carried.length + selection.revalidated + (sample.length - selection.tranche.length),
  };

  // Phase 1: the jobs and site config. One streamed call for a small inventory;
  // on a larger inventory, one call per inventory part and a merge call.
  const jobMapCall: JobMapCallInfo = {
    firstDurationMs: 0,
    totalDurationMs: 0,
    calls: 0,
    attempts: 0,
    reproposed: false,
    reproposalReason: null,
    usage: [],
    followUps: [],
  };
  const chunked = input.pages.length > JOB_MAP_CHUNK_THRESHOLD;
  const runPayload = chunked ? { ...payload, pages: compactInventoryPages(input.pages) } : payload;
  const callJobMapModel = async (system: string, user: string): Promise<unknown> => {
    const startedAt = Date.now();
    jobMapCall.calls += 1;
    try {
      return await chatJson({
        config,
        system,
        user,
        temperature: 0.2,
        attempts: 3,
        timeoutMs: 600_000,
        jsonMode: false,
        onAttempt: () => {
          jobMapCall.attempts += 1;
        },
        onUsage: (usage) => {
          jobMapCall.usage.push({ ...usage, maxOutputTokens: config.maxOutputTokens ?? null });
        },
      });
    } finally {
      const elapsed = Date.now() - startedAt;
      if (jobMapCall.calls === 1) jobMapCall.firstDurationMs = elapsed;
      jobMapCall.totalDurationMs += elapsed;
    }
  };
  const jobsRun = async (
    extra?: Record<string, unknown>,
    parseOptions: {
      /** First-pass site config: the correction returns only jobs, not config. */
      siteConfig?: Pick<JobMap, "pageTypeRules" | "excludePaths" | "newsQueries">;
    } = {}
  ) => {
    const parsed = await callJobMapModel(
      `${SYSTEM}\nThis call decides the jobs and site config only. Do not return verdicts; a later call assigns the tranche in batches.`,
      JSON.stringify(extra ? { ...runPayload, correction: extra } : runPayload)
    );
    const siteConfig = parseOptions.siteConfig;
    const record = asRecord(parsed);
    const configFields = siteConfig
      ? chunked
        ? {
            pageTypeRules: record.pageTypeRules !== undefined ? record.pageTypeRules : siteConfig.pageTypeRules,
            excludePaths: record.excludePaths !== undefined ? record.excludePaths : siteConfig.excludePaths,
            newsQueries: record.newsQueries !== undefined ? record.newsQueries : siteConfig.newsQueries,
          }
        : {
            pageTypeRules: siteConfig.pageTypeRules,
            excludePaths: siteConfig.excludePaths,
            newsQueries: siteConfig.newsQueries,
          }
      : {};
    return parseJobMap(
      {
        ...record,
        verdicts: [],
        ...configFields,
      },
      input,
      { proposedBy: "ai", model: config.model },
      sample,
      citeable,
      { wholeMap: false }
    );
  };
  /** Propose the job map from inventory parts and one merge call, every call bounded. */
  const chunkedFirstPass = async (): Promise<ReturnType<typeof parseJobMap>> => {
    const meta = { proposedBy: "ai" as const, model: config.model };
    const parts = partitionJobMapInventory(input, activePrevious?.jobs ?? []);
    let candidates: Job[] = [];
    const rejected: Array<{ title: string; reason: string }> = [];
    const issues: JobMapIssue[] = [];
    const retirements: JobRetirementRequest[] = [];
    const partSummaries: string[] = [];
    const pageMatches = (reference: string, page: JobMapInput["pages"][number]) =>
      pageReferenceKey(reference) === pageReferenceKey(page.path) ||
      Boolean(page.url && pageReferenceKey(reference) === pageReferenceKey(page.url));
    const buildPartPayload = (
      pages: JobMapInput["pages"],
      offersToPropose: JobMapInput["offers"],
      ownedPrevious: Job[],
      label: { part: number; of: number }
    ) => {
      const owned = new Set(ownedPrevious.map((job) => job.slug));
      return {
        domain: input.domain,
        language: input.language,
        businessCountry: input.country,
        market: input.market ?? null,
        audienceMarket: input.audienceMarket ?? null,
        audienceCountry: input.audienceCountry ?? null,
        audienceCountries: input.audienceCountries ?? [],
        audienceLanguages: input.audienceLanguages ?? [],
        business: input.business,
        offers: input.offers,
        offersToPropose,
        pages,
        story: input.story ? { segments: input.story.segments } : null,
        today: payload.today,
        queries: sample,
        previous: activePrevious
          ? { summary: activePrevious.summary, jobs: ownedPrevious.map(previousJobPayload) }
          : null,
        previousOtherJobs: (activePrevious?.jobs ?? [])
          .filter((job) => !owned.has(job.slug))
          .map((job) => ({ slug: job.slug, statement: job.statement, page: job.page })),
        queriesNotSent: payload.queriesNotSent,
        queriesAlreadyJudged: payload.queriesAlreadyJudged,
        inventoryPart: { index: label.part, count: label.of },
      };
    };
    const runPart = async (
      pages: JobMapInput["pages"],
      offersToPropose: JobMapInput["offers"],
      ownedPrevious: Job[],
      label: { part: number; of: number },
      allowSplit: boolean
    ): Promise<ReturnType<typeof parseJobMap>[]> => {
      try {
        const parsedRaw = await callJobMapModel(
          SYSTEM_INVENTORY_PART,
          JSON.stringify(buildPartPayload(pages, offersToPropose, ownedPrevious, label))
        );
        const parsed = parseJobMap(
          {
            ...asRecord(parsedRaw),
            verdicts: [],
            pageTypeRules: [],
            excludePaths: [],
            newsQueries: [],
          },
          { ...input, pages },
          meta,
          sample,
          citeable,
          { wholeMap: false }
        );
        return [parsed];
      } catch (cause) {
        if (!allowSplit || (pages.length <= 1 && offersToPropose.length <= 1)) throw cause;
        const reason = cause instanceof Error ? cause.message.slice(0, 300) : String(cause).slice(0, 300);
        jobMapCall.followUps.push({
          kind: "inventory-part-split",
          part: label.part,
          of: label.of,
          pages: pages.length,
          offers: offersToPropose.length,
          jobsBefore: 0,
          jobsReturned: 0,
          jobsAfter: 0,
          error: reason,
        });
        const halves: Array<{ pages: JobMapInput["pages"]; offers: JobMapInput["offers"] }> = [];
        if (pages.length > 1) {
          const middle = Math.ceil(pages.length / 2);
          const offerMiddle = Math.ceil(offersToPropose.length / 2);
          halves.push({ pages: pages.slice(0, middle), offers: offersToPropose.slice(0, offerMiddle) });
          halves.push({ pages: pages.slice(middle), offers: offersToPropose.slice(offerMiddle) });
        } else {
          const middle = Math.ceil(offersToPropose.length / 2);
          halves.push({ pages, offers: offersToPropose.slice(0, middle) });
          halves.push({ pages, offers: offersToPropose.slice(middle) });
        }
        const ownedByHalf: Job[][] = halves.map(() => []);
        for (const job of ownedPrevious) {
          let index = job.page ? halves.findIndex((half) => half.pages.some((page) => pageMatches(job.page as string, page))) : -1;
          if (index < 0) index = halves.findIndex((half) => half.offers.some((offer) => offer.offer === job.topic.offerKey));
          if (index < 0) index = 0;
          ownedByHalf[index].push(job);
        }
        const results: ReturnType<typeof parseJobMap>[] = [];
        for (let index = 0; index < halves.length; index += 1) {
          results.push(...(await runPart(halves[index].pages, halves[index].offers, ownedByHalf[index], label, false)));
        }
        return results;
      }
    };
    for (const part of parts) {
      const results = await runPart(part.pages, part.offersToPropose, part.previousJobs, { part: part.index + 1, of: part.count }, true);
      const before = candidates.length;
      let returned = 0;
      for (const result of results) {
        candidates = mergeJobs(candidates, result.jobMap.jobs);
        returned += result.jobMap.jobs.length;
        rejected.push(...result.rejected);
        issues.push(...result.issues);
        retirements.push(...result.retirements);
        if (result.jobMap.summary) partSummaries.push(result.jobMap.summary);
      }
      jobMapCall.followUps.push({
        kind: "inventory-part",
        part: part.index + 1,
        of: part.count,
        pages: part.pages.length,
        offers: part.offersToPropose.length,
        jobsBefore: before,
        jobsReturned: returned,
        jobsAfter: candidates.length,
      });
    }
    // A stored job its part omitted and did not retire stays a candidate, so
    // the merge call can keep or retire it instead of losing it.
    const partRetired = new Set(retirements.map((request) => request.slug));
    const candidateSlugs = new Set(candidates.map((job) => job.slug));
    const restoredPrevious = (activePrevious?.jobs ?? []).filter(
      (job) => !candidateSlugs.has(job.slug) && !partRetired.has(job.slug)
    );
    candidates = mergeJobs(candidates, restoredPrevious);
    const mergePayload = {
      domain: payload.domain,
      language: payload.language,
      businessCountry: payload.businessCountry,
      market: payload.market,
      audienceMarket: payload.audienceMarket,
      audienceCountry: payload.audienceCountry,
      audienceCountries: payload.audienceCountries,
      audienceLanguages: payload.audienceLanguages,
      business: payload.business,
      offers: payload.offers,
      pages: input.pages.map((page) => page.path),
      story: payload.story,
      today: payload.today,
      trancheQueries: sample.map((query) => query.query),
      candidateJobs: candidates.map(compactMergeJob),
      previousJobs: (activePrevious?.jobs ?? []).map((job) => ({
        slug: job.slug,
        statement: job.statement,
        page: job.page,
        segments: job.segments,
        kind: job.topic.kind,
      })),
      queriesNotSent: payload.queriesNotSent,
      queriesAlreadyJudged: payload.queriesAlreadyJudged,
    };
    const beforeMerge = candidates.length;
    const mergeRaw = await callJobMapModel(SYSTEM_INVENTORY_MERGE, JSON.stringify(mergePayload));
    const consolidated = parseJobMap(
      { ...asRecord(mergeRaw), verdicts: [] },
      input,
      meta,
      sample,
      citeable,
      { wholeMap: false }
    );
    candidates = mergeJobs(candidates, consolidated.jobMap.jobs);
    rejected.push(...consolidated.rejected);
    issues.push(...consolidated.issues);
    retirements.push(...consolidated.retirements);
    const swept = sweepListingJobPages({ jobs: candidates, pageTypeRules: consolidated.jobMap.pageTypeRules });
    candidates = swept.jobs;
    issues.push(...swept.warnings);
    const settledClaims = settleJobPageClaims({
      jobs: candidates,
      pageTypeRules: consolidated.jobMap.pageTypeRules,
      previous: activePrevious,
      previousPageJobs: activePrevious?.pageJobs,
    });
    candidates = settledClaims.jobs;
    issues.push(...settledClaims.warnings);
    issues.push(...jobMapConfigIssues(consolidated.jobMap, input.pages));
    jobMapCall.followUps.push({
      kind: "inventory-merge",
      jobsBefore: beforeMerge,
      jobsReturned: consolidated.jobMap.jobs.length,
      jobsAfter: candidates.length,
    });
    return {
      jobMap: {
        ...consolidated.jobMap,
        jobs: candidates,
        verdicts: [],
        summary: consolidated.jobMap.summary ?? partSummaries[0] ?? activePrevious?.summary ?? null,
      },
      rejected,
      issues,
      retirements,
    };
  };

  let jobsResult: ReturnType<typeof parseJobMap> | null = null;
  let jobIssuesBefore: JobMapIssue[] = [];
  let error: string | null = null;
  let retirementApply: ReturnType<typeof applyJobRetirements> = {
    jobs: [],
    retirements: [],
    successorBySlug: new Map(),
    issues: [],
  };
  const carriedDemandJobs = new Set(
    selection.carried.filter((verdict) => verdict.verdict === "demand" && verdict.job).map((verdict) => verdict.job as string)
  );
  const knownJobs = new Map((activePrevious?.jobs ?? []).map((job) => [job.slug, job]));
  try {
    const firstPass = chunked ? await chunkedFirstPass() : await jobsRun();
    for (const job of firstPass.jobMap.jobs) knownJobs.set(job.slug, job);
    const firstRetirementRequests = firstPass.retirements;
    const firstRetire = applyJobRetirements({
      jobs: firstPass.jobMap.jobs,
      requests: firstRetirementRequests,
      previous: { jobs: [...knownJobs.values()] },
    });
    const firstRetiredSlugs = new Set(firstRetire.successorBySlug.keys());
    const firstJobs = firstRetire.jobs;
    const firstIssues = [
      ...filterIssuesForRetiredJobs(firstPass.issues, firstRetiredSlugs),
      ...firstRetire.issues,
      ...wholeMapJobIssues(firstJobs, input.story?.segments ?? [], {
        offers: input.offers,
        pageTypeRules: firstPass.jobMap.pageTypeRules,
      }),
    ];
    jobsResult = {
      ...firstPass,
      jobMap: { ...firstPass.jobMap, jobs: firstJobs },
      issues: firstIssues,
    };
    retirementApply = firstRetire;
    jobIssuesBefore = firstIssues;
    const missingCarried = [...carriedDemandJobs].filter(
      (slug) => !firstJobs.some((job) => job.slug === slug) && !firstRetiredSlugs.has(slug)
    );
    const firstPassConfig = {
      pageTypeRules: firstPass.jobMap.pageTypeRules,
      excludePaths: firstPass.jobMap.excludePaths,
      newsQueries: firstPass.jobMap.newsQueries,
    };
    const firstConfigRejected = firstPass.rejected.filter(isConfigRejection);
    const firstJobRejected = firstPass.rejected.filter((row) => !isConfigRejection(row));
    if (
      firstJobs.length === 0 ||
      firstJobRejected.length > 0 ||
      missingCarried.length > 0 ||
      firstIssues.length > 0
    ) {
      jobMapCall.reproposed = true;
      jobMapCall.reproposalReason = {
        rejectedJobs: firstJobRejected.length,
        missingCarriedJobs: missingCarried,
        jobIssues: firstIssues.length,
      };
      const currentJobs = firstJobs;
      const beforeCount = currentJobs.length;
      const previousBySlug = new Map((activePrevious?.jobs ?? []).map((job) => [job.slug, job]));
      const corrected = await jobsRun({
        reason: "The first job proposal was incomplete or failed the job contract.",
        currentJobs: currentJobs.map(rawJob),
        missingCarriedJobs: missingCarried
          .map((slug) => previousBySlug.get(slug))
          .filter((job): job is Job => Boolean(job))
          .map(rawJob),
        rejected: [
          ...firstJobRejected,
          ...missingCarried.map((slug) => ({
            title: slug,
            reason: "this job still owns judged demand carried from a previous cycle; return this job with its segments decided",
          })),
        ],
        jobIssues: firstIssues,
        instruction:
          "Return only the jobs you add or change (including every missing carried job in missingCarriedJobs); an omitted job stays as it is. Every returned job needs the topic contract, a supplied offer key, valid story segments and either a measured query it expresses or a supplied offer/page it is grounded in (a brand job under a trusted story that voices every segment is grounded by the story and needs no query, offer or page); decide segments fresh from each job's current searches under the story segment rule (a job grounded in something the business sells gets [] only when its searchers want an outcome no segment's hero wants, never because no segment names that product, piece or form; buyers wanting a segment's outcome in another form take the nearest segment with a reason naming that outcome; research and content jobs take a segment only when its hero makes the search). When jobs in currentJobs are one need, retire one into the other in top-level retirements: [{ slug, successor, reason }] and never return the retired slug as a job; a product, service or place with its own category, service or place page is never one need with a broader job, and never retire a job only to make the map smaller; when two jobs on one page are different needs, only the job whose searches the page answers names that page and the other has page null. Fix every listed job issue." + (chunked ? " Also return corrected pageTypeRules, excludePaths and newsQueries when those are listed in jobIssues." : ""),
      }, { siteConfig: firstPassConfig });
      const allRetirementRequests = [...firstRetirementRequests, ...corrected.retirements];
      const requestedRetireSlugs = new Set(allRetirementRequests.map((request) => request.slug));
      const updatedBySlug = new Map(corrected.jobMap.jobs.map((job) => [job.slug, job]));
      const carriedJobsReturned = missingCarried.filter((slug) => updatedBySlug.has(slug));
      const carriedJobsRestored = missingCarried.filter((slug) => {
        if (updatedBySlug.has(slug)) return false;
        if (requestedRetireSlugs.has(slug)) return false;
        const stored = previousBySlug.get(slug);
        return stored ? hasDecidedSegments(stored) : false;
      });
      const restoredCarried = carriedJobsRestored
        .map((slug) => previousBySlug.get(slug))
        .filter((job): job is Job => Boolean(job));
      for (const job of corrected.jobMap.jobs) knownJobs.set(job.slug, job);
      const mergedBase = mergeJobs(mergeJobs(currentJobs, corrected.jobMap.jobs), restoredCarried);
      const finalRetire = applyJobRetirements({
        jobs: mergedBase,
        requests: allRetirementRequests,
        previous: { jobs: [...knownJobs.values()] },
      });
      const settled = settleJobPageClaims({
        jobs: finalRetire.jobs,
        pageTypeRules: firstPass.jobMap.pageTypeRules,
        previous: activePrevious,
        previousPageJobs: activePrevious?.pageJobs,
      });
      const mergedJobs = settled.jobs;
      const updatedSlugs = new Set(corrected.jobMap.jobs.map((job) => job.slug));
      const retiredSlugs = new Set(finalRetire.successorBySlug.keys());
      const carriedJobIssues = firstIssues.filter(
        (issue) =>
          issue.title.startsWith("job ") &&
          !issue.title.startsWith("job retirement") &&
          !updatedSlugs.has(issue.title.slice(4)) &&
          !retiredSlugs.has(issue.title.slice(4))
      );
      const requiredJobSlugs = [...carriedDemandJobs].map(
        (slug) => finalRetire.successorBySlug.get(slug) ?? slug
      );
      const mergedIssues = [
        ...carriedJobIssues,
        ...filterIssuesForRetiredJobs(corrected.issues, retiredSlugs),
        ...finalRetire.issues,
        ...settled.warnings,
        ...wholeMapJobIssues(mergedJobs, input.story?.segments ?? [], {
          requiredJobSlugs,
          offers: input.offers,
          pageTypeRules: firstPass.jobMap.pageTypeRules,
        }),
      ];
      jobMapCall.followUps.push({
        kind: "reproposal",
        jobsBefore: beforeCount,
        jobsReturned: corrected.jobMap.jobs.length,
        jobsAfter: mergedJobs.length,
        ...(missingCarried.length > 0 ? { carriedJobsReturned, carriedJobsRestored } : {}),
      });
      jobsResult = {
        jobMap: {
          ...firstPass.jobMap,
          jobs: mergedJobs,
          summary: corrected.jobMap.summary ?? firstPass.jobMap.summary,
        },
        rejected: [...firstConfigRejected, ...corrected.rejected],
        issues: mergedIssues,
        retirements: allRetirementRequests,
      };
      retirementApply = finalRetire;
    }
  } catch (cause) {
    error = cause instanceof Error ? cause.message.slice(0, 300) : String(cause).slice(0, 300);
  }
  if (!jobsResult || jobsResult.jobMap.jobs.length === 0) {
    return {
      jobMap: null,
      rejected: jobsResult?.rejected ?? [],
      unassigned: sampleQueries,
      error: error ?? "no usable job",
      model: config.model,
      jobIssuesBefore,
      jobIssues: jobsResult?.issues ?? [],
      retiredJobs,
      retirements: [],
      jobMapCall,
    };
  }

  const stillMissing = [...carriedDemandJobs].filter((slug) => {
    const resolved = retirementApply.successorBySlug.get(slug) ?? slug;
    return !jobsResult?.jobMap.jobs.some((job) => job.slug === resolved);
  });
  if (stillMissing.length > 0) {
    // Dropping the job would turn judged demand into unowned demand. Failing the
    // run keeps the stored map and the next cycle honest instead of losing it.
    return {
      jobMap: null,
      rejected: jobsResult.rejected,
      unassigned: sampleQueries,
      error: `job proposal dropped jobs that still own judged demand: ${stillMissing.join(", ")}`,
      model: config.model,
      jobIssuesBefore,
      jobIssues: jobsResult.issues,
      retiredJobs,
      retirements: [],
      jobMapCall,
    };
  }
  const sweptJobs = sweepListingJobPages({
    jobs: jobsResult.jobMap.jobs,
    pageTypeRules: jobsResult.jobMap.pageTypeRules,
  });
  const jobs = sweptJobs.jobs;
  const verdictPayload = {
    domain: input.domain,
    language: input.language,
    market: input.market ?? null,
    audienceMarket: input.audienceMarket ?? null,
    jobs: jobs.map((job) => ({
      slug: job.slug,
      statement: job.statement,
      stage: job.stage,
      marketScope: job.market.scope,
      marketPlaces: job.market.places,
      businessFit: job.businessFit,
      topic: { name: job.topic.name, needTerms: job.topic.needTerms, intent: job.topic.intent },
    })),
  };

  // Phase 2: verdict batches against the fixed jobs. Every batch is checked
  // for coverage; a missing query is retried once in that batch, never guessed.
  // Each query also carries the page it lands on most, so the model can see
  // what the site offers under a name its own words may not repeat.
  const rejected = [...jobsResult.rejected];
  const verdictCall: VerdictCallInfo = { calls: 0, attempts: 0, totalDurationMs: 0, retriedBatches: 0, usage: [] };
  const landingPages = input.queryLandingPages ?? {};
  const verdictQueries: VerdictBatchQuery[] = sample.map((query) => ({
    query: query.query,
    impressions: query.impressions,
    volume: query.volume,
    page: landingPages[normalizeQuery(query.query)] ?? null,
  }));
  const judged = await runVerdictCalls({ config, payload: verdictPayload, queries: verdictQueries, call: verdictCall });
  const verdicts = judged.verdicts;
  rejected.push(...judged.rejected);
  if (judged.error) error = judged.error;

  const assignedSet = new Set(verdicts.map((verdict) => verdict.query));
  const assigned = sampleQueries.filter((query) => assignedSet.has(query)).length;
  const unassigned = sampleQueries.filter((query) => !assignedSet.has(query));
  // Coverage accumulates: verdicts from earlier cycles stay, and the ones
  // judged now replace them. Only queries in the current window are carried.
  const stamped = verdicts.map((verdict) => ({ ...verdict, judgedAt: now }));
  const movedVerdictQueries = new Map<string, string[]>();
  const carriedVerdicts = selection.carried.map((verdict) => {
    if (!verdict.job) return verdict;
    const successor = retirementApply.successorBySlug.get(verdict.job);
    if (!successor) return verdict;
    const moved = movedVerdictQueries.get(verdict.job) ?? [];
    if (!moved.includes(verdict.query)) moved.push(verdict.query);
    movedVerdictQueries.set(verdict.job, moved);
    return { ...verdict, job: successor };
  });
  const merged = new Map<string, JobVerdict>();
  for (const verdict of carriedVerdicts) merged.set(verdict.query, verdict);
  for (const verdict of stamped) merged.set(verdict.query, verdict);
  const window = new Set(input.queries.map((query) => query.query));
  const allVerdicts = [...merged.values()].filter((verdict) => window.has(verdict.query));
  const jobMap: JobMap = {
    ...jobsResult.jobMap,
    jobs,
    verdicts: allVerdicts,
    retirements: mergeJobRetirementHistory(
      input.previous?.retirements,
      retirementApply.retirements,
      now
    ),
    counts: {
      queries: input.queries.length,
      sent: sample.length,
      assigned,
      unassigned: unassigned.length,
      deferred: input.queries.length - allVerdicts.length,
      judged: allVerdicts.length,
      carried: selection.carried.length,
    },
  };
  const finalJobIssues = [
    ...jobsResult.issues,
    ...sweptJobs.warnings,
    ...wholeMapJobIssues(jobs, [], {
      verdicts: allVerdicts,
      offers: input.offers,
      pageTypeRules: jobsResult.jobMap.pageTypeRules,
    }),
  ];
  const retirements: JobRetirement[] = retirementApply.retirements.map((retirement) => ({
    ...retirement,
    verdicts: movedVerdictQueries.get(retirement.slug) ?? [],
  }));
  return {
    jobMap,
    rejected,
    unassigned,
    error,
    model: config.model,
    jobIssuesBefore,
    jobIssues: finalJobIssues,
    retiredJobs,
    retirements,
    jobMapCall,
    verdictCall,
  };
}

/**
 * Judge a bounded set of Search Console queries against the jobs just settled.
 * The no_job revision uses this for the searches landing on the pages it
 * re-judged, so a new job owns its already-measured searches in the same run.
 * Each query still carries the page it lands on most.
 */
export async function refreshVerdictsForJobMap(input: {
  proposal: JobMapInput;
  jobMap: JobMap;
  queries: readonly VerdictBatchQuery[];
  now?: Date;
}): Promise<{
  verdicts: JobVerdict[];
  rejected: Array<{ title: string; reason: string }>;
  error: string | null;
  verdictCall: VerdictCallInfo;
}> {
  const verdictCall: VerdictCallInfo = { calls: 0, attempts: 0, totalDurationMs: 0, retriedBatches: 0, usage: [] };
  const config = contentWriterConfig();
  if (!config || input.queries.length === 0) {
    return { verdicts: [], rejected: [], error: null, verdictCall };
  }
  const payload: VerdictPayloadBase = {
    domain: input.proposal.domain,
    language: input.proposal.language,
    market: input.proposal.market ?? null,
    audienceMarket: input.proposal.audienceMarket ?? null,
    jobs: input.jobMap.jobs.map((job) => ({
      slug: job.slug,
      statement: job.statement,
      stage: job.stage,
      marketScope: job.market.scope,
      marketPlaces: job.market.places,
      businessFit: job.businessFit,
      topic: { name: job.topic.name, needTerms: job.topic.needTerms, intent: job.topic.intent },
    })),
  };
  const judged = await runVerdictCalls({ config, payload, queries: input.queries, call: verdictCall });
  const now = (input.now ?? new Date()).toISOString();
  return {
    verdicts: judged.verdicts.map((verdict) => ({ ...verdict, judgedAt: now })),
    rejected: judged.rejected,
    error: judged.error,
    verdictCall,
  };
}

export type JobMapNoJobPage = {
  path: string;
  title: string;
  h1: string;
  description: string;
};

export type JobMapRevisionInfo = {
  firstDurationMs: number;
  totalDurationMs: number;
  calls: number;
  attempts: number;
  reproposed: boolean;
  reproposalReason: JobMapReproposalReason | null;
  pagesSent: number;
  usage: StoryMapCallUsage[];
  /** Job counts before and after each follow-up call. */
  followUps: Array<{
    kind: string;
    jobsBefore: number;
    jobsReturned: number;
    jobsAfter: number;
    carriedJobsReturned?: string[];
    carriedJobsRestored?: string[];
  }>;
};

function previousJobPayload(job: Job): Record<string, unknown> {
  return {
    slug: job.slug,
    statement: job.statement,
    marketScope: job.market.scope,
    marketPlaces: job.market.places,
    businessFit: job.businessFit,
    segments: job.segments,
    topic: job.topic,
    queries: job.queries,
    page: job.page,
  };
}

function rawJob(job: Job): Record<string, unknown> {
  return {
    slug: job.slug,
    statement: job.statement,
    who: job.who,
    stage: job.stage,
    language: job.language,
    marketScope: job.market.scope,
    marketPlaces: job.market.places,
    businessFit: job.businessFit,
    segments: job.segments,
    topic: {
      name: job.topic.name,
      kind: job.topic.kind,
      intent: job.topic.intent,
      relevance: job.topic.relevance,
      coverageKind: job.topic.coverageKind,
      offerKey: job.topic.offerKey,
      needTerms: job.topic.needTerms,
      localIntent: job.topic.localIntent,
      actionHint: job.topic.actionHint,
    },
    queries: job.queries,
    page: job.page,
    reason: job.reason,
  };
}

/**
 * Pages the page-job call left no_job go back once to the job map. The
 * revision keeps the settled jobs and site config, adds any jobs those pages
 * answer, and is checked by the same job-map contract and one re-proposal.
 */
export async function reviseJobMapForNoJobPages(input: {
  proposal: JobMapInput;
  jobMap: JobMap;
  pages: readonly JobMapNoJobPage[];
  now?: Date;
}): Promise<{
  jobMap: JobMap | null;
  error: string | null;
  model: string | null;
  issuesBefore: JobMapIssue[];
  issues: JobMapIssue[];
  revisionCall: JobMapRevisionInfo;
  /** Jobs merged into their successor during this revision. */
  retirements: JobRetirement[];
}> {
  const revisionCall: JobMapRevisionInfo = {
    firstDurationMs: 0,
    totalDurationMs: 0,
    calls: 0,
    attempts: 0,
    reproposed: false,
    reproposalReason: null,
    pagesSent: input.pages.length,
    usage: [],
    followUps: [],
  };
  const config = contentWriterConfig();
  if (!config) {
    return { jobMap: null, error: "No model account is configured (host LLM chain or CONTENT_LLM_API_KEY)", model: null, issuesBefore: [], issues: [], revisionCall, retirements: [] };
  }
  const now = (input.now ?? new Date()).toISOString();
  const selection = selectTranche(input.proposal.queries, input.jobMap.verdicts);
  const sample = selection.tranche;
  const windowByQuery = new Map(input.proposal.queries.map((query) => [query.query, query]));
  const citeable = [...sample];
  const cited = new Set(sample.map((query) => query.query));
  for (const job of input.jobMap.jobs) {
    for (const query of job.queries) {
      const row = windowByQuery.get(query);
      if (!row || cited.has(query)) continue;
      citeable.push(row);
      cited.add(query);
    }
  }
  const previous = {
    summary: input.jobMap.summary,
    jobs: input.jobMap.jobs.map(rawJob),
  };
  const payload = {
    domain: input.proposal.domain,
    language: input.proposal.language,
    businessCountry: input.proposal.country,
    market: input.proposal.market ?? null,
    audienceMarket: input.proposal.audienceMarket ?? null,
    audienceCountry: input.proposal.audienceCountry ?? null,
    audienceCountries: input.proposal.audienceCountries ?? [],
    audienceLanguages: input.proposal.audienceLanguages ?? [],
    business: input.proposal.business,
    offers: input.proposal.offers,
    pages: input.pages,
    pagesWithoutJob: input.pages,
    story: input.proposal.story ? { segments: input.proposal.story.segments } : null,
    today: new Date().toISOString().slice(0, 10),
    queries: sample,
    previous,
    queriesNotSent: Math.max(0, input.proposal.queries.length - sample.length),
    queriesAlreadyJudged: selection.carried.length + selection.revalidated,
  };
  let currentJobs = input.jobMap.jobs;
  let currentVerdicts = input.jobMap.verdicts;
  let currentRetirements: JobRetirement[] = [];
  const accumulatedRetirementRequests: JobRetirementRequest[] = [];
  const knownJobs = new Map(input.jobMap.jobs.map((job) => [job.slug, job]));
  type RevisionAttempt = {
    parsed: ReturnType<typeof parseJobMap>;
    jobs: Job[];
    issues: JobMapIssue[];
    returned: number;
    retirements: JobRetirement[];
  };
  const run = async (extra: Record<string, unknown>, settleConflicts: boolean): Promise<RevisionAttempt> => {
    const startedAt = Date.now();
    revisionCall.calls += 1;
    try {
      const parsed = await chatJson({
        config,
        system: `${SYSTEM}\nThis call decides the jobs and site config only. Do not return verdicts; a later call assigns the tranche in batches. pages lists only the pages left without a job; previous holds every settled job with its own page. Return only jobs you add or change.`,
        user: JSON.stringify({ ...payload, correction: extra }),
        temperature: 0.2,
        attempts: 3,
        timeoutMs: 600_000,
        jsonMode: false,
        onAttempt: () => {
          revisionCall.attempts += 1;
        },
        onUsage: (usage) => {
          revisionCall.usage.push({ ...usage, maxOutputTokens: config.maxOutputTokens ?? null });
        },
      });
      const record = asRecord(parsed);
      const parsedResponse = parseJobMap(
        {
          ...record,
          verdicts: [],
          // The revision adds or changes jobs; the settled site config stays as it is.
          pageTypeRules: input.jobMap.pageTypeRules,
          excludePaths: input.jobMap.excludePaths,
          newsQueries: input.jobMap.newsQueries,
        },
        input.proposal,
        { proposedBy: "ai", model: config.model, generatedAt: now },
        sample,
        citeable,
        { wholeMap: false }
      );
      accumulatedRetirementRequests.push(...parsedResponse.retirements);
      const before = currentJobs.length;
      const mergedBase = mergeJobs(currentJobs, parsedResponse.jobMap.jobs);
      for (const job of mergedBase) knownJobs.set(job.slug, job);
      const applied = applyJobRetirements({
        jobs: mergedBase,
        requests: accumulatedRetirementRequests,
        previous: { jobs: [...knownJobs.values()] },
      });
      let nextJobs = applied.jobs;
      let settlementWarnings: JobMapIssue[] = [];
      if (settleConflicts) {
        const settled = settleJobPageClaims({
          jobs: nextJobs,
          pageTypeRules: input.jobMap.pageTypeRules,
          previous: input.jobMap,
          previousPageJobs: input.jobMap.pageJobs,
        });
        nextJobs = settled.jobs;
        settlementWarnings = settled.warnings;
      }
      const movedVerdictQueries = new Map<string, string[]>();
      for (const verdict of input.jobMap.verdicts) {
        if (!verdict.job) continue;
        const successor = applied.successorBySlug.get(verdict.job);
        if (!successor) continue;
        const moved = movedVerdictQueries.get(verdict.job) ?? [];
        if (!moved.includes(verdict.query)) moved.push(verdict.query);
        movedVerdictQueries.set(verdict.job, moved);
      }
      currentJobs = nextJobs;
      currentVerdicts = remapJobVerdicts(input.jobMap.verdicts, applied.successorBySlug);
      currentRetirements = applied.retirements.map((retirement) => ({
        ...retirement,
        verdicts: movedVerdictQueries.get(retirement.slug) ?? [],
      }));
      const retiredSlugs = new Set(applied.successorBySlug.keys());
      const issues = [
        ...filterIssuesForRetiredJobs(parsedResponse.issues, retiredSlugs),
        ...applied.issues,
        ...settlementWarnings,
        ...wholeMapJobIssues(currentJobs, input.proposal.story?.segments ?? [], {
          verdicts: currentVerdicts,
          offers: input.proposal.offers,
          pageTypeRules: input.jobMap.pageTypeRules,
        }),
      ];
      revisionCall.followUps.push({
        kind: revisionCall.calls === 1 ? "revision" : "revision-reproposal",
        jobsBefore: before,
        jobsReturned: parsedResponse.jobMap.jobs.length,
        jobsAfter: currentJobs.length,
      });
      return { parsed: parsedResponse, jobs: currentJobs, issues, returned: parsedResponse.jobMap.jobs.length, retirements: currentRetirements };
    } finally {
      const elapsed = Date.now() - startedAt;
      if (revisionCall.calls === 1) revisionCall.firstDurationMs = elapsed;
      revisionCall.totalDurationMs += elapsed;
    }
  };

  const baseCorrection: Record<string, unknown> = {
    reason: "The page-job call left these supplied pages without a job.",
    pagesWithoutJob: input.pages,
    currentJobs: currentJobs.map(rawJob),
    instruction:
      "Return only the jobs you add or change; an omitted job stays as it is. A job grounded in one of these pages may have queries []. Under a trusted story, a brand job that voices every segment is grounded by the story and needs no query, offer or page. When jobs in currentJobs are one need, retire one into the other in top-level retirements: [{ slug, successor, reason }] and never return the retired slug as a job; a product, service or place with its own category, service or place page is never one need with a broader job, and never retire a job only to make the map smaller; when two jobs on one page are different needs, only the job whose searches the page answers names that page and the other has page null. Decide every job's segments by the story segment rule: a job grounded in something the business sells (a supplied offer or a catalog page that sells it) gets [] only when its searchers want an outcome no segment's hero wants, never because no segment names that product, piece or form; buyers wanting a segment's outcome in another form take the segment whose desire is nearest with a reason naming that outcome; research and content jobs take a segment only when its hero makes the search. Use [] only with a reason naming who the searchers are.",
  };
  let result: RevisionAttempt | null = null;
  let issuesBefore: JobMapIssue[] = [];
  let error: string | null = null;
  try {
    result = await run(baseCorrection, false);
    issuesBefore = result.issues;
    if (result.returned === 0 || result.parsed.rejected.length > 0 || result.issues.length > 0) {
      revisionCall.reproposed = true;
      revisionCall.reproposalReason = {
        rejectedJobs: result.parsed.rejected.length,
        missingCarriedJobs: [],
        jobIssues: result.issues.length,
      };
      const corrected = await run({
        ...baseCorrection,
        currentJobs: currentJobs.map(rawJob),
        rejected: result.parsed.rejected,
        jobIssues: result.issues,
        instruction:
          `${String(baseCorrection.instruction)} Fix every listed rejected job and job issue.`,
      }, true);
      result = corrected;
    }
  } catch (cause) {
    error = cause instanceof Error ? cause.message.slice(0, 300) : String(cause).slice(0, 300);
  }
  if (!result || currentJobs.length === 0) {
    return {
      jobMap: null,
      error: error ?? "no usable revised job map",
      model: config.model,
      issuesBefore,
      issues: result?.issues ?? [],
      revisionCall,
      retirements: [],
    };
  }
  const sweptJobs = sweepListingJobPages({
    jobs: currentJobs,
    pageTypeRules: input.jobMap.pageTypeRules,
  });
  const finalIssues = [...result.issues, ...sweptJobs.warnings];
  return {
    jobMap: {
      ...input.jobMap,
      jobs: sweptJobs.jobs,
      verdicts: currentVerdicts,
      counts: input.jobMap.counts,
      summary: result.parsed.jobMap.summary ?? input.jobMap.summary,
      pageTypeRules: input.jobMap.pageTypeRules,
      excludePaths: input.jobMap.excludePaths,
      newsQueries: input.jobMap.newsQueries,
      pageJobs: input.jobMap.pageJobs,
      retirements: mergeJobRetirementHistory(
        input.jobMap.retirements,
        result.retirements,
        now
      ),
      model: result.parsed.jobMap.model ?? input.jobMap.model,
    },
    error,
    model: config.model,
    issuesBefore,
    issues: finalIssues,
    revisionCall,
    retirements: result.retirements,
  };
}

/** Verdicts keyed by query, for the topic map's demand arithmetic. */
export function jobVerdictIndex(jobMap: JobMap | null | undefined): Map<string, JobVerdict> {
  return new Map((jobMap?.verdicts ?? []).map((verdict) => [verdict.query, verdict]));
}

export async function loadJobMap(db: JobMapDb, siteId: string): Promise<JobMap | null> {
  const profile = await db.siteProfile.findUnique({ where: { siteId }, select: { constraints: true } });
  const raw = asRecord(profile?.constraints).jobMap;
  if (!raw) return null;
  const record = asRecord(raw);
  if (!Array.isArray(record.jobs) || !Array.isArray(record.verdicts)) return null;
  // A map stored before the topic contract (or before the tranche counts) is
  // not usable as a projection. Returning null forces one new proposal instead
  // of guessing the missing fields.
  const counts = asRecord(record.counts);
  if (typeof counts.sent !== "number") return null;
  if (record.jobs.some((job) => !asRecord(asRecord(job).topic).name)) return null;
  const generatedAt = typeof record.generatedAt === "string" ? record.generatedAt : new Date().toISOString();
  const verdicts = (record.verdicts as JobVerdict[]).map((verdict) => ({
    ...verdict,
    // A map stored before this field was added has no age; treat it as the
    // map's own date so the oldest verdicts are re-validated first.
    judgedAt: verdict.judgedAt ?? generatedAt,
  }));
  const { pages: _legacyPages, storyMapIssues: _legacyStoryMapIssues, ...stored } = record;
  return {
    ...(stored as unknown as JobMap),
    jobs: (record.jobs as unknown[]).map((rawJob) => {
      const job = asRecord(rawJob);
      const legacy = text(job.segment);
      const storedSegments = Array.isArray(job.segments);
      const stored = Array.isArray(job.segments)
        ? [...new Set(job.segments.filter((key): key is string => typeof key === "string" && Boolean(key.trim())).map((key) => key.trim()))]
        : legacy
          ? [legacy]
          : [];
      const { segment: _legacySegment, ...rest } = job;
      const loaded = { ...(rest as unknown as Job), segments: stored };
      if (!storedSegments && !legacy) {
        Object.defineProperty(loaded, UNDECIDED_SEGMENTS, { value: true, enumerable: false });
      }
      return loaded;
    }),
    verdicts,
    pageTypeRules: Array.isArray(record.pageTypeRules) ? (record.pageTypeRules as JobMap["pageTypeRules"]) : [],
    pageJobs: Array.isArray(record.pageJobs)
      ? (record.pageJobs as unknown[]).flatMap((raw): PageJobVerdict[] => {
          const row = asRecord(raw);
          const path = text(row.path);
          const reason = text(row.reason);
          if (!path || !reason) return [];
          const title = typeof row.title === "string" ? row.title : "";
          if (row.job === null || row.job === undefined) {
            const normalizedReason = reason.toLowerCase();
            if (normalizedReason !== "utility" && normalizedReason !== "no_job") return [];
            const note = text(row.note);
            return [{
              path: storyMapPathKey(path),
              title,
              job: null,
              reason: normalizedReason,
              ...(note ? { note: note.slice(0, 400) } : {}),
              ...(text(row.judgedAt) ? { judgedAt: text(row.judgedAt) as string } : {}),
            }];
          }
          const job = text(row.job);
          if (!job) return [];
          return [{ path: storyMapPathKey(path), title, job, reason: reason.slice(0, 400), ...(text(row.judgedAt) ? { judgedAt: text(row.judgedAt) as string } : {}) }];
        })
      : [],
    excludePaths: Array.isArray(record.excludePaths)
      ? (record.excludePaths as unknown[]).flatMap((raw) => {
          if (typeof raw === "string" && raw.trim()) {
            return [{ path: raw.trim().startsWith("/") ? raw.trim() : `/${raw.trim()}`, reason: "excluded in a stored map that did not record a reason" }];
          }
          const row = asRecord(raw);
          const path = text(row.path) ?? text(row.pattern);
          if (!path) return [];
          return [{
            path: path.startsWith("/") ? path : `/${path}`,
            reason: text(row.reason) ?? "excluded in a stored map that did not record a reason",
          }];
        })
      : [],
    retirements: Array.isArray(record.retirements)
      ? (record.retirements as unknown[]).flatMap((raw): JobRetirementRecord[] => {
          const row = asRecord(raw);
          const slug = text(row.slug);
          const successor = text(row.successor);
          const retiredAt = text(row.retiredAt);
          if (!slug || !successor || slug === successor || !retiredAt) return [];
          return [{
            slug,
            successor,
            retiredAt,
            reason: text(row.reason) ?? null,
          }];
        })
      : [],
    newsQueries: Array.isArray(record.newsQueries) ? (record.newsQueries as string[]) : [],
  };
}

export async function saveJobMap(db: JobMapDb, siteId: string, jobMap: JobMap): Promise<void> {
  const profile = await db.siteProfile.findUnique({ where: { siteId }, select: { constraints: true } });
  const constraints = { ...asRecord(profile?.constraints), jobMap };
  if (profile) {
    await db.siteProfile.update({ where: { siteId }, data: { constraints: constraints as never } });
  } else {
    await db.siteProfile.create({ data: { siteId, constraints: constraints as never } });
  }
}
