
import type { PrismaClient } from "@prisma/client";

import { chatJson } from "@/lib/ai/chat";
import { contentWriterConfig } from "@/lib/ai-seo/writer";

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
  judgedAt?: string;
};

export type StoryMapPageType = "home" | "service" | "category" | "product" | "blog" | "other" | "action";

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
const PAGE_TYPES = ["home", "service", "category", "product", "blog", "other", "action"] as const;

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
  let best: { type: StoryMapPageType; specificity: number } | null = null;
  for (const rule of rules) {
    if (!rule.pattern || rule.pattern === "/") continue;
    const pattern = normalizeRuleMatch(rule.pattern);
    if (!pattern) continue;
    const glob = pattern.includes("*");
    const matched = glob ? storyMapRuleMatches(pattern, pathKey) : pathKey.startsWith(pattern);
    if (!matched) continue;
    // A more specific prefix or glob wins over a broad prefix such as "/es".
    const specificity = glob ? pattern.replace(/\*/g, "").length : pattern.length;
    if (!best || specificity > best.specificity) best = { type: rule.type, specificity };
  }
  return best?.type ?? "other";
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
  "A job is what the searcher is trying to accomplish, in their words: 'I want to buy a condo in Tulum', 'I want to check whether this project is legitimate', 'I want to learn to freedive'. A keyword is not a job.",
  "Read the crawled business facts, the services and offers it sells, and the page inventory. Those facts are authoritative: a job is served only when the supplied services or offers include it, or a supplied page sells it. A blog guide is not an offer. If the facts do not say, use unknown; do not invent an offer or a page. Every distinct offer and every catalog group the supplied pages sell is a job the business serves: include a job for it, grouped rather than one per record, even when no measured query in this cycle expresses it.",
  "When a job names a supplied offer or page but no measured query expresses it, set queries to [] and say in its reason that it comes from the supplied offer or page. When a job does have measured queries, list the tranche queries that express it.",
  "A topic is a roll-up of one job. Decide the topic in the same response: topicName (the short label), kind (brand or market), intent (informational, commercial, transactional, local or mixed), relevance (high, medium or low), coverageKind (service, product, content, local, brand, business or mixed), offerKey (the supplied offer, or the topic name when no offer fits), needTerms (the forms buyers search, in their language, including singular/plural and word order), localIntent (phrases that signal local intent without naming a place, in the buyer language), and actionHint (one sentence).",
  "For every job set statement (buyer language), who, stage (research, compare, buy, after_sale), language (two-letter ISO 639-1), marketScope (local, national, international), marketPlaces, businessFit (serves, does_not_serve, unknown), segments, topic, the tranche queries that express it (or [] when none does and the job is grounded in a supplied offer or page), and the page that does the job or null.",
  "Stage meanings: research is learning about the problem; compare is weighing options or providers; buy is ready to act on an offer (for sale, price, book); after_sale is owning or using it.",
  "The supplied page inventory lists the site's indexable pages with their path, title and H1: use it to set each job's page to the page that does the job, or null. A job may have no page: set page to null. Do not classify a query as context or noise only because no page exists.",
  "language is the ISO 639-1 code the buyers search in for this job. market.scope is local, national or international; a local or national job must name its places.",
  "businessFit is serves, does_not_serve or unknown. Use unknown when the facts do not say; do not invent an offer or a page.",
  "queries is this cycle's tranche, not the whole query set: list the tranche queries that express this job, or [] for a job grounded only in its supplied offer or page. A later call assigns every tranche query to a verdict.",
  "Do not create a job for a query the business does not serve. A query about buying what a supplied offer or catalog page sells is demand for that job, not noise or context.",
  "story.segments is the owner-accepted trusted story with its segments in priority order. Each segment carries its key, name, desire (what its people want) and externalProblem (the external problem they face): read name, desire and externalProblem, not only the key, to judge which segments a job voices. Decide every job's segments fresh from that job's current searches even when previous lists old segments; never copy an old empty segments array without checking it. A demand search for an offer the business sells voices the buyer segment whose name and desire describe wanting that offer, even when the query only names the offer or place and does not repeat the segment's own wording. A search whose purpose is the benefit or outcome a segment's desire names voices that segment. When a supplied segment's externalProblem is a specific risk, condition or requirement, list that segment only when the queries actually voice that risk, condition or requirement, never merely because that segment's people would face it. Most jobs voice one segment; list another only when the queries voice its desire or external problem too, never because that segment's people might also make the search. A job with no measured query decides segments from its statement, who, page and offer the same way: read the supplied offer and the page's title, h1 and description, and assign the segment whose people want what that offer or page supplies. That includes a material, tool or component they use to pursue the segment's desired outcome, and a product or finished piece that is itself the outcome of the segment's craft or service; do not use [] when the offer or page serves one of the story segments. Brand searches (topic.kind is brand) voice every story segment. Use [] only when no supplied segment's name, desire or externalProblem applies to the job at all, and say why in the job's reason. Use only supplied segment keys; never invent one. If no story is supplied, set every job's segments to [].",
  "excludePaths entries are { path, reason }: a URL path, a prefix ending with /, or a glob containing *, for pages excluded from story attribution (legal, account, checkout, utility). Every exclusion must carry a reason.",
  "Also return the site config: pageTypeRules (map the inventory's URL paths to home, service, category, product, blog, other or action; action is a page where the call to action completes, such as contact, quote, booking or checkout; a more specific pattern wins; a pattern is a URL prefix or a glob containing *; article and post paths are blog), excludePaths, and newsQueries (4 to 6 searches in the site language that find current news or regulation for this business).",
  "previous lists the job map in use, including the measured queries each job already owns. Revise it; do not replace it with a fresh guess. Keep a job whose carried queries still express it: verdicts from earlier cycles are carried forward and are not sent again, so a job may cite a query outside this cycle's tranche when previous lists it. Its segments may be stale or empty: decide them fresh from the job's current queries as above.",
  "Return exactly one JSON object: { summary, jobs: [{ slug, statement, who, stage, language, marketScope, marketPlaces, businessFit, segments, topic: { name, kind, intent, relevance, coverageKind, offerKey, needTerms, localIntent, actionHint }, queries, page, reason }], pageTypeRules: [{ type, pattern }], excludePaths: [{ path, reason }], newsQueries: [] }. Keep summary under 400 characters, each reason and actionHint under 200, at most 24 jobs.",
].join("\n");

const SYSTEM_VERDICTS = [
  "You receive the jobs already decided for this business and one batch of measured queries.",
  "Assign every query in the batch to exactly one verdict: demand (this job, this market, this buyer intent), context (names the market or the business but not the job), noise (shares a word but serves a different job or meaning), or out_of_market (another place or audience).",
  "For a demand verdict, set job to the job slug. For every other verdict, job is null.",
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

function parseExcludePaths(record: Record<string, unknown>): StoryMapExclusion[] {
  const excludePaths: StoryMapExclusion[] = [];
  for (const raw of Array.isArray(record.excludePaths) ? record.excludePaths : []) {
    if (typeof raw === "string") continue;
    const row = asRecord(raw);
    const rawPath = text(row.path) ?? text(row.pattern);
    const reason = text(row.reason);
    if (!rawPath || !reason) continue;
    excludePaths.push({ path: normalizeRulePath(rawPath).slice(0, 300), reason: reason.slice(0, 300) });
  }
  return excludePaths;
}

export function parseJobMap(
  record: Record<string, unknown>,
  input: Pick<JobMapInput, "pages" | "queries" | "offers" | "story">,
  meta: { proposedBy: "ai" | "human"; model: string | null; generatedAt?: string },
  tranche?: Array<{ query: string; impressions: number; volume: number | null }>,
  citeable?: Array<{ query: string; impressions: number; volume: number | null }>
): { jobMap: JobMap; rejected: Array<{ title: string; reason: string }>; issues: JobMapIssue[] } {
  const rejected: Array<{ title: string; reason: string }> = [];
  const issues: JobMapIssue[] = [];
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
    if (input.offers.length > 0 && !offerKeys.has(offerKey)) {
      rejected.push({ title: statement, reason: "offerKey is not a supplied offer" });
      continue;
    }
    const page = text(row.page);
    if (page && !pageReferenceKeys.has(pageReferenceKey(page))) {
      rejected.push({ title: statement, reason: "page is not in the supplied inventory" });
      continue;
    }
    const queries = stringList(row.queries, 60)
      .map((query) => citeableByKey.get(query.toLowerCase()))
      .filter((query): query is string => Boolean(query));
    const groundedInOffer = input.offers.some((offer) => offer.offer === offerKey);
    const groundedInPage = page !== null;
    if (queries.length === 0 && !groundedInOffer && !groundedInPage) {
      rejected.push({ title: statement, reason: "cites no measured query and names no supplied offer or page" });
      continue;
    }
    const jobReason = text(row.reason)?.slice(0, 400) ?? "";
    const segments: string[] = [];
    if (storySegmentKeys.size > 0) {
      if (!Array.isArray(row.segments)) {
        issues.push({ title: `job ${slug}`, reason: "segments must be an array of story segment keys" });
      } else {
        let invalidKey = false;
        for (const rawKey of row.segments) {
          if (typeof rawKey !== "string" || !rawKey.trim()) {
            issues.push({ title: `job ${slug}`, reason: "segment key is empty" });
            invalidKey = true;
            continue;
          }
          const key = rawKey.trim();
          if (!storySegmentKeys.has(key)) {
            issues.push({ title: `job ${slug}`, reason: `segment "${key}" is not a key of the trusted story` });
            invalidKey = true;
            continue;
          }
          if (!segments.includes(key)) segments.push(key);
        }
        segments.sort((left, right) => (storySegmentOrder.get(left) ?? 0) - (storySegmentOrder.get(right) ?? 0));
        if (!invalidKey && kind === "brand" && segments.length !== storySegmentKeys.size) {
          issues.push({ title: `job ${slug}`, reason: "a brand job voices every segment of the trusted story" });
        }
      }
      if (segments.length === 0 && !jobReason) {
        issues.push({ title: `job ${slug}`, reason: "job voices no story segment and its reason does not say why" });
      }
    }
    seen.add(slug);
    jobs.push({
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
      page: page ? pageKey(page, input.pages) : null,
      segments,
      reason: jobReason,
    });
  }

  const parsedVerdicts = parseVerdicts(record, sample, jobs);
  rejected.push(...parsedVerdicts.rejected);
  const verdicts = parsedVerdicts.verdicts;

  const pageTypeRules: JobMap["pageTypeRules"] = [];
  for (const raw of Array.isArray(record.pageTypeRules) ? record.pageTypeRules : []) {
    const row = asRecord(raw);
    const type = text(row.type) as JobMap["pageTypeRules"][number]["type"] | null;
    const pattern = text(row.pattern);
    if (!type || !(PAGE_TYPES as readonly string[]).includes(type) || !pattern || !pattern.startsWith("/")) continue;
    pageTypeRules.push({ type, pattern: pattern.slice(0, 200) });
  }
  const excludePaths = parseExcludePaths(record);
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
  /** Total time spent in job-map calls, including any re-proposal. */
  totalDurationMs: number;
  /** How many job-map calls were made: 1, or 2 when re-proposed. */
  calls: number;
  /** Transport attempts observed across the job-map calls. */
  attempts: number;
  reproposed: boolean;
  /** What failed in the first proposal when a re-proposal ran. */
  reproposalReason: JobMapReproposalReason | null;
};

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
  /** Timing of the job-map proposal call(s). */
  jobMapCall?: JobMapCallInfo;
}> {
  const config = contentWriterConfig();
  if (!config) return { jobMap: null, rejected: [], unassigned: [], error: "No model account is configured (host LLM chain or CONTENT_LLM_API_KEY)", model: null, jobIssuesBefore: [], jobIssues: [] };
  if (input.queries.length === 0) return { jobMap: null, rejected: [], unassigned: [], error: "no measured query to model", model: null, jobIssuesBefore: [], jobIssues: [] };

  const now = new Date().toISOString();
  const selection = selectTranche(input.queries, input.previous?.verdicts);
  const sample = selection.tranche;
  const sampleQueries = sample.map((query) => query.query);
  // A job kept from a previous cycle may cite a query that is carried rather
  // than judged again; those queries are still measured evidence for the job.
  const windowByQuery = new Map(input.queries.map((query) => [query.query, query]));
  const sampleSet = new Set(sampleQueries);
  const citeable = [...sample];
  for (const job of input.previous?.jobs ?? []) {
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
    previous: input.previous
      ? {
          summary: input.previous.summary,
          jobs: input.previous.jobs.map((job) => ({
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
    queriesAlreadyJudged: selection.carried.length + selection.revalidated,
  };

  // Phase 1: the jobs and site config. One streamed call.
  const jobMapCall: JobMapCallInfo = {
    firstDurationMs: 0,
    totalDurationMs: 0,
    calls: 0,
    attempts: 0,
    reproposed: false,
    reproposalReason: null,
  };
  const jobsRun = async (extra?: Record<string, unknown>) => {
    const startedAt = Date.now();
    jobMapCall.calls += 1;
    try {
      const parsed = await chatJson({
        config,
        system: `${SYSTEM}\nThis call decides the jobs and site config only. Do not return verdicts; a later call assigns the tranche in batches.`,
        user: JSON.stringify(extra ? { ...payload, correction: extra } : payload),
        temperature: 0.2,
        attempts: 3,
        timeoutMs: 600_000,
        jsonMode: false,
        onAttempt: () => {
          jobMapCall.attempts += 1;
        },
      });
      return parseJobMap({ ...asRecord(parsed), verdicts: [] }, input, { proposedBy: "ai", model: config.model }, sample, citeable);
    } finally {
      const elapsed = Date.now() - startedAt;
      if (jobMapCall.calls === 1) jobMapCall.firstDurationMs = elapsed;
      jobMapCall.totalDurationMs += elapsed;
    }
  };

  let jobsResult: ReturnType<typeof parseJobMap> | null = null;
  let jobIssuesBefore: JobMapIssue[] = [];
  let error: string | null = null;
  const carriedDemandJobs = new Set(
    selection.carried.filter((verdict) => verdict.verdict === "demand" && verdict.job).map((verdict) => verdict.job as string)
  );
  try {
    jobsResult = await jobsRun();
    jobIssuesBefore = jobsResult.issues;
    const missingCarried = [...carriedDemandJobs].filter(
      (slug) => !jobsResult?.jobMap.jobs.some((job) => job.slug === slug)
    );
    if (
      jobsResult.jobMap.jobs.length === 0 ||
      jobsResult.rejected.length > 0 ||
      missingCarried.length > 0 ||
      jobsResult.issues.length > 0
    ) {
      jobMapCall.reproposed = true;
      jobMapCall.reproposalReason = {
        rejectedJobs: jobsResult.rejected.length,
        missingCarriedJobs: missingCarried,
        jobIssues: jobsResult.issues.length,
      };
      const corrected = await jobsRun({
        reason: "The first job proposal was incomplete or failed the job contract.",
        rejected: [
          ...jobsResult.rejected,
          ...missingCarried.map((slug) => ({
            title: slug,
            reason: "this job still owns judged demand carried from a previous cycle; keep it or explain why that demand is no longer served",
          })),
        ],
        jobIssues: jobsResult.issues,
        instruction: "Return the complete job list. Every job needs the topic contract, a supplied offer key, valid story segments and either a measured query it expresses or a supplied offer/page it is grounded in; decide segments fresh from each job's current searches and fix every listed job issue.",
      });
      if (corrected.jobMap.jobs.length > 0) jobsResult = corrected;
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
      jobMapCall,
    };
  }

  const jobs = jobsResult.jobMap.jobs;
  const stillMissing = [...carriedDemandJobs].filter((slug) => !jobs.some((job) => job.slug === slug));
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
      jobMapCall,
    };
  }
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
  const batchSize = 80;
  const verdicts: JobVerdict[] = [];
  const rejected = [...jobsResult.rejected];
  for (let index = 0; index < sample.length; index += batchSize) {
    const batch = sample.slice(index, index + batchSize);
    const runBatch = async (queries: typeof batch, extra?: Record<string, unknown>) => {
      const parsed = await chatJson({
        config,
        system: SYSTEM_VERDICTS,
        user: JSON.stringify({ ...verdictPayload, queries, correction: extra }),
        temperature: 0.2,
        attempts: 3,
        timeoutMs: 300_000,
        jsonMode: false,
      });
      return parseVerdicts(asRecord(parsed), queries, jobs);
    };
    try {
      let parsed = await runBatch(batch);
      rejected.push(...parsed.rejected);
      const missing = batch.filter((query) => !parsed.verdicts.some((verdict) => verdict.query === query.query));
      if (missing.length > 0) {
        const retry = await runBatch(batch, {
          reason: "The first pass left queries in this batch unassigned.",
          unassigned: missing.map((query) => query.query),
          instruction: "Assign every query in the batch. Return the complete batch, not a diff.",
        });
        rejected.push(...retry.rejected);
        const byQuery = new Map(parsed.verdicts.map((verdict) => [verdict.query, verdict]));
        for (const verdict of retry.verdicts) byQuery.set(verdict.query, verdict);
        parsed = { verdicts: [...byQuery.values()], rejected: [] };
      }
      verdicts.push(...parsed.verdicts);
    } catch (cause) {
      error = cause instanceof Error ? cause.message.slice(0, 300) : String(cause).slice(0, 300);
    }
  }

  const assignedSet = new Set(verdicts.map((verdict) => verdict.query));
  const assigned = sampleQueries.filter((query) => assignedSet.has(query)).length;
  const unassigned = sampleQueries.filter((query) => !assignedSet.has(query));
  // Coverage accumulates: verdicts from earlier cycles stay, and the ones
  // judged now replace them. Only queries in the current window are carried.
  const stamped = verdicts.map((verdict) => ({ ...verdict, judgedAt: now }));
  const merged = new Map<string, JobVerdict>();
  for (const verdict of selection.carried) merged.set(verdict.query, verdict);
  for (const verdict of stamped) merged.set(verdict.query, verdict);
  const window = new Set(input.queries.map((query) => query.query));
  const allVerdicts = [...merged.values()].filter((verdict) => window.has(verdict.query));
  const jobMap: JobMap = {
    ...jobsResult.jobMap,
    verdicts: allVerdicts,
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
  return {
    jobMap,
    rejected,
    unassigned,
    error,
    model: config.model,
    jobIssuesBefore,
    jobIssues: jobsResult.issues,
    jobMapCall,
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
      const stored = Array.isArray(job.segments)
        ? [...new Set(job.segments.filter((key): key is string => typeof key === "string" && Boolean(key.trim())).map((key) => key.trim()))]
        : legacy
          ? [legacy]
          : [];
      const { segment: _legacySegment, ...rest } = job;
      return { ...(rest as unknown as Job), segments: stored };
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
            return [{ path: storyMapPathKey(path), title, job: null, reason: normalizedReason, ...(text(row.judgedAt) ? { judgedAt: text(row.judgedAt) as string } : {}) }];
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
