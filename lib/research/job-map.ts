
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

export type StoryMapPageEntry = {
  /** An exact page URL from the crawl inventory. */
  url?: string;
  /** A URL path glob (with `*`) covering templated pages. */
  pattern?: string;
  /** Story segment keys the page serves, highest-priority first. */
  segments: string[];
  role: StoryMapRole;
  /** URL of a mapped page; null only for an action page. */
  next: string | null;
  reason: string;
};

export type StoryMapExclusion = {
  /** Exact path, path prefix ending in `/`, or glob containing `*`. */
  path: string;
  reason: string;
};

export type StoryMapIssue = { title: string; reason: string };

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
  /** Measured queries that express this job. */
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
  pageTypeRules: Array<{ type: "home" | "service" | "category" | "product" | "blog" | "other"; pattern: string }>;
  /** The story map: exact pages and URL patterns mapped to the trusted story. */
  pages: StoryMapPageEntry[];
  /** Pages excluded from the story map, each with a reason. */
  excludePaths: StoryMapExclusion[];
  /** Story-map contract failures left after the one re-proposal. */
  storyMapIssues: StoryMapIssue[];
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
  pages: Array<{ url?: string; path: string; title: string; h1: string; wordCount: number }>;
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
const PAGE_TYPES = ["home", "service", "category", "product", "blog", "other"] as const;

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

export type StoryMapPageType = "home" | "service" | "category" | "product" | "blog" | "other";

/**
 * The site's page type for a URL path, from the pageTypeRules decided in the
 * same job-map call that returns the story map. "/" is always home; a rule
 * pattern is a URL prefix; an unclassified path is other.
 */
export function pageTypeFromRules(
  path: string,
  rules: readonly { type: StoryMapPageType; pattern: string }[] = []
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

export type StoryMapResolution =
  | { kind: "mapped"; entry: StoryMapPageEntry; matchedBy: "url" | "pattern" }
  | { kind: "excluded"; exclusion: StoryMapExclusion }
  | { kind: "uncovered" }
  | { kind: "ambiguous"; matches: string[] };

/**
 * Resolve one URL against the story map. An exact url entry wins over patterns;
 * two matching patterns (or an exclusion plus a pattern) with no exact entry is
 * ambiguous and returns no mapping rather than guessing one.
 */
export function resolveStoryMapPage(
  jobMap: Pick<JobMap, "pages" | "excludePaths"> | null | undefined,
  pageUrl: string
): StoryMapResolution {
  if (!jobMap) return { kind: "uncovered" };
  const path = storyMapPathKey(pageUrl);
  if (!path) return { kind: "uncovered" };
  const exact = (jobMap.pages ?? []).filter((entry) => entry.url && storyMapPathKey(entry.url) === path);
  if (exact.length > 1) return { kind: "ambiguous", matches: exact.map((entry) => `url:${entry.url}`) };
  if (exact.length === 1) return { kind: "mapped", entry: exact[0]!, matchedBy: "url" };
  const patternEntries = (jobMap.pages ?? []).filter((entry) => entry.pattern && storyMapRuleMatches(entry.pattern, path));
  const exclusions = (jobMap.excludePaths ?? []).filter((entry) => storyMapRuleMatches(entry.path, path));
  const matches: Array<
    | { kind: "mapped"; entry: StoryMapPageEntry; label: string }
    | { kind: "excluded"; exclusion: StoryMapExclusion; label: string }
  > = [
    ...patternEntries.map((entry) => ({ kind: "mapped" as const, entry, label: `pattern:${entry.pattern}` })),
    ...exclusions.map((entry) => ({ kind: "excluded" as const, exclusion: entry, label: `exclude:${entry.path}` })),
  ];
  if (matches.length === 0) return { kind: "uncovered" };
  if (matches.length > 1) return { kind: "ambiguous", matches: matches.map((match) => match.label) };
  const only = matches[0]!;
  return only.kind === "mapped"
    ? { kind: "mapped", entry: only.entry, matchedBy: "pattern" }
    : { kind: "excluded", exclusion: only.exclusion };
}

export type StoryMapCoverageRow = {
  url: string;
  path: string;
  status: "mapped" | "excluded" | "uncovered" | "ambiguous";
  segments: string[];
  role: StoryMapRole | null;
  pattern?: string;
  reason?: string;
  matches?: string[];
};

/** Per-page coverage summary used by the CLI proof and the reported issues. */
export function storyMapCoverage(
  jobMap: Pick<JobMap, "pages" | "excludePaths"> | null | undefined,
  pages: Array<{ url?: string; path?: string }>
): StoryMapCoverageRow[] {
  return pages.map((page) => {
    const url = page.url ?? page.path ?? "";
    const path = page.path ?? storyMapPathKey(url);
    const resolution = resolveStoryMapPage(jobMap, url);
    if (resolution.kind === "mapped") {
      return {
        url,
        path,
        status: "mapped" as const,
        segments: resolution.entry.segments,
        role: resolution.entry.role,
        ...(resolution.entry.pattern ? { pattern: resolution.entry.pattern } : {}),
        reason: resolution.entry.reason,
      };
    }
    if (resolution.kind === "excluded") {
      return {
        url,
        path,
        status: "excluded" as const,
        segments: [],
        role: null,
        reason: resolution.exclusion.reason,
        ...(resolution.exclusion.path.includes("*") || resolution.exclusion.path.endsWith("/")
          ? { pattern: resolution.exclusion.path }
          : {}),
      };
    }
    if (resolution.kind === "ambiguous") {
      return {
        url,
        path,
        status: "ambiguous" as const,
        segments: [],
        role: null,
        matches: resolution.matches,
      };
    }
    return { url, path, status: "uncovered" as const, segments: [], role: null };
  });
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
  "Read the crawled business facts, the services and offers it sells, and the page inventory. Those facts are authoritative: a job is served only when the supplied services or offers include it, or a supplied page sells it. A blog guide is not an offer. If the facts do not say, use unknown; do not invent an offer or a page.",
  "A topic is a roll-up of one job. Decide the topic in the same response: topicName (the short label), kind (brand or market), intent (informational, commercial, transactional, local or mixed), relevance (high, medium or low), coverageKind (service, product, content, local, brand, business or mixed), offerKey (the supplied offer, or the topic name when no offer fits), needTerms (the forms buyers search, in their language, including singular/plural and word order), localIntent (phrases that signal local intent without naming a place, in the buyer language), and actionHint (one sentence).",
  "For every job set statement (buyer language), who, stage (research, compare, buy, after_sale), language (two-letter ISO 639-1), marketScope (local, national, international), marketPlaces, businessFit (serves, does_not_serve, unknown), segments, topic, the tranche queries that express it, and the page that does the job or null.",
  "Stage meanings: research is learning about the problem; compare is weighing options or providers; buy is ready to act on an offer (for sale, price, book); after_sale is owning or using it.",
  "A job may have no page: set page to null. Do not classify a query as context or noise only because no page exists.",
  "language is the ISO 639-1 code the buyers search in for this job. market.scope is local, national or international; a local or national job must name its places.",
  "businessFit is serves, does_not_serve or unknown. Use unknown when the facts do not say; do not invent an offer or a page.",
  "queries is this cycle's tranche, not the whole query set: list the tranche queries that express this job. A later call assigns every tranche query to a verdict.",
  "Do not create a job for a query the business does not serve.",
  "story.segments is the owner-accepted trusted story with its segments in priority order. Each segment carries its key, name, desire (what its people want) and externalProblem (the external problem they face): read the desire and externalProblem, not only the key or name, to judge which segments a job or page serves. For every job set segments to the keys of every supplied story segment the job serves, highest-priority first; use [] when the job serves none and say why in the job's reason. Use only supplied segment keys; never invent one. If no story is supplied, set every job's segments to [] and return pages as [].",
  "A page or job serves a segment when that segment's people would land on it on their way to the offer, whether or not it was written for them alone. A page that serves several segments lists them all. [] means it serves none of them, never \"too broad to say\". A pattern lists every segment its records serve as a whole.",
  "pages is the story map of the site's indexable pages to the supplied trusted story. Every supplied inventory page carries url, path, title, h1 and wordCount: read each page's title and H1 to judge what the page is about and which audience it serves, including every individual article. When a story is supplied, every supplied indexable page must be covered exactly once, either by one pages entry or by one excludePaths entry. A pages entry is either an exact url entry for one supplied page or a pattern entry. A pattern covers catalog records and archives only: a pattern may match only pages whose pageTypeRules type is product or category (for example listings or products). Every other page, articles included, gets its own url entry. Before using a pattern, check every supplied page whose path matches it against your pageTypeRules. An exact url entry wins over a pattern entry. Two patterns must not both match the same page unless an exact url entry covers it. Each pages entry has exactly one of url (an exact supplied page URL) or pattern (a URL path glob containing *, for example /listings/*; it matches whole paths), segments (the story segment keys the page serves, highest-priority segment first; empty only when it serves none, as the rules above say), role (entry, guide, offer or action), next (the URL of a mapped page, or null only for an action page) and reason (why the page is mapped this way). Do not put both url and pattern on one entry.",
  "Role meanings: entry meets a reader who already has the problem (research and after_sale jobs); guide shows the business as the guide with proof, plan or comparison (compare jobs); offer sells one offer (buy jobs); action completes the call to action such as contact, booking or checkout, and has next null.",
  "excludePaths entries are { path, reason }: a URL path, a prefix ending with /, or a glob containing *, for pages excluded from the story map (legal, account, checkout, utility). Every exclusion must carry a reason. A page is either mapped or excluded, never both.",
  "Also return the site config: pageTypeRules (map the inventory's URL prefixes or path globs to home, service, category, product, blog or other; a more specific pattern wins; catalog record and archive patterns such as listings, product detail pages and categories must be typed product or category so a pattern may cover them; article and post patterns are blog; exclude legal, checkout, account, tag, pagination and search paths), excludePaths, and newsQueries (4 to 6 searches in the site language that find current news or regulation for this business).",
  "previous lists the job map in use, including the measured queries each job already owns. Revise it; do not replace it with a fresh guess. Keep a job whose carried queries still express it: verdicts from earlier cycles are carried forward and are not sent again, so a job may cite a query outside this cycle's tranche when previous lists it.",
  "Return exactly one JSON object: { summary, jobs: [{ slug, statement, who, stage, language, marketScope, marketPlaces, businessFit, segments, topic: { name, kind, intent, relevance, coverageKind, offerKey, needTerms, localIntent, actionHint }, queries, page, reason }], pages: [{ url, pattern, segments, role, next, reason }], pageTypeRules: [{ type, pattern }], excludePaths: [{ path, reason }], newsQueries: [] }. On each pages entry include either url or pattern, not both. Keep summary under 400 characters, each reason and actionHint under 200, at most 24 jobs.",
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

function parseStoryMapProposal(
  record: Record<string, unknown>,
  input: Pick<JobMapInput, "pages" | "story">,
  pageTypeRules: JobMap["pageTypeRules"]
): {
  pages: StoryMapPageEntry[];
  excludePaths: StoryMapExclusion[];
  issues: StoryMapIssue[];
} {
  const issues: StoryMapIssue[] = [];
  const excludePaths: StoryMapExclusion[] = [];
  for (const raw of Array.isArray(record.excludePaths) ? record.excludePaths : []) {
    if (typeof raw === "string") {
      issues.push({ title: raw || "excludePaths", reason: "exclusion must be an object with a path and a reason" });
      continue;
    }
    const row = asRecord(raw);
    const rawPath = text(row.path) ?? text(row.pattern);
    const reason = text(row.reason);
    if (!rawPath) {
      issues.push({ title: "excludePaths", reason: "exclusion is missing its path" });
      continue;
    }
    if (!reason) {
      issues.push({ title: rawPath, reason: "exclusion is missing a reason" });
      continue;
    }
    excludePaths.push({ path: normalizeRulePath(rawPath).slice(0, 300), reason: reason.slice(0, 300) });
  }

  const storySegments = Array.isArray(input.story?.segments) ? input.story.segments : [];
  const order = new Map(storySegments.map((segment, index) => [segment.key, index]));
  const hasStory = storySegments.length > 0;
  if (!hasStory) return { pages: [], excludePaths, issues };

  const inventory = input.pages.map((page) => {
    const url = page.url?.trim() || page.path;
    return { url, path: page.path, pathKey: storyMapPathKey(url) };
  });
  const findInventory = (value: string) => {
    const trimmed = value.trim();
    const exact = inventory.find((page) => page.url === trimmed || page.path === trimmed);
    if (exact) return exact;
    const key = storyMapPathKey(trimmed);
    return inventory.find((page) => page.pathKey === key) ?? null;
  };

  const pages: StoryMapPageEntry[] = [];
  const rawPages = Array.isArray(record.pages) ? record.pages : [];
  for (const [index, raw] of rawPages.entries()) {
    const row = asRecord(raw);
    const rawUrl = text(row.url);
    const rawPattern = text(row.pattern);
    const issueTitle = rawUrl ?? rawPattern ?? `pages[${index}]`;
    if ((rawUrl && rawPattern) || (!rawUrl && !rawPattern)) {
      issues.push({ title: issueTitle, reason: "a page entry needs exactly one of url or pattern" });
      continue;
    }
    let url: string | undefined;
    let pattern: string | undefined;
    if (rawUrl) {
      const page = findInventory(rawUrl);
      if (!page) {
        issues.push({ title: rawUrl, reason: "url is not an indexable page in the latest crawl" });
        continue;
      }
      url = page.url;
    } else if (rawPattern) {
      if (!rawPattern.startsWith("/") && !/^https?:\/\//i.test(rawPattern)) {
        issues.push({ title: rawPattern, reason: "pattern must be a URL path or path glob starting with /" });
        continue;
      }
      pattern = normalizeRulePath(rawPattern).slice(0, 300);
    }

    if (!Array.isArray(row.segments)) {
      issues.push({ title: issueTitle, reason: "segments must be an array of story segment keys" });
      continue;
    }
    const segments: string[] = [];
    let invalidSegment = false;
    for (const entry of row.segments) {
      if (typeof entry !== "string" || !entry.trim()) {
        issues.push({ title: issueTitle, reason: "segment key is empty" });
        invalidSegment = true;
        continue;
      }
      const key = entry.trim();
      if (!order.has(key)) {
        issues.push({ title: issueTitle, reason: `segment "${key}" is not a key of the trusted story` });
        invalidSegment = true;
        continue;
      }
      if (!segments.includes(key)) segments.push(key);
    }
    if (invalidSegment) continue;
    segments.sort((left, right) => (order.get(left) ?? 0) - (order.get(right) ?? 0));

    const role = text(row.role)?.toLowerCase() as StoryMapRole | null;
    if (!role || !STORY_MAP_ROLES.includes(role)) {
      issues.push({ title: issueTitle, reason: "role must be entry, guide, offer or action" });
      continue;
    }
    const reason = text(row.reason);
    if (!reason) {
      issues.push({ title: issueTitle, reason: "page entry is missing a reason" });
      continue;
    }
    let next = text(row.next);
    if (role === "action") {
      if (next) {
        issues.push({ title: issueTitle, reason: "an action page has no next page" });
        next = null;
      }
    }
    pages.push({
      ...(url ? { url } : { pattern }),
      segments,
      role,
      next,
      reason: reason.slice(0, 300),
    });
  }

  // A pattern covers catalog records and archives only: every supplied page
  // whose path it matches must be type product or category under this call's
  // pageTypeRules. Drop an invalid pattern and name the pattern and the page
  // types it matched.
  const typedPages: StoryMapPageEntry[] = [];
  for (const entry of pages) {
    if (!entry.pattern) {
      typedPages.push(entry);
      continue;
    }
    const matched = inventory.filter((page) => storyMapRuleMatches(entry.pattern as string, page.pathKey));
    const pageTypes = [...new Set(matched.map((page) => pageTypeFromRules(page.path, pageTypeRules)))].sort();
    if (pageTypes.some((type) => type !== "product" && type !== "category")) {
      issues.push({
        title: entry.pattern,
        reason: `pattern ${entry.pattern} matched page types ${pageTypes.join(", ")}; a pattern may cover only product and category pages`,
      });
      continue;
    }
    typedPages.push(entry);
  }
  pages.length = 0;
  pages.push(...typedPages);

  // Coverage: every indexable page belongs to exactly one page entry or exclusion.
  const mapForCoverage = { pages, excludePaths };
  for (const page of inventory) {
    const resolution = resolveStoryMapPage(mapForCoverage, page.url);
    if (resolution.kind === "uncovered") {
      issues.push({ title: page.url, reason: "not covered by any pages[] or excludePaths entry" });
    } else if (resolution.kind === "ambiguous") {
      issues.push({
        title: page.url,
        reason: `matches more than one rule without an exact url entry: ${resolution.matches.join(", ")}`,
      });
    }
  }

  // `next` must name a mapped page; action pages already have next null.
  for (const entry of pages) {
    const title = entry.url ?? entry.pattern ?? "page";
    if (entry.role === "action") continue;
    if (!entry.next) {
      issues.push({ title, reason: `${entry.role} page needs next set to the URL of a mapped page` });
      continue;
    }
    const target = findInventory(entry.next);
    if (!target) {
      issues.push({ title, reason: `next "${entry.next}" is not an indexable page in the latest crawl` });
      entry.next = null;
      continue;
    }
    const resolution = resolveStoryMapPage(mapForCoverage, target.url);
    if (resolution.kind !== "mapped") {
      issues.push({ title, reason: `next "${entry.next}" is not a mapped page` });
      entry.next = null;
      continue;
    }
    entry.next = target.url;
  }

  return { pages, excludePaths, issues };
}

export function parseJobMap(
  record: Record<string, unknown>,
  input: Pick<JobMapInput, "pages" | "queries" | "offers" | "story">,
  meta: { proposedBy: "ai" | "human"; model: string | null; generatedAt?: string },
  tranche?: Array<{ query: string; impressions: number; volume: number | null }>,
  citeable?: Array<{ query: string; impressions: number; volume: number | null }>
): { jobMap: JobMap; rejected: Array<{ title: string; reason: string }> } {
  const rejected: Array<{ title: string; reason: string }> = [];
  const storyMapIssues: StoryMapIssue[] = [];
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
    if (queries.length === 0) {
      rejected.push({ title: statement, reason: "cites no measured query" });
      continue;
    }
    const jobReason = text(row.reason)?.slice(0, 400) ?? "";
    const segments: string[] = [];
    if (storySegmentKeys.size > 0) {
      if (!Array.isArray(row.segments)) {
        storyMapIssues.push({ title: `job ${slug}`, reason: "segments must be an array of story segment keys" });
      } else {
        for (const rawKey of row.segments) {
          if (typeof rawKey !== "string" || !rawKey.trim()) {
            storyMapIssues.push({ title: `job ${slug}`, reason: "segment key is empty" });
            continue;
          }
          const key = rawKey.trim();
          if (!storySegmentKeys.has(key)) {
            storyMapIssues.push({ title: `job ${slug}`, reason: `segment "${key}" is not a key of the trusted story` });
            continue;
          }
          if (!segments.includes(key)) segments.push(key);
        }
        segments.sort((left, right) => (storySegmentOrder.get(left) ?? 0) - (storySegmentOrder.get(right) ?? 0));
      }
      if (segments.length === 0 && !jobReason) {
        storyMapIssues.push({ title: `job ${slug}`, reason: "job serves no segment and its reason does not say why" });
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
  const parsedStoryMap = parseStoryMapProposal(record, input, pageTypeRules);
  storyMapIssues.push(...parsedStoryMap.issues);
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
      pages: parsedStoryMap.pages,
      excludePaths: parsedStoryMap.excludePaths,
      storyMapIssues,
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
  };
}

function pageKey(path: string, pages: Array<{ url?: string; path: string }>): string {
  const target = pageReferenceKey(path);
  const found = pages.find((page) => pageReferenceKey(page.path) === target || (page.url && pageReferenceKey(page.url) === target));
  return found?.path ?? path;
}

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
};

export async function proposeJobMap(
  input: JobMapInput
): Promise<{
  jobMap: JobMap | null;
  rejected: Array<{ title: string; reason: string }>;
  unassigned: string[];
  error: string | null;
  model: string | null;
  /** Story-map contract failures after the first proposal. */
  storyMapIssuesBefore: StoryMapIssue[];
  /** Story-map contract failures stored with the final map. */
  storyMapIssues: StoryMapIssue[];
  /** Timing of the job-map proposal call(s). */
  jobMapCall?: JobMapCallInfo;
}> {
  const config = contentWriterConfig();
  if (!config) return { jobMap: null, rejected: [], unassigned: [], error: "No model account is configured (host LLM chain or CONTENT_LLM_API_KEY)", model: null, storyMapIssuesBefore: [], storyMapIssues: [] };
  if (input.queries.length === 0) return { jobMap: null, rejected: [], unassigned: [], error: "no measured query to model", model: null, storyMapIssuesBefore: [], storyMapIssues: [] };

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

  // Phase 1: the jobs, site config and story map. One streamed call.
  const jobMapCall: JobMapCallInfo = {
    firstDurationMs: 0,
    totalDurationMs: 0,
    calls: 0,
    attempts: 0,
    reproposed: false,
  };
  const jobsRun = async (extra?: Record<string, unknown>) => {
    const startedAt = Date.now();
    jobMapCall.calls += 1;
    try {
      const parsed = await chatJson({
        config,
        system: `${SYSTEM}\nThis call decides the jobs, site config and story map only. Do not return verdicts; a later call assigns the tranche in batches.`,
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
  let storyMapIssuesBefore: StoryMapIssue[] = [];
  let error: string | null = null;
  const carriedDemandJobs = new Set(
    selection.carried.filter((verdict) => verdict.verdict === "demand" && verdict.job).map((verdict) => verdict.job as string)
  );
  try {
    jobsResult = await jobsRun();
    storyMapIssuesBefore = jobsResult.jobMap.storyMapIssues;
    const missingCarried = [...carriedDemandJobs].filter(
      (slug) => !jobsResult?.jobMap.jobs.some((job) => job.slug === slug)
    );
    if (
      jobsResult.jobMap.jobs.length === 0 ||
      jobsResult.rejected.length > 0 ||
      missingCarried.length > 0 ||
      jobsResult.jobMap.storyMapIssues.length > 0
    ) {
      jobMapCall.reproposed = true;
      const corrected = await jobsRun({
        reason: "The first job proposal was incomplete or failed the story-map contract.",
        rejected: [
          ...jobsResult.rejected,
          ...missingCarried.map((slug) => ({
            title: slug,
            reason: "this job still owns judged demand carried from a previous cycle; keep it or explain why that demand is no longer served",
          })),
        ],
        storyMapIssues: jobsResult.jobMap.storyMapIssues,
        instruction: "Return the complete job list and story map. Every job needs the topic contract, a supplied offer key and a measured query it expresses. Every indexable page must be covered exactly once by a pages[] entry or an excludePaths entry; fix every listed story-map issue.",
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
      storyMapIssuesBefore,
      storyMapIssues: jobsResult?.jobMap.storyMapIssues ?? [],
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
      storyMapIssuesBefore,
      storyMapIssues: jobsResult.jobMap.storyMapIssues,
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
    storyMapIssuesBefore,
    storyMapIssues: jobMap.storyMapIssues,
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
  return {
    ...(record as unknown as JobMap),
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
    pages: Array.isArray(record.pages)
      ? (record.pages as unknown[]).flatMap((raw): StoryMapPageEntry[] => {
          const row = asRecord(raw);
          const url = text(row.url);
          const pattern = text(row.pattern);
          const role = text(row.role)?.toLowerCase() as StoryMapRole | null;
          if ((!url && !pattern) || (url && pattern) || !role || !STORY_MAP_ROLES.includes(role)) return [];
          return [{
            ...(url ? { url } : { pattern: pattern as string }),
            segments: Array.isArray(row.segments)
              ? [...new Set(row.segments.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0).map((entry) => entry.trim()))]
              : [],
            role,
            next: text(row.next),
            reason: text(row.reason) ?? "",
          }];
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
    storyMapIssues: Array.isArray(record.storyMapIssues)
      ? (record.storyMapIssues as unknown[]).flatMap((raw) => {
          const row = asRecord(raw);
          const title = text(row.title);
          const reason = text(row.reason);
          return title && reason ? [{ title, reason }] : [];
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
