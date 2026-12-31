import { cleanQuery } from "@/lib/funnel/query-hygiene";
import { randomUUID } from "node:crypto";

import type { Prisma, PrismaClient } from "@prisma/client";
import { lockActiveSite } from "@/lib/projects/site-ownership";

import { resolveDataForSeoLocale } from "@/lib/dataforseo/client";
import {
  collectKeywordDiscovery,
  collectKeywordMetrics,
  collectSerpSnapshots,
  DISCOVERY_PRODUCTS,
  type DiscoveryProduct,
  type BundleCollectionContext,
  type CollectionInput,
  type CollectionOutput,
} from "@/lib/dataforseo/collection";
import {
  collectGoogleAiOverviews,
  type GoogleAiOverviewCollectionInput,
  type GoogleAiOverviewCollectionOutput,
} from "@/lib/dataforseo/google-ai-overview-collection";
import { DATAFORSEO_LOCATION_CODES } from "@/lib/dataforseo/locale";
import { backfillSiteEvidence, type BackfillResult } from "@/lib/funnel/backfill";
import { ConnectorError } from "@/lib/connectors/service";
import {
  bridgeBusinessKnowledgeToEvidence,
  type BusinessKnowledgeBridgeResult,
} from "@/lib/projects/business-knowledge-evidence";
import { demandCandidateSince, researchCandidateQueries } from "@/lib/research/demand-candidates";
import { collectCompetitiveMeasurements } from "@/lib/research/competitive-collection";
import { activeBundleWhere, requireBundlePurchase, type BundleAuthority } from "./bundle-authority";
import { bundleKey, matchesBundleDomain } from "@/lib/research/schedule";
import { fetchGoogleNewsRssSearch } from "@/lib/research/providers/google-news-rss";
import type { ResearchProviderSource } from "@/lib/research/providers/types";
import { saveResearchSources } from "@/lib/research/service";
import type { ResearchSourceInput } from "@/lib/research/types";
import { effectiveMonthlyAllowance, usesDefaultAllowance } from "@/lib/billing/budget-defaults";
import { businessKnowledgeFields, providerCountry, resolveSiteContext, type SiteContext } from "@/lib/site/context";
import { parseMarketScope } from "@/lib/site/market-scope";
import { alpha2ForGscCountry, countrySplit, measureMarket, type MeasuredMarket } from "@/lib/research/measured-market";
import {
  proposeDiscoverySeeds,
  type DiscoverySeedInput,
  type DiscoverySeedResult,
} from "@/lib/research/discovery-seeds";
import {
  isBrandTopic,
  taxonomyFromConstraints,
  queryMatchesTaxonomy,
  queryMatchesTopics,
  type TopicTaxonomy,
} from "@/lib/research/topic-taxonomy";
import { canonicalKeyword } from "@/lib/research/keyword-identity";
import { attributedSerp, type AeoQuestionEvidence } from "./search-observations";
import { TIMELY_WINDOW_DAYS as TIMELY_NEWS_DAYS } from "@/lib/research/opportunity-drafting";

/**
 * One monthly evidence bundle per site.
 *
 * This is the Phase 1 thin slice: collect the evidence an SEO needs for one
 * month, store it in the existing tables, record what it cost, and make a second
 * run for the same site/month return the receipt without paying twice.
 *
 * It deliberately does not generate opportunities, call an LLM for proposals,
 * build packets, score anything or touch the board. The bundle is an input.
 */

export type BundleDb = PrismaClient;

export type BundleCaps = {
  /** Target 20–40. */
  keywordQueries: number;
  /** Seeds for keyword discovery; each seed buys two Labs calls. */
  discoverySeeds: number;
  /** Target 10. */
  serpQueries: number;
  /** Target 10–20. */
  aeoQuestions: number;
  /** Target 10–20. */
  newsItems: number;
  /** Hard ceiling for the whole bundle, before any paid call. */
  capMicros: number;
};

/**
 * Share of the keyword cap reserved for demand research observed. Proven Search
 * Console demand keeps the rest of the monthly rotation; without a reservation a
 * site with more queries than the cap would never buy a research form at all.
 */
export const RESEARCH_CANDIDATE_RESERVE_SHARE = 0.2;

export const DEFAULT_BUNDLE_CAPS: BundleCaps = {
  keywordQueries: 30,
  // Discovery is the part that lets a site with no Search Console history get a
  // query universe at all. Two Labs calls per seed, so six seeds is about $0.14.
  discoverySeeds: 6,
  serpQueries: 10,
  aeoQuestions: 12,
  newsItems: 20,
  // $0.30 covers a full bundle: 30 keyword queries, 6 discovery seeds, 10 SERPs
  // and 12 AI Overviews. The monthly allowance ($1 default) still governs.
  capMicros: 300_000,
};

/** Conservative unit prices; the provider receipt is the source of truth. */
export const BUNDLE_COST_ESTIMATES = {
  keywordPerQueryMicros: 1_500,
  keywordBatchSize: 20,
  keywordMinBatchMicros: 12_000,
  // Measured 2026-11-24 from `RawProviderResponse`: a depth-20 organic SERP is
  // 4,000 micros ($0.004), not the 2,000 a depth-10 call used to cost. The
  // estimate is a budget guard and must not understate the real price, or a
  // bundle passes its own check and then overspends.
  serpPerQueryMicros: 4_000,
  aiOverviewPerQuestionMicros: 2_500,
  discoveryPerSourceMicros: 12_000,
} as const;

export type BundleLocale = {
  language: string;
  languageCode: string;
  /**
   * The market the priced sections are scoped to, or null when none could be named.
   *
   * A null market is not a failure. Every paid call needs a DataForSEO location, but
   * keyword *discovery* and the model's own seed proposal need only a language and what
   * the business says about itself — so a site with no measurable audience can still
   * learn what it should be competing for. Refusing the whole bundle threw that work
   * away with the priced half, which is how a brand-new site ended up with no research
   * at all (see `unresolved` below).
   */
  country: string | null;
  locationCode: number | null;
  /**
   * Which fact chose the market, so a wrong locale is visible in the report.
   *
   * `measured` means no one stated a market and the audience's own recorded country
   * split supplied it. It is deliberately distinguishable from `audience` and `business`:
   * an inferred market must never read as a stated one.
   *
   * `unresolved` means nothing named a market and the audience could not measurably
   * supply one. The priced sections are then skipped, not guessed.
   */
  marketSource: "override" | "audience" | "business" | "measured" | "unresolved";
  /**
   * Why the market is unresolved, in the owner's terms, when `marketSource` is
   * `unresolved`. Null otherwise.
   */
  unresolved: string | null;
  fallback?: unknown;
};

export type BundleRunSummary = {
  id: string;
  status: string;
  createdAt: string | null;
  updatedAt: string | null;
  completedAt: string | null;
  costMicros: number;
  sourceCount: number;
};

export type BundleBudget = {
  period: string;
  currency: string;
  timeZone: string;
  allowanceMicros: number;
  committedMicros: number;
  remainingMicros: number;
  /** True when the project sets no allowance and the default applies. */
  defaulted: boolean;
};

type DiscoveryCall = { seed: string; product: DiscoveryProduct };
type ApprovedSelections = Pick<BundlePlan["selected"], "keywordQueries" | "serpQueries" | "discoverySeeds" | "aeoQuestions">;

export type PlannedPaidCall = {
  section: "keyword_metrics" | "keyword_discovery" | "serp_snapshots" | "aeo_geo";
  operation: string;
  units: string[];
  estimatedMicros: number;
};

export type BundlePlan = {
  siteId: string;
  projectId: string;
  domain: string;
  month: string;
  idempotencyKey: string;
  locale: BundleLocale;
  caps: BundleCaps;
  brand: string | null;
  selected: {
    keywordQueries: string[];
    researchCandidateEvidence: Array<{ query: string; evidenceId: string; locale: string }>;
    discoverySeeds: string[];
    serpQueries: string[];
    aeoQuestions: string[];
    aeoQuestionEvidence: Array<{ question: string; evidenceId: string; rawResponseId: string; query: string }>;
    newsQueries: string[];
  };
  /** Deferred from the research reserve. Other channels can observe the same phrase. */
  researchDeferred: Array<{
    query: string;
    reason: "no_approved_topic_claim" | "scope_or_provenance_excluded";
  }>;
  reuse: {
    keywordQueries: string[];
    discoverySeeds: string[];
    discoverySources: DiscoveryCall[];
    serpQueries: string[];
    aeoQuestions: string[];
  };
  missing: {
    keywordQueries: string[];
    discoverySeeds: string[];
    discoverySources: DiscoveryCall[];
    serpQueries: string[];
    aeoQuestions: string[];
  };
  /** Who chose the discovery seeds, and why the fallback was used if it was. */
  discovery: { source: "model" | "none"; model: string | null; error: string | null };
  /** What the paid caps left out, counted rather than dropped in silence. */
  coverage: {
    keywordQueriesAvailable: number;
    unmeasuredKeywordQueries: number;
    keywordQueriesOmitted: number;
    serpQueriesOmitted: number;
    discoverySeedsOmitted: number;
    discoverySeedsExcluded: number;
    queriesDroppedTooLong: number;
    /** Audience markets the owner declared that this bundle did not measure. */
    unmeasuredMarkets: string[];
    /** Candidate queries excluded by the approved taxonomy or the map review. */
    offTopicQueries: number;
    reviewExcludedQueries: number;
    /** False when no taxonomy is approved yet, so every query was ranked. */
    taxonomyApplied: boolean;
    /** Demand forms research observed in the window, before the taxonomy gate. */
    researchCandidateQueries: number;
    /** Forms an approved topic claims: the ones eligible for paid measurement. */
    researchCandidatesClaimed: number;
    /** Forms no approved topic claims, so they were not measured. */
    researchCandidatesUnclaimed: number;
    /** Claimed forms reserved inside this month's keyword cap. */
    researchCandidatesReserved: number;
    /** Claimed forms the named reserve bound left out. */
    researchCandidatesOmitted: number;
    researchCandidatesScopeExcluded: number;
    /** Attributed, scoped People Also Ask questions available before the AEO cap. */
    aeoQuestionsAvailable: number;
    /** Eligible PAA questions omitted by the AEO cap. */
    aeoQuestionsOmitted: number;
    /** Question candidates rejected for missing/invalid provider, locale or query attribution. */
    aeoQuestionEvidenceExcluded: number;
    /** Attributed questions rejected by the approved topic taxonomy. */
    aeoQuestionsOffTopic: number;
    /** Duplicate question strings folded before applying the cap. */
    aeoQuestionsDeduplicated: number;
  };
  paidCalls: PlannedPaidCall[];
  estimatedMicros: number;
  budget: BundleBudget;
  credentials: boolean;
  existingRun: BundleRunSummary | null;
  warnings: string[];
  storage: Array<{ table: string; purpose: string }>;
};

export type BundleSectionName =
  | "business_knowledge"
  | "crawl"
  | "gsc"
  | "keyword_metrics"
  | "keyword_discovery"
  | "serp_snapshots"
  | "aeo_geo"
  | "competitive"
  | "news_events";

export type BundleSectionResult = {
  name: BundleSectionName;
  status: "stored" | "reused" | "skipped" | "failed";
  stored: number;
  reused: number;
  /** Requests dispatched by this section in this attempt, including unknown charges. */
  paidCalls?: number;
  costMicros: number;
  /** Included in the budget debit while provider costs are unknown. */
  uncertainMicros?: number;
  evidenceIds: string[];
  /** Some units failed or were skipped, but the section still stored evidence. */
  partial?: boolean;
  detail?: unknown;
  error?: string;
};

export type BundleReceipt = {
  runId: string;
  status: string;
  idempotencyKey: string;
  month: string | null;
  costMicros: number;
  completedAt: string | null;
  sourceCount: number;
  report: unknown;
};

/** Maximum UTF-8 JSON size of a receipt returned to a caller (stored reports are not changed). */
export const BUNDLE_RECEIPT_MAX_BYTES = 64 * 1024;

export type BundleResult = {
  status: "planned" | "completed" | "partial" | "failed" | "existing" | "refused";
  exitCode: number;
  plan: BundlePlan;
  runId: string | null;
  receipt: BundleReceipt | null;
  sections: BundleSectionResult[];
  totalCostMicros: number;
  paidCalls: number;
  error?: string;
};

export type BundleDeps = {
  collectCompetitive: typeof collectCompetitiveMeasurements;
  proposeDiscoverySeeds: (input: DiscoverySeedInput) => Promise<DiscoverySeedResult>;
  collectKeywordMetrics: (db: BundleDb, input: CollectionInput) => Promise<CollectionOutput>;
  collectKeywordDiscovery: (db: BundleDb, input: CollectionInput) => Promise<CollectionOutput>;
  collectSerpSnapshots: (db: BundleDb, input: CollectionInput) => Promise<CollectionOutput>;
  collectAiOverviews: (
    db: BundleDb,
    input: GoogleAiOverviewCollectionInput
  ) => Promise<GoogleAiOverviewCollectionOutput>;
  backfill: (db: BundleDb, siteId: string, opts: { projectId: string }) => Promise<BackfillResult>;
  bridgeKnowledge: (
    db: BundleDb,
    opts: { projectId: string; siteId: string }
  ) => Promise<BusinessKnowledgeBridgeResult>;
  fetchNews: (input: {
    query: string;
    limit?: number;
    language?: string;
    country?: string;
    recencyDays?: number;
  }) => Promise<ResearchProviderSource[]>;
  saveNews: (runId: string, sources: ResearchSourceInput[], authority: BundleAuthority) => Promise<Array<{ id: string }>>;
  resolveLocale: (
    projectId: string,
    language: string,
    country: string
  ) => Promise<{
    language?: string;
    languageCode: string;
    country?: string;
    locationCode: number;
    fallback?: unknown;
  }>;
  hasCredentials: (db: BundleDb, projectId: string) => Promise<boolean>;
};

export const defaultBundleDeps: BundleDeps = {
  collectCompetitive: collectCompetitiveMeasurements,
  proposeDiscoverySeeds,
  collectKeywordMetrics,
  collectKeywordDiscovery,
  collectSerpSnapshots,
  collectAiOverviews: collectGoogleAiOverviews,
  backfill: backfillSiteEvidence,
  bridgeKnowledge: bridgeBusinessKnowledgeToEvidence,
  fetchNews: fetchGoogleNewsRssSearch,
  saveNews: saveResearchSources,
  resolveLocale: resolveDataForSeoLocale,
  hasCredentials: hasDataForSeoCredentials,
};

export class BundleError extends Error {
  constructor(message: string, readonly exitCode: number) {
    super(message);
    this.name = "BundleError";
  }
}

export class BundleApprovalError extends BundleError {
  constructor() {
    super("--execute requires --approval <reference>", 2);
  }
}

export class BundleCapError extends BundleError {
  constructor(message: string) {
    super(message, 3);
  }
}

export class BundleCredentialsError extends BundleError {
  constructor() {
    super("DataForSEO credentials are not configured for this project", 4);
  }
}

export function resolveBundleCaps(input: Partial<BundleCaps> = {}): BundleCaps {
  const caps: BundleCaps = { ...DEFAULT_BUNDLE_CAPS };
  for (const [name, value] of Object.entries(input)) {
    if (value === undefined) continue;
    (caps as Record<string, number>)[name] = value;
  }
  for (const [name, value] of Object.entries(caps)) {
    if (!Number.isFinite(value) || value <= 0) throw new BundleError(`cap ${name} must be a positive number`, 2);
  }
  if (caps.keywordQueries > 40) throw new BundleError("keywordQueries cap cannot exceed 40", 2);
  if (caps.discoverySeeds > 20) throw new BundleError("discoverySeeds cap cannot exceed 20", 2);
  if (caps.serpQueries > 10) throw new BundleError("serpQueries cap cannot exceed 10", 2);
  if (caps.aeoQuestions > 20) throw new BundleError("aeoQuestions cap cannot exceed 20", 2);
  if (caps.newsItems > 20) throw new BundleError("newsItems cap cannot exceed 20", 2);
  return {
    keywordQueries: Math.floor(caps.keywordQueries),
    discoverySeeds: Math.floor(caps.discoverySeeds),
    serpQueries: Math.floor(caps.serpQueries),
    aeoQuestions: Math.floor(caps.aeoQuestions),
    newsItems: Math.floor(caps.newsItems),
    capMicros: Math.floor(caps.capMicros),
  };
}

export function normalizeMonth(value: string | undefined, now: Date): string {
  const month = value?.trim() || now.toISOString().slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new BundleError("--month must be YYYY-MM", 2);
  return month;
}

export function monthStartUtc(month: string): Date {
  const [year, monthNumber] = month.split("-").map(Number);
  return new Date(Date.UTC(year, monthNumber - 1, 1, 0, 0, 0, 0));
}

export function monthEndUtc(month: string): Date {
  const [year, monthNumber] = month.split("-").map(Number);
  return new Date(Date.UTC(year, monthNumber, 1, 0, 0, 0, 0));
}

export function budgetPeriod(timeZone: string, now: Date): string {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit" }).formatToParts(now);
  } catch {
    throw new BundleError(`research budget timezone "${timeZone}" is invalid`, 2);
  }
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  if (!year || !month) throw new BundleError("could not calculate the research budget period", 1);
  return `${year}-${month}`;
}

export function estimateKeywordBatchMicros(count: number): number {
  return Math.max(
    BUNDLE_COST_ESTIMATES.keywordMinBatchMicros,
    count * BUNDLE_COST_ESTIMATES.keywordPerQueryMicros
  );
}

export function planPaidCalls(input: {
  keywordQueries: string[];
  discoverySources?: DiscoveryCall[];
  serpQueries: string[];
  aeoQuestions: string[];
}): PlannedPaidCall[] {
  const calls: PlannedPaidCall[] = [];
  for (const batch of chunk(input.keywordQueries, BUNDLE_COST_ESTIMATES.keywordBatchSize)) {
    calls.push({
      section: "keyword_metrics",
      operation: "dataforseo:keyword_metrics",
      units: batch,
      estimatedMicros: estimateKeywordBatchMicros(batch.length),
    });
  }
  for (const { seed, product } of input.discoverySources ?? []) {
    calls.push({
      section: "keyword_discovery",
      operation: `dataforseo:${product}`,
      units: [seed],
      estimatedMicros: BUNDLE_COST_ESTIMATES.discoveryPerSourceMicros,
    });
  }
  for (const query of input.serpQueries) {
    calls.push({
      section: "serp_snapshots",
      operation: "dataforseo:serp_snapshot",
      units: [query],
      estimatedMicros: BUNDLE_COST_ESTIMATES.serpPerQueryMicros,
    });
  }
  for (const question of input.aeoQuestions) {
    calls.push({
      section: "aeo_geo",
      operation: "dataforseo:ai_overview",
      units: [question],
      estimatedMicros: BUNDLE_COST_ESTIMATES.aiOverviewPerQuestionMicros,
    });
  }
  return calls;
}

export function withinBundleCap(spentMicros: number, estimateMicros: number, capMicros: number): boolean {
  return spentMicros + estimateMicros <= capMicros;
}

/**
 * Search Console queries longer than this are questions, not keyword phrases,
 * and the keyword API returns no volume for them. They are still real demand,
 * so the count is reported rather than dropped in silence.
 */
const MAX_KEYWORD_QUERY_LENGTH = 120;

export function rankQueries(
  rows: Array<{ dimensions: unknown; metrics: unknown }>
): string[] {
  return rankQueriesWithStats(rows).queries;
}

export function rankQueriesWithStats(
  rows: Array<{ dimensions: unknown; metrics: unknown }>
): { queries: string[]; droppedTooLong: number } {
  const byQuery = new Map<string, { query: string; impressions: number }>();
  let droppedTooLong = 0;
  for (const row of rows) {
    const dimensions = asRecord(row.dimensions);
    const rawQuery = stringValue(dimensions.query);
    if (!rawQuery) continue;
    const query = cleanQuery(rawQuery);
    if (!query) continue;
    if (query.length > MAX_KEYWORD_QUERY_LENGTH) {
      droppedTooLong += 1;
      continue;
    }
    if (dimensions.windowRole === "previous") continue;
    const metrics = asRecord(row.metrics);
    const impressions = Number(asRecord(metrics["first_party:impressions"]).value ?? 0);
    const key = normalizePhrase(query);
    const current = byQuery.get(key);
    if (current) current.impressions += Number.isFinite(impressions) ? impressions : 0;
    else byQuery.set(key, { query, impressions: Number.isFinite(impressions) ? impressions : 0 });
  }
  const queries = [...byQuery.values()]
    .sort((a, b) => b.impressions - a.impressions || a.query.localeCompare(b.query))
    .map((entry) => entry.query);
  return { queries, droppedTooLong };
}

/**
 * Which queries this month's bundle buys. A paid cap is a budget, not a rule
 * about what exists: queries that have never had volume data go first, in
 * impression order, so the head is covered now and the tail rotates in over
 * following months instead of being excluded forever. Anything left out is
 * counted, never silent.
 */
export function selectQueriesForBundle(
  ranked: string[],
  measured: Set<string>,
  cap: number
): { selected: string[]; omitted: number; unmeasuredBefore: number } {
  const unmeasured = ranked.filter((query) => !measured.has(normalizePhrase(query)));
  const alreadyMeasured = ranked.filter((query) => measured.has(normalizePhrase(query)));
  const selected = [...unmeasured, ...alreadyMeasured].slice(0, cap);
  return {
    selected,
    omitted: Math.max(0, ranked.length - selected.length),
    unmeasuredBefore: unmeasured.length,
  };
}

/**
 * Merge the candidate pool for the keyword cap.
 *
 * A named share of the cap is reserved for forms research observed, because a
 * site with more Search Console queries than the cap would otherwise never buy
 * one. The remaining places go to in-market demand and other eligible forms.
 */
export function planKeywordCandidates(input: {
  researchClaimed: string[];
  inMarket: string[];
  cap: number;
}): { ordered: string[]; researchReserved: number; researchOmitted: number } {
  const reserve = Math.min(
    input.researchClaimed.length,
    Math.max(1, Math.floor(input.cap * RESEARCH_CANDIDATE_RESERVE_SHARE))
  );
  const reserved = input.researchClaimed.slice(0, reserve);
  const remaining = input.researchClaimed.slice(reserve);
  const seen = new Set<string>();
  const ordered = [...reserved, ...input.inMarket, ...remaining].filter((query) => {
    const key = normalizePhrase(query);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { ordered, researchReserved: reserved.length, researchOmitted: remaining.length };
}

/** Rotate unmeasured market queries first. Stable ties retain the input order. */
export function selectSerpQueries(input: {
  ranked: string[];
  measured: Set<string>;
  cap: number;
  volume: (query: string) => number;
  impressions: (query: string) => number;
  isBrand: (query: string) => boolean;
}): { selected: string[]; omitted: number; brandSkipped: number; unmeasuredBefore: number } {
  const nonBrand = input.ranked.filter((query) => !input.isBrand(query));
  const candidates = distinctPhrases(nonBrand).sort((a, b) =>
    input.volume(b) - input.volume(a) || input.impressions(b) - input.impressions(a));
  return {
    ...selectQueriesForBundle(candidates, input.measured, input.cap),
    brandSkipped: input.ranked.length - nonBrand.length,
  };
}

function distinctPhrases(phrases: string[]): string[] {
  const seen = new Set<string>();
  return phrases.filter((phrase) => {
    const key = canonicalKeyword(phrase);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export type { AeoQuestionEvidence } from "./search-observations";

export type SelectedAeoQuestion = {
  question: string;
  evidenceId: string;
  rawResponseId: string;
  query: string;
};

export function selectAeoQuestions(
  evidence: AeoQuestionEvidence[],
  locale: string,
  cap: number,
  taxonomy: TopicTaxonomy | null,
  allowedByReview: (query: string) => boolean = () => true,
  approvedQuestions?: ReadonlySet<string>,
): {
  selected: SelectedAeoQuestion[];
  available: number;
  omitted: number;
  evidenceExcluded: number;
  offTopic: number;
  deduplicated: number;
} {
  const attributed: SelectedAeoQuestion[] = [];
  let evidenceExcluded = 0;
  let offTopic = 0;
  let deduplicated = 0;
  const seen = new Set<string>();
  const rows = [...evidence].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  for (const row of rows) {
    const serp = attributedSerp(row, locale);
    if (!serp || !Array.isArray(serp.payload.peopleAlsoAsk)) {
      evidenceExcluded += 1;
      continue;
    }
    const { query, rawResponseId } = serp;
    // A vetoed source must not claim a duplicate seen in an eligible SERP.
    if (!allowedByReview(query)) continue;
    for (const item of serp.payload.peopleAlsoAsk) {
      const question = stringValue(asRecord(item).question);
      if (!question?.trim()) continue;
      if (!allowedByReview(question) || (approvedQuestions && !approvedQuestions.has(question))) continue;
      if (taxonomy && !queryMatchesTaxonomy(taxonomy, question)) {
        offTopic += 1;
        continue;
      }
      const key = normalizePhrase(question);
      if (!key || seen.has(key)) {
        if (key) deduplicated += 1;
        continue;
      }
      seen.add(key);
      attributed.push({ question, evidenceId: row.id, rawResponseId, query });
    }
  }
  const selected = attributed.slice(0, Math.max(0, cap));
  return {
    selected,
    available: attributed.length,
    omitted: Math.max(0, attributed.length - selected.length),
    evidenceExcluded,
    offTopic,
    deduplicated,
  };
}

export function buildNewsQueries(
  input: {
    businessName?: string | null;
    services?: string[];
    location?: string | null;
    serviceArea?: string[];
    domain: string;
  }
): string[] {
  const queries: string[] = [];
  const add = (value: string | null | undefined) => {
    const query = value?.trim();
    if (!query || query.length < 3) return;
    if (queries.some((existing) => normalizePhrase(existing) === normalizePhrase(query))) return;
    queries.push(query);
  };
  if (input.businessName) add(`"${input.businessName}"`);
  // A one-word service ("Buy", "Rent") is a navigation label, not a phrase:
  // quoting it forces an exact match and returns unrelated pages.
  const phrase = (service: string) => (service.trim().includes(" ") ? `"${service}"` : service);
  const place = input.location ?? input.serviceArea?.[0] ?? null;
  const area = input.serviceArea?.[0] ?? null;
  const services = input.services ?? [];
  for (const service of services) {
    add(place ? `${phrase(service)} ${place}` : phrase(service));
  }
  // The business location is narrow. The service area is where the audience
  // actually reads the trade press, so it gets its own pass.
  for (const service of services) {
    if (area && area !== place) add(`${phrase(service)} ${area}`);
  }
  if (queries.length === 0) add(input.domain.replace(/^www\./, ""));
  // Free searches: no cap. A cap here would decide which news exists.
  return queries;
}

export function buildNewsQueriesForSite(input: {
  businessName: string | null;
  services: string[];
  location: string | null;
  serviceArea: string[];
  domain: string;
  /** Searches proposed for this tenant by the taxonomy; replaces the old
   *  hardcoded craft-event phrases. */
  taxonomyQueries?: string[];
}): string[] {
  // The approved taxonomy already says which searches find this business's
  // current news; service labels scraped from navigation produce noise. Fall
  // back to the business's own facts only when the taxonomy has none.
  const curated = (input.taxonomyQueries ?? []).map((query) => query.trim()).filter(Boolean);
  const base = buildNewsQueries({
    businessName: input.businessName,
    services: curated.length > 0 ? [] : input.services,
    location: input.location,
    serviceArea: input.serviceArea,
    domain: input.domain,
  });
  const seen = new Set<string>();
  // Free searches, so nothing is dropped to save a budget.
  return [...base, ...curated].filter((query) => {
    const key = query.toLowerCase().replace(/\s+/g, " ").trim();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The words the site already uses for its work: page titles and H1s from the
 * latest crawl. They are closer to how buyers search than the navigation labels
 * the owner's services come from.
 */
async function discoveryPageVocabulary(db: BundleDb, siteId: string): Promise<string[]> {
  const crawl = await db.crawl.findFirst({
    where: { siteId, status: "COMPLETED" },
    orderBy: { finishedAt: "desc" },
    select: { id: true },
  });
  if (!crawl) return [];
  const pages = await db.auditPage.findMany({
    where: { crawlId: crawl.id, statusCode: 200 },
    select: { title: true, h1s: true },
    orderBy: { wordCount: "desc" },
  });
  const h1s = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
  return pages.flatMap((page) => [page.title, ...h1s(page.h1s)]).filter((value): value is string => Boolean(value));
}

export async function hasDataForSeoCredentials(db: BundleDb, projectId: string): Promise<boolean> {
  const grant = await db.projectApiKeyGrant.findFirst({
    where: { projectId, provider: "dataforseo", status: "ACTIVE" },
    select: {
      apiKeyId: true,
      providerCredentialId: true,
      providerCredential: { select: { status: true } },
    },
  });
  if (!grant) return false;
  if (grant.providerCredentialId) return grant.providerCredential?.status === "ACTIVE";
  return Boolean(grant.apiKeyId);
}

export async function readBundleBudget(
  db: BundleDb,
  projectId: string,
  now: Date
): Promise<BundleBudget> {
  const project = await db.project.findUnique({
    where: { id: projectId },
    select: {
      monthlyResearchAllowanceMicros: true,
      researchBudgetCurrency: true,
      researchBudgetTimeZone: true,
    },
  });
  if (!project) throw new BundleError("project not found", 1);
  const period = budgetPeriod(project.researchBudgetTimeZone, now);
  const rows = await db.researchBudgetReservation.findMany({
    where: { projectId, period },
    select: { status: true, amountMicros: true, actualCostMicros: true },
  });
  const committed = rows.reduce((sum, row) => {
    if (row.status === "SETTLED") return sum + Number(row.actualCostMicros ?? row.amountMicros);
    if (row.status === "RESERVED" || row.status === "UNCERTAIN") return sum + Number(row.amountMicros);
    return sum;
  }, 0);
  // An unset allowance is unconfigured, not unlimited: every project has the
  // default budget, and the plan says when it is the default.
  const allowance = Number(effectiveMonthlyAllowance(project.monthlyResearchAllowanceMicros));
  return {
    period,
    currency: project.researchBudgetCurrency,
    timeZone: project.researchBudgetTimeZone,
    allowanceMicros: allowance,
    committedMicros: committed,
    remainingMicros: allowance - committed,
    defaulted: usesDefaultAllowance(project.monthlyResearchAllowanceMicros),
  };
}

/**
 * Read the site's measured audience market, or say why it has none.
 *
 * Every query here is over rows that already exist: a `Keyword` row is written by the
 * GSC sync and carries the country it came from. Nothing is bought, and the same read
 * runs on a dry run.
 *
 * A failure to read is not a reason to refuse a bundle whose market was stated
 * elsewhere; it is reported as "no measured market" so the stated path still decides.
 */
async function measureAudienceMarket(db: BundleDb, siteId: string): Promise<MeasuredMarket | null> {
  try {
    const rows = await db.keyword.findMany({
      where: { siteId, country: { not: "" } },
      select: { country: true, impressions: true },
    });
    return measureMarket(countrySplit(rows));
  } catch {
    return null;
  }
}

export async function resolveBundleLocale(input: {
  mode: "dry-run" | "execute";
  db: BundleDb;
  siteId: string;
  projectId: string;
  context: SiteContext;
  language?: string;
  country?: string;
  /** Skip market inference for previews and receipt-only reuse. */
  inferMarket?: boolean;
  deps: BundleDeps;
}): Promise<BundleLocale> {
  const language = (input.language ?? input.context.language).toLowerCase().slice(0, 2);
  // The audience's market, not the business address: a site selling into the US
  // from Mexico is measured in the US, where its buyers search.
  let marketSource: BundleLocale["marketSource"] = input.country
    ? "override"
    : input.context.audienceCountry
      ? "audience"
      : "business";
  let country = (input.country ?? providerCountry(input.context))?.toUpperCase() ?? null;

  // Nothing stated a market. Before refusing, ask whether the audience measured one:
  // Search Console already recorded which countries the impressions came from, and a
  // scattered international audience is a legitimate business that this system was
  // simply unable to measure.
  //
  // Stated sources come first on purpose. An inferred market must never override the
  // owner saying where they sell, and it must never be indistinguishable from it — hence
  // `marketSource: "measured"`.
  const measured: MeasuredMarket | null =
    country || input.inferMarket === false ? null : await measureAudienceMarket(input.db, input.siteId);
  if (!country && measured && measured.countries.length > 0) {
    // Search Console spells countries alpha-3 (`usa`); the location map is alpha-2.
    // An unmapped country is not a market we can buy, so it stays unnamed rather than
    // becoming a location code that does not exist.
    const mapped = alpha2ForGscCountry(measured.countries[0]);
    if (mapped) {
      country = mapped;
      marketSource = "measured";
    }
  }

  if (!country) {
    /**
     * No market. Continue with the sections that do not need one.
     *
     * This used to throw, and the throw was wrong in a way that mattered most for the
     * sites the research path exists for. Every paid call is scoped to a DataForSEO
     * location, but keyword *discovery* and the model's seed proposal are not: they need a
     * language and the business's own services. So a site with no measurable audience lost
     * its discovery along with its priced sections and ended up with a map built from
     * Search Console alone — measured 2026-11-25 on alaguillotine, whose map said "built
     * without paid evidence" while the one section that could have found demand was
     * refused before it ran.
     *
     * Two different reasons, because they need different actions from the owner. "Nothing
     * was ever measured" means the site is new or unwired; "measured and scattered" means
     * the audience exists and does not name one market. Collapsing them would tell an owner
     * with no data that their audience is scattered.
     */
    const measuredButNoMarket = measured && measured.impressions > 0 ? measured.blockedReason : null;
    return {
      language,
      languageCode: language,
      country: null,
      locationCode: null,
      marketSource: "unresolved",
      unresolved: measuredButNoMarket
        ? `no market was stated and the measured audience cannot supply one: ${measuredButNoMarket}`
        : "no market was stated and nothing has measured one: the site has no Search Console history carrying a country",
    };
  }
  if (input.mode === "execute") {
    try {
      const resolved = await input.deps.resolveLocale(input.projectId, language, country);
      return {
        language: resolved.language ?? language,
        languageCode: resolved.languageCode,
        country: resolved.country ?? country,
        locationCode: resolved.locationCode,
        marketSource,
        unresolved: null,
        fallback: resolved.fallback,
      };
    } catch {
      // A locale catalog failure is not a reason to refuse a bundle whose
      // language/country pair is already known and mapped locally.
    }
  }
  const locationCode = DATAFORSEO_LOCATION_CODES[country];
  if (!locationCode) {
    throw new BundleError(`no DataForSEO location code is known for ${country}; pass a supported --country`, 2);
  }
  return { language, languageCode: language, country, locationCode, marketSource, unresolved: null };
}

export async function buildBundlePlan(input: {
  db: BundleDb;
  site: { id: string; domain: string; projectId: string };
  locale: BundleLocale;
  month: string;
  caps: BundleCaps;
  now: Date;
  deps: BundleDeps;
  existingRun: BundleRunSummary | null;
  /** Do not call discovery inference for a preview or an existing receipt. */
  inferDiscovery?: boolean;
  /** A resume can narrow the original selection, never expand it. */
  original?: ApprovedSelections;
  /** Every market the owner declared; the first is the one measured. */
  contextMarkets?: string[];
  /** The actual market label used for research in this locale. */
  contextMarket?: string | null;
}): Promise<BundlePlan> {
  const { db, site, locale, caps } = input;
  const monthStart = monthStartUtc(input.month);
  const monthEnd = monthEndUtc(input.month);
  const localeKey = `${locale.languageCode}:${locale.locationCode}`;
  const warnings: string[] = [];

  const [ranks, coverage, measuredKeywords, measuredSerps] = await Promise.all([
    db.evidenceRecord.findMany({
      where: { projectId: site.projectId, siteId: site.id, kind: "keyword_rank", supersededById: null },
      select: { dimensions: true, metrics: true },
    }),
    db.evidenceRecord.findMany({
      where: { projectId: site.projectId, siteId: site.id, kind: "question_coverage", supersededById: null },
      select: { dimensions: true },
    }),
    // Every query this site has ever had volume data for, not just this month:
    // the cap buys the head first and then rotates the tail in over following
    // months instead of measuring the same forty forever.
    db.evidenceRecord.findMany({
      where: {
        projectId: site.projectId,
        siteId: site.id,
        // Any volume row counts, whatever producer wrote it: re-buying a
        // query that already has volume data wastes the monthly cap.
        kind: "keyword_metrics",
        supersededById: null,
      },
      select: { dimensions: true, metrics: true, observedAt: true },
    }),
    db.evidenceRecord.findMany({
      where: {
        projectId: site.projectId,
        siteId: site.id,
        kind: "serp_snapshot",
        supersededById: null,
      },
      select: {
        id: true,
        rawResponseId: true,
        dimensions: true,
        rawResponse: {
          select: { provider: true, product: true, endpoint: true, locale: true, status: true, payload: true },
        },
      },
    }),
  ]);

  // A keyword/SERP measurement is reusable only for the exact provider
  // language + market that the current bundle will measure. A volume row from
  // another locale must not make a candidate look previously measured.
  const localeKeywords = measuredKeywords.filter((row) => asRecord(row.dimensions).locale === localeKey);
  const measuredKeywordsForLocale = localeKeywords.filter((row) => {
    const volume = asRecord(asRecord(row.metrics)["provider:volume"]).value;
    return typeof volume === "number" && Number.isFinite(volume) && volume >= 0;
  });
  const measuredSerpsForLocale = measuredSerps.filter(
    (row) => asRecord(row.dimensions).locale === localeKey
  );
  const { queries: rankedQueries, droppedTooLong } = rankQueriesWithStats(ranks);
  const measuredKeywordSet = new Set(
    measuredKeywordsForLocale
      .map((row) => cleanQuery(stringValue(asRecord(row.dimensions).query) ?? ""))
      .filter((query): query is string => Boolean(query))
      .map((query) => normalizePhrase(query))
  );
  const measuredSerpSet = new Set(
    measuredSerpsForLocale
      .map((row) => cleanQuery(stringValue(asRecord(row.dimensions).query) ?? ""))
      .filter((query): query is string => Boolean(query))
      .map((query) => normalizePhrase(query))
  );
  const volumeByQuery = new Map<string, number>();
  for (const row of measuredKeywordsForLocale) {
    const dimensions = asRecord(row.dimensions);
    const query = stringValue(dimensions.query);
    if (!query) continue;
    const volume = Number(asRecord(asRecord(row.metrics)["provider:volume"]).value ?? 0);
    if (!Number.isFinite(volume) || volume <= 0) continue;
    const key = normalizePhrase(query);
    volumeByQuery.set(key, Math.max(volumeByQuery.get(key) ?? 0, volume));
  }
  const impressionsByQuery = new Map<string, number>();
  for (const row of ranks) {
    if (asRecord(row.dimensions).windowRole === "previous") continue;
    const query = stringValue(asRecord(row.dimensions).query);
    if (!query) continue;
    const impressions = Number(asRecord(asRecord(row.metrics)["first_party:impressions"]).value ?? 0);
    if (!Number.isFinite(impressions) || impressions <= 0) continue;
    const key = normalizePhrase(query);
    impressionsByQuery.set(key, (impressionsByQuery.get(key) ?? 0) + impressions);
  }
  const profile = await db.siteProfile.findUnique({
    where: {
      siteId: site.id, OR: [{ projectId: null }, { projectId: site.projectId }],
      site: { projectId: site.projectId, domain: site.domain, retiredAt: null },
    },
    select: { constraints: true },
  });
  const constraints = asRecord(profile?.constraints);
  const taxonomy = taxonomyFromConstraints(constraints);
  // A provider phrase without a volume is still a candidate for measurement.
  const measuredKeywordQueries = localeKeywords
    .map((row) => cleanQuery(stringValue(asRecord(row.dimensions).query) ?? ""))
    .filter((query): query is string => Boolean(query));
  const candidateQueries = distinctPhrases([...rankedQueries, ...measuredKeywordQueries]);
  // Research sees the need in the buyer's words; the bundle decides whether it is
  // real demand. Claimed forms are bought from a named share of the cap, so the
  // proven Search Console rotation still gets the rest.
  const researchSelection = await researchCandidateQueries(db, {
    projectId: site.projectId,
    siteId: site.id,
    since: demandCandidateSince(input.now),
    taxonomy,
    market: input.contextMarket ?? "",
    language: locale.languageCode,
    locale: localeKey,
    locationCode: locale.locationCode,
    // Apply the purchase cap after comparing all candidates with stored measurements.
    limit: Infinity,
  });
  const brandTopics = taxonomy ? taxonomy.topics.filter((topic) => isBrandTopic(topic)) : [];
  // The current review can veto a purchase even on an explicitly approved resume.
  const mapRun = await db.researchRun.findFirst({
    where: { siteId: site.id, projectId: site.projectId, idempotencyKey: `topic-map:${site.id}:${input.month}` },
    select: { report: true },
  });
  const mapReport = asRecord(asRecord(mapRun?.report).map);
  const excludedByReview = new Set<string>();
  for (const cluster of Array.isArray(mapReport.clusters) ? mapReport.clusters : []) {
    const excluded = asRecord(cluster).excludedQueries;
    for (const row of Array.isArray(excluded) ? excluded : []) {
      const query = stringValue(asRecord(row).query);
      if (query) excludedByReview.add(normalizePhrase(query));
    }
  }
  const reviewed = new Set<string>();
  const allowedByReview = (query: string) => {
    const key = canonicalKeyword(query);
    if (!excludedByReview.has(key)) return true;
    reviewed.add(key);
    return false;
  };
  const candidates = candidateQueries.filter(allowedByReview);
  const inMarket = taxonomy ? candidates.filter((query) => queryMatchesTaxonomy(taxonomy, query)) : candidates;
  const offTopic = candidates.length - inMarket.length;
  const researchForms = researchSelection.purchases.filter(({ query }) =>
    allowedByReview(query) && !measuredKeywordSet.has(canonicalKeyword(query)));
  const keywordPool = planKeywordCandidates({
    researchClaimed: researchForms.map(({ query }) => query),
    inMarket,
    cap: caps.keywordQueries,
  });
  // Intersect before the cap so a new high-volume result cannot displace an
  // approved item. Preserve the exact wording and order in the original brief.
  const eligible = (current: string[], original?: string[]) => {
    if (!original) return current;
    const keys = new Set(current.map(canonicalKeyword));
    return distinctPhrases(original).filter((query) => keys.has(canonicalKeyword(query)));
  };
  const keywordCandidates = eligible(keywordPool.ordered, input.original?.keywordQueries);
  const keywordSelection = selectQueriesForBundle(keywordCandidates, measuredKeywordSet, caps.keywordQueries);
  const serpSelection = selectSerpQueries({
    ranked: eligible(inMarket, input.original?.serpQueries),
    measured: measuredSerpSet,
    cap: caps.serpQueries,
    volume: (query) => volumeByQuery.get(normalizePhrase(query)) ?? 0,
    impressions: (query) => impressionsByQuery.get(normalizePhrase(query)) ?? 0,
    isBrand: (query) => queryMatchesTopics(brandTopics, query),
  });
  const keywordQueries = keywordSelection.selected;
  const selectedKeys = new Set(keywordQueries.map(canonicalKeyword));
  const serpQueries = serpSelection.selected;
  // Only verbatim questions observed in the scoped DataForSEO PAA payload are
  // paid AEO inputs. Coverage-set templates and ranked queries are not demand.
  // The selector checks both locales and counts every excluded response.
  const aeoSelection = selectAeoQuestions(
    measuredSerps, localeKey, caps.aeoQuestions, taxonomy, allowedByReview,
    input.original && new Set(input.original.aeoQuestions),
  );
  const aeoQuestionEvidence = aeoSelection.selected;
  const aeoQuestions = aeoQuestionEvidence.map((entry) => entry.question);
  if (input.original) {
    const missing = input.original.keywordQueries.length - keywordQueries.length +
      input.original.serpQueries.length - serpQueries.length + input.original.aeoQuestions.length - aeoQuestions.length;
    if (missing > 0) warnings.push(`${missing} original keyword, SERP or AEO selections no longer eligible or outside the requested caps`);
  }
  if (coverage.length > 0) {
    warnings.push(`${coverage.length} generated or unverified question_coverage row(s) were excluded from paid AEO inputs`);
  }
  if (aeoSelection.evidenceExcluded > 0) {
    warnings.push(`${aeoSelection.evidenceExcluded} SERP evidence row(s) were excluded from AEO for missing or mismatched provider, locale or query attribution`);
  }
  if (aeoSelection.offTopic > 0) {
    warnings.push(`${aeoSelection.offTopic} observed PAA question(s) matched no approved topic and were excluded from paid AEO inputs`);
  }
  if (aeoSelection.deduplicated > 0) {
    warnings.push(`${aeoSelection.deduplicated} duplicate observed PAA question(s) were folded before the AEO cap`);
  }
  if (aeoSelection.omitted > 0) {
    warnings.push(`${aeoSelection.omitted} eligible observed PAA question(s) were omitted by the ${caps.aeoQuestions}-question AEO cap`);
  }
  if (aeoQuestions.length === 0) {
    warnings.push("no eligible, attributed People Also Ask questions are available for paid AEO this month");
  }

  const fields = await businessKnowledgeFields(db, site.projectId);
  // Seeds are a judgement about the business, so the model proposes them from
  // the owner's services and the site's own page titles. Ask for a few more than
  // the cap so the cap is a choice between seeds, and report what it left out.
  const proposed: DiscoverySeedResult = input.original
    ? { seeds: input.original.discoverySeeds, source: "model" as const, model: null, error: null }
    : input.inferDiscovery === false
    ? { seeds: [] as string[], source: "none" as const, model: null, error: "not run for this mode" }
    : await input.deps.proposeDiscoverySeeds({
        domain: site.domain,
        language: locale.language,
        market: { country: locale.country, locationCode: locale.locationCode },
        offers: parseMarketScope(constraints.marketScope).offers,
        businessName: fieldText(fields, "businessName"),
        services: fieldList(fields, "services"),
        location: fieldText(fields, "location"),
        serviceArea: fieldList(fields, "serviceArea"),
        audience: fieldText(fields, "audienceMotivations"),
        pageTitles: await discoveryPageVocabulary(db, site.id),
        knownQueries: distinctPhrases([...rankedQueries, ...measuredKeywordSet]),
        limit: Math.min(20, caps.discoverySeeds + 4),
      });
  const eligibleSeeds = proposed.seeds.filter(allowedByReview);
  const discovery = {
    seeds: eligibleSeeds.slice(0, caps.discoverySeeds),
    available: eligibleSeeds.length,
    omitted: Math.max(0, eligibleSeeds.length - caps.discoverySeeds),
  };
  if (reviewed.size) warnings.push(`${reviewed.size} queries excluded from paid measurement by the map review`);
  if (proposed.excluded) warnings.push(`${proposed.excluded} invalid, duplicate or already measured discovery seed(s) excluded`);
  const reusedSources: DiscoveryCall[] = [];
  const missingSources: DiscoveryCall[] = [];
  const discoveryReuse: string[] = [];
  const missingSeeds: string[] = [];
  const observedSources = new Set<string>();
  for (const row of localeKeywords) {
    if (row.observedAt < monthStart || row.observedAt >= monthEnd) continue;
    const { product, seed } = asRecord(row.dimensions);
    if (typeof seed === "string") observedSources.add(`${product}:${normalizePhrase(seed)}`);
  }
  for (const seed of discovery.seeds) {
    let complete = true;
    for (const product of DISCOVERY_PRODUCTS) {
      const seen = observedSources.has(`${product}:${normalizePhrase(seed)}`);
      (seen ? reusedSources : missingSources).push({ seed, product });
      if (!seen) complete = false;
    }
    (complete ? discoveryReuse : missingSeeds).push(seed);
  }

  const newsQueries = buildNewsQueriesForSite({
    businessName: fieldText(fields, "businessName"),
    services: fieldList(fields, "services"),
    location: fieldText(fields, "location"),
    serviceArea: fieldList(fields, "serviceArea"),
    domain: site.domain,
    // The same searches the weekly sweep uses: one answer for "where does this
    // business's news appear", whether it is a bundle or a weekly run.
    taxonomyQueries: taxonomy?.newsQueries ?? [],
  });

  if (keywordQueries.length < caps.keywordQueries) {
    warnings.push(
      `only ${keywordQueries.length} queries are available for a ${caps.keywordQueries}-query cap`
    );
  }
  if (keywordSelection.omitted > 0) {
    warnings.push(
      `${keywordSelection.omitted} of ${keywordCandidates.length} eligible queries get no paid call this month (cap ${caps.keywordQueries}); the bundle takes unmeasured queries first`
    );
  }
  if (researchSelection.unclaimed.length > 0) {
    warnings.push(
      `${researchSelection.unclaimed.length} demand form(s) research observed match no approved topic and were not measured: they wait for a taxonomy decision`
    );
  }
  if (keywordPool.researchOmitted > 0) {
    warnings.push(
      `${keywordPool.researchOmitted} claimed demand form(s) stayed outside this month's ${keywordPool.researchReserved}-query research reserve`
    );
  }
  if (researchSelection.scopeExcluded > 0) {
    warnings.push(`${researchSelection.scopeExcluded} claimed research form(s) excluded from measurement for missing or mismatched finding, source, market or language attribution`);
  }
  if (serpSelection.brandSkipped > 0) {
    warnings.push(
      `${serpSelection.brandSkipped} brand ${serpSelection.brandSkipped === 1 ? "query was" : "queries were"} not bought as SERP snapshots: a brand SERP says who ranks for the name, not who owns the market`
    );
  }
  if (serpSelection.omitted > 0) {
    warnings.push(
      `${serpSelection.omitted} queries get no SERP snapshot this month (cap ${caps.serpQueries})`
    );
  }
  if (droppedTooLong > 0) {
    warnings.push(
      `${droppedTooLong} queries longer than ${MAX_KEYWORD_QUERY_LENGTH} characters were not sent to the keyword API`
    );
  }
  if (discovery.omitted > 0) {
    warnings.push(
      `${discovery.omitted} of ${discovery.available} discovery seeds were not sent (cap ${caps.discoverySeeds})`
    );
  }
  if (proposed.source === "none") {
    if (input.inferDiscovery === false) {
      warnings.push("discovery seeds were not planned because inference is disabled for this mode");
    } else {
      warnings.push(`discovery seed proposal unavailable${proposed.error ? `: ${proposed.error}` : ""}`);
    }
  }
  if (!taxonomy) {
    warnings.push(
      "no approved topic taxonomy: every query was ranked by impressions, so off-business queries can take the paid cap"
    );
  } else if (offTopic > 0) {
    warnings.push(
      `${offTopic} of ${candidateQueries.length} queries match no approved topic and were excluded from paid measurement`
    );
  }
  const unmeasuredMarkets = (input.contextMarkets ?? []).filter((code) => code !== locale.country);
  if (unmeasuredMarkets.length > 0) {
    warnings.push(
      `audience markets ${unmeasuredMarkets.join(", ")} were not measured this month; the bundle measured ${locale.country} only`
    );
  }
  const reusedKeywords = new Set(measuredKeywordsForLocale
    .filter((row) => row.observedAt >= monthStart && row.observedAt < monthEnd &&
      asRecord(row.dimensions).product === "keyword_overview")
    .map((row) => normalizePhrase(stringValue(asRecord(row.dimensions).query) ?? "")));
  const reusedSerp = await reusableValues(db, {
    projectId: site.projectId,
    siteId: site.id,
    kind: "serp_snapshot",
    since: monthStart,
    until: monthEnd,
    key: "query",
    match: (dimensions) =>
      dimensions.device === "desktop" && dimensions.locale === localeKey,
  });
  const reusedAeo = await reusableValues(db, {
    projectId: site.projectId,
    siteId: site.id,
    kind: "ai_visibility_observation",
    since: monthStart,
    until: monthEnd,
    key: "question",
    match: (dimensions) =>
      dimensions.surface === "google_ai_overview" && dimensions.locale === localeKey,
  });

  const keywordReuse = keywordQueries.filter((query) => reusedKeywords.has(normalizePhrase(query)));
  const serpReuse = serpQueries.filter((query) => reusedSerp.has(normalizePhrase(query)));
  const aeoReuse = aeoQuestions.filter((question) => reusedAeo.has(normalizePhrase(question)));
  const missingKeywords = keywordQueries.filter((query) => !reusedKeywords.has(normalizePhrase(query)));
  const missingSerp = serpQueries.filter((query) => !reusedSerp.has(normalizePhrase(query)));
  const missingAeo = aeoQuestions.filter((question) => !reusedAeo.has(normalizePhrase(question)));

  const paidCalls = planPaidCalls({
    keywordQueries: missingKeywords,
    discoverySources: missingSources,
    serpQueries: missingSerp,
    aeoQuestions: missingAeo,
  });
  const estimatedMicros = paidCalls.reduce((sum, call) => sum + call.estimatedMicros, 0);

  const [budget, credentials] = await Promise.all([
    readBundleBudget(db, site.projectId, input.now),
    input.deps.hasCredentials(db, site.projectId),
  ]);

  if (!credentials) warnings.push("DataForSEO credentials are not configured; execute will refuse to spend");
  if (estimatedMicros > caps.capMicros) {
    warnings.push(
      `estimated $${(estimatedMicros / 1_000_000).toFixed(4)} exceeds the bundle cap $${(caps.capMicros / 1_000_000).toFixed(4)}`
    );
  }
  if (estimatedMicros > budget.remainingMicros) {
    warnings.push(
      `estimated $${(estimatedMicros / 1_000_000).toFixed(4)} exceeds the remaining monthly allowance $${(budget.remainingMicros / 1_000_000).toFixed(4)}`
    );
  }

  return {
    siteId: site.id,
    projectId: site.projectId,
    domain: site.domain,
    month: input.month,
    idempotencyKey: bundleKey(site.id, input.month),
    locale,
    caps,
    brand: fieldText(fields, "businessName"),
    selected: {
      keywordQueries,
      researchCandidateEvidence: researchForms.filter(({ query }) => selectedKeys.has(canonicalKeyword(query))),
      discoverySeeds: discovery.seeds, serpQueries, aeoQuestions, aeoQuestionEvidence, newsQueries,
    },
    researchDeferred: [
      ...researchSelection.unclaimed.map((query) => ({
        query,
        reason: "no_approved_topic_claim" as const,
      })),
      ...researchSelection.scopeExcludedQueries.map((query) => ({
        query,
        reason: "scope_or_provenance_excluded" as const,
      })),
    ],
    reuse: { keywordQueries: keywordReuse, discoverySeeds: discoveryReuse, discoverySources: reusedSources, serpQueries: serpReuse, aeoQuestions: aeoReuse },
    missing: { keywordQueries: missingKeywords, discoverySeeds: missingSeeds, discoverySources: missingSources, serpQueries: missingSerp, aeoQuestions: missingAeo },
    discovery: { source: proposed.source, model: proposed.model, error: proposed.error },
    coverage: {
      keywordQueriesAvailable: keywordCandidates.length,
      unmeasuredKeywordQueries: keywordSelection.unmeasuredBefore,
      keywordQueriesOmitted: keywordSelection.omitted,
      serpQueriesOmitted: serpSelection.omitted,
      discoverySeedsOmitted: discovery.omitted,
      discoverySeedsExcluded: proposed.excluded ?? 0,
      queriesDroppedTooLong: droppedTooLong,
      unmeasuredMarkets: (input.contextMarkets ?? []).filter((code) => code !== locale.country),
      offTopicQueries: offTopic,
      reviewExcludedQueries: reviewed.size,
      taxonomyApplied: Boolean(taxonomy),
      researchCandidateQueries: researchSelection.available,
      researchCandidatesClaimed: researchSelection.candidates.length,
      researchCandidatesUnclaimed: researchSelection.unclaimed.length,
      researchCandidatesReserved: keywordPool.researchReserved,
      researchCandidatesOmitted: researchForms.filter(({ query }) => !selectedKeys.has(canonicalKeyword(query))).length,
      researchCandidatesScopeExcluded: researchSelection.scopeExcluded,
      aeoQuestionsAvailable: aeoSelection.available,
      aeoQuestionsOmitted: aeoSelection.omitted,
      aeoQuestionEvidenceExcluded: aeoSelection.evidenceExcluded,
      aeoQuestionsOffTopic: aeoSelection.offTopic,
      aeoQuestionsDeduplicated: aeoSelection.deduplicated,
    },
    paidCalls,
    estimatedMicros,
    budget,
    credentials,
    existingRun: input.existingRun,
    warnings,
    storage: [
      { table: "ResearchRun", purpose: "bundle manifest, status, cost and idempotency key" },
      { table: "ResearchSource", purpose: "news/event items for this bundle" },
      { table: "RawProviderResponse", purpose: "immutable DataForSEO payloads and provider cost" },
      { table: "EvidenceRecord", purpose: "normalized keyword, SERP, crawl, GSC, knowledge and AI visibility facts" },
      { table: "ResearchBudgetReservation", purpose: "per-call budget reservation and settlement" },
    ],
  };
}

function checkBundleOwner(
  run: { projectId: string | null; report: unknown; brief: unknown },
  projectId?: string,
  domain?: string,
) {
  if (projectId && run.projectId !== projectId) throw new BundleError("monthly bundle belongs to another project", 2);
  if (domain !== undefined && !matchesBundleDomain(run, domain)) {
    throw new BundleError("monthly bundle belongs to another domain", 2);
  }
}

export async function findBundleRun(
  db: BundleDb,
  siteId: string,
  idempotencyKey: string,
  projectId?: string,
  domain?: string,
): Promise<BundleRunSummary | null> {
  const run = await db.researchRun.findFirst({
    where: { siteId, idempotencyKey },
    orderBy: { createdAt: "desc" },
  });
  if (run) checkBundleOwner(run, projectId, domain);
  return run ? summarizeRun(run) : null;
}

export { bundleKey } from "@/lib/research/schedule";

export function receiptFromRun(run: {
  id: string;
  status: string;
  idempotencyKey: string | null;
  costMicros: number;
  completedAt: Date | string | null;
  sourceCount: number;
  brief?: unknown;
  report?: unknown;
}): BundleReceipt {
  const brief = asRecord(run.brief);
  const report = asRecord(run.report);
  const bundle = asRecord(report.bundle);
  const receipt: BundleReceipt = {
    runId: run.id,
    status: run.status,
    idempotencyKey: run.idempotencyKey ?? "",
    month: stringValue(brief.month) ?? stringValue(bundle.month),
    costMicros: run.costMicros,
    completedAt: toIso(run.completedAt),
    sourceCount: run.sourceCount,
    report: run.report ?? null,
  };
  if (serializedBytes(receipt) <= BUNDLE_RECEIPT_MAX_BYTES) {
    return receipt;
  }

  const coverage = asRecord(report.coverage);
  const sections = Array.isArray(report.sections) ? report.sections : [];
  const sectionFieldCounts: number[] = [];
  const scalarCoverage = Object.fromEntries(
    Object.entries(coverage).filter(([, value]) =>
      value === null || typeof value === "number" || typeof value === "boolean",
    ),
  );
  const compactSections = sections.map((section) => {
    const row = asRecord(section);
    const compact = Object.fromEntries(
      ["name", "status", "stored", "reused", "costMicros", "uncertainMicros", "paidCalls"]
        .filter((key) => key in row && (typeof row[key] === "number" || typeof row[key] === "string" || row[key] === null))
        .map((key) => [key, row[key]]),
    );
    const omittedFieldCount = Math.max(0, Object.keys(row).length - Object.keys(compact).length);
    sectionFieldCounts.push(omittedFieldCount);
    return { ...compact, omittedFieldCount };
  });
  // The persisted history is a linked chain. Older imports can end in an array.
  let previousAttempt = report.previousAttempt;
  let previousAttemptCount = 0;
  while (previousAttempt != null) {
    if (Array.isArray(previousAttempt)) {
      previousAttemptCount += previousAttempt.length;
      break;
    }
    previousAttemptCount++;
    previousAttempt = asRecord(previousAttempt).previousAttempt;
  }
  const representedReportFields = ["bundle", "coverage", "sections"].filter((key) => key in report).length;
  const omittedFieldCounts = {
    report: Math.max(run.report != null && report !== run.report ? 1 : 0, Object.keys(report).length - representedReportFields),
    bundle: 0,
    coverage: Math.max(0, Object.keys(coverage).length - Object.keys(scalarCoverage).length),
    previousAttempts: previousAttemptCount,
    sections: sectionFieldCounts.reduce((total, count) => total + count, 0),
  };
  const compactBundle = Object.fromEntries(
    ["status", "estimatedMicros", "actualMicros", "committedMicros", "uncertainMicros", "paidCalls",
      "attemptMicros", "attemptPaidCalls"]
      .filter((key) => key in bundle && (typeof bundle[key] === "number" ||
        (key === "status" && bundle[key] === run.status) || bundle[key] === null))
      .map((key) => [key, bundle[key]]),
  );
  omittedFieldCounts.bundle = Math.max(0, Object.keys(bundle).length - Object.keys(compactBundle).length);
  const summaryReport = {
    receiptSummary: true,
    completeReportRunId: run.id,
    bundle: compactBundle,
    coverage: scalarCoverage,
    sections: compactSections,
    omittedCount: Object.values(omittedFieldCounts).reduce((total, count) => total + count, 0),
    omittedFieldCounts,
    researchDeferredOmitted: Array.isArray(report.researchDeferred) ? report.researchDeferred.length : 0,
    omittedSections: 0,
    omittedReceiptFields: [] as string[],
  };
  summaryReport.omittedCount += summaryReport.researchDeferredOmitted;
  receipt.report = summaryReport;

  // Drop entire optional groups in a bounded number of passes. Re-serializing
  // once per item would make an oversized legacy report quadratic to read.
  if (serializedBytes(receipt) > BUNDLE_RECEIPT_MAX_BYTES) {
    const removed = Object.keys(scalarCoverage).length;
    summaryReport.coverage = {};
    omittedFieldCounts.coverage += removed;
    summaryReport.omittedCount += removed;
  }
  if (serializedBytes(receipt) > BUNDLE_RECEIPT_MAX_BYTES) {
    summaryReport.sections = [];
    summaryReport.omittedSections = sections.length;
    summaryReport.omittedCount += sections.length;
  }
  for (const key of ["month", "idempotencyKey", "completedAt"] as const) {
    if (serializedBytes(receipt) <= BUNDLE_RECEIPT_MAX_BYTES) break;
    if (!receipt[key]) continue;
    if (key === "idempotencyKey") receipt.idempotencyKey = "";
    else receipt[key] = null;
    summaryReport.omittedReceiptFields.push(key);
    summaryReport.omittedCount++;
  }
  if (serializedBytes(receipt) > BUNDLE_RECEIPT_MAX_BYTES) {
    // The database identity fields are preserved verbatim. If those alone exceed
    // the public bound, fail rather than silently rewriting an identity value.
    throw new Error(`bundle receipt identity exceeds ${BUNDLE_RECEIPT_MAX_BYTES} bytes`);
  }
  return receipt;
}

function serializedBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

export function buildBundleReport(input: {
  plan: BundlePlan;
  runId: string;
  status: "COMPLETED" | "PARTIAL" | "FAILED";
  sections: BundleSectionResult[];
  totalCostMicros: number;
  paidCalls: number;
  evidenceByKind: Record<string, number>;
  runEvidenceByKind: Record<string, number>;
  monthEvidenceByKind: Record<string, number>;
  newsSources: number;
  approvalReference: string;
  startedAt: Date;
  completedAt: Date;
  warnings: string[];
  errors: string[];
  previousAttempt?: unknown;
  attemptCostMicros?: number;
  attemptPaidCalls?: number;
  uncertainMicros?: number;
}): Record<string, unknown> {
  return {
    version: 1,
    previousAttempt: input.previousAttempt ?? null,
    bundle: {
      runId: input.runId,
      idempotencyKey: input.plan.idempotencyKey,
      siteId: input.plan.siteId,
      projectId: input.plan.projectId,
      domain: input.plan.domain,
      month: input.plan.month,
      locale: input.plan.locale,
      status: input.status,
      approvalReference: input.approvalReference,
      caps: input.plan.caps,
      estimatedMicros: input.plan.estimatedMicros,
      actualMicros: input.uncertainMicros ? null : input.totalCostMicros,
      committedMicros: input.totalCostMicros,
      uncertainMicros: input.uncertainMicros ?? 0,
      paidCalls: input.paidCalls,
      attemptMicros: input.attemptCostMicros ?? input.totalCostMicros,
      attemptPaidCalls: input.attemptPaidCalls ?? input.paidCalls,
      startedAt: input.startedAt.toISOString(),
      completedAt: input.completedAt.toISOString(),
    },
    selected: input.plan.selected,
    researchDeferred: input.plan.researchDeferred,
    discovery: input.plan.discovery,
    reuse: input.plan.reuse,
    missing: input.plan.missing,
    coverage: input.plan.coverage,
    sections: input.sections,
    counts: {
      evidenceByKind: input.evidenceByKind,
      runEvidenceByKind: input.runEvidenceByKind,
      monthEvidenceByKind: input.monthEvidenceByKind,
      newsSources: input.newsSources,
    },
    warnings: input.warnings,
    errors: input.errors,
  };
}

export async function runMonthlyBundle(
  db: BundleDb,
  input: {
    siteId: string;
    /** Bind the pipeline's authority to the project it validated. */
    projectId?: string;
    domain?: string;
    month?: string;
    mode: "dry-run" | "execute";
    approval?: string | null;
    checkScheduledPurchase?: () => Promise<boolean>;
    /** Explicitly continue a PARTIAL/FAILED bundle. Never implicit. */
    resume?: boolean;
    caps?: Partial<BundleCaps>;
    language?: string;
    country?: string;
    now?: Date;
  },
  deps: BundleDeps = defaultBundleDeps
): Promise<BundleResult> {
  const now = input.now ?? new Date();
  const month = normalizeMonth(input.month, now);
  const caps = resolveBundleCaps(input.caps);

  const site = await db.site.findUnique({
    where: { id: input.siteId, project: { is: { retiredAt: null } } },
    select: { id: true, domain: true, projectId: true, retiredAt: true },
  });
  if (!site) throw new BundleError(`site ${input.siteId} not found`, 2);
  if (site.retiredAt) throw new BundleError(`site ${site.domain} is retired`, 2);
  if (!site.projectId) throw new BundleError(`site ${site.domain} is not attached to a project`, 2);
  if (input.projectId && input.projectId !== site.projectId) throw new BundleError("bundle project changed", 2);
  if (input.domain !== undefined && input.domain !== site.domain) throw new BundleError("bundle domain changed", 2);

  const existingRun = await findBundleRun(db, site.id, bundleKey(site.id, month), site.projectId, site.domain);
  const approval = input.approval?.trim();
  if (input.mode === "execute" && !approval) throw new BundleApprovalError();
  const receiptOnly = input.mode === "execute" &&
    Boolean(existingRun) &&
    (!input.resume || (existingRun?.status !== "PARTIAL" && existingRun?.status !== "FAILED"));
  let priorSpendMicros = 0;
  let priorPaidCalls = 0;
  let priorUncertainMicros = 0;
  let original: ReturnType<typeof originalBundlePlan> | undefined;
  if (input.mode === "execute" && input.resume && !existingRun) {
    throw new BundleError("cannot resume without an existing monthly bundle", 2);
  }
  if (input.mode === "execute" && input.resume && existingRun &&
      (existingRun.status === "PARTIAL" || existingRun.status === "FAILED")) {
    const prior = await db.researchRun.findFirst({ where: { id: existingRun.id } });
    if (!prior || prior.kind !== "SEO" || prior.promptVersion !== "monthly-bundle-v1") {
      throw new BundleError("cannot resume without the original monthly bundle", 2);
    }
    checkBundleOwner(prior, site.projectId, site.domain);
    original = originalBundlePlan(prior);
    if ((input.language && input.language.toLowerCase().slice(0, 2) !== original.locale.language) ||
        (input.country && input.country.toUpperCase() !== original.locale.country)) {
      throw new BundleError("requested locale differs from the original bundle", 2);
    }
    const priorBundle = latestBundleReceipt(prior.report);
    const receiptCount = (value: unknown) => {
      if (value === undefined || value === null) return 0;
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        throw new BundleError("reconcile invalid amounts or call counts in the original bundle receipt before resuming", 4);
      }
      return value;
    };
    priorSpendMicros = Math.max(existingRun.costMicros, receiptCount(priorBundle.committedMicros), receiptCount(priorBundle.actualMicros));
    priorPaidCalls = receiptCount(priorBundle.paidCalls);
    priorUncertainMicros = receiptCount(priorBundle.uncertainMicros);
    // An interrupted dispatch can leave a reservation even when no receipt
    // recorded it. Never infer delivery or release money on a retry.
    const ledger = await db.researchBudgetReservation.findMany({
      where: {
        projectId: site.projectId, siteId: site.id, detail: { path: ["runId"], equals: prior.id },
        status: { in: ["RESERVED", "UNCERTAIN", "SETTLED"] },
      },
      select: { status: true, amountMicros: true, actualCostMicros: true },
    });
    // An unknown charge must be covered by the receipt's uncertain amount.
    // Comparing only totals could hide it behind a larger settled purchase.
    const settled = ledger.reduce((sum, row) => sum + (row.status === "SETTLED" ? Number(row.actualCostMicros ?? row.amountMicros) : 0), 0);
    const uncertain = ledger.reduce((sum, row) => sum + (row.status === "UNCERTAIN" ? Number(row.amountMicros) : 0), 0);
    if (ledger.some(row => row.status === "RESERVED" || (row.status === "SETTLED" && row.actualCostMicros === null)) ||
        ledger.length > priorPaidCalls ||
        settled > priorSpendMicros - priorUncertainMicros || uncertain > priorUncertainMicros ||
        (priorBundle.committedMicros != null && priorBundle.actualMicros != null && priorBundle.committedMicros !== priorBundle.actualMicros) ||
        (priorUncertainMicros > 0 && (!priorPaidCalls || priorBundle.actualMicros != null)) ||
        (priorBundle.actualMicros === null && !priorUncertainMicros && priorSpendMicros > 0)) {
      throw new BundleError("reconcile outstanding bundle reservations with the original receipt before resuming", 4);
    }
  }
  const runCaps = original ? { ...caps, capMicros: Math.min(caps.capMicros, original.capMicros) } : caps;
  const planCaps = {
    ...runCaps,
    capMicros: Math.max(1, runCaps.capMicros - priorSpendMicros),
  };
  const receiptRun = receiptOnly && existingRun
    ? await db.researchRun.findFirst({ where: { id: existingRun.id } })
    : null;
  const receiptBundle = latestBundleReceipt(receiptRun?.report);
  const persistedLocale = bundleLocale(receiptBundle.locale);
  const context = receiptOnly && persistedLocale
    ? null
    : await resolveSiteContext(db, site.id);
  const locale = persistedLocale ?? await resolveBundleLocale({
    // Old receipts without locale facts still need a display plan. Use the
    // non-provider path; never resolve a locale against DataForSEO for reuse.
    mode: receiptOnly ? "dry-run" : input.mode,
    db,
    siteId: site.id,
    projectId: site.projectId,
    context: context!,
    language: input.language,
    country: input.country,
    inferMarket: input.mode === "execute" && !receiptOnly,
    deps,
  });
  if (original && (original.locale.languageCode !== locale.languageCode ||
      original.locale.locationCode !== locale.locationCode || original.locale.country !== locale.country)) {
    throw new BundleError("current provider locale differs from the original bundle", 2);
  }
  const plan = await buildBundlePlan({
    db,
    site: { id: site.id, domain: site.domain, projectId: site.projectId },
    locale,
    month,
    caps: planCaps,
    now,
    deps,
    existingRun,
    inferDiscovery: input.mode === "execute" && !receiptOnly,
    original: original?.selected,
    contextMarkets: context?.audienceCountries ?? [],
    contextMarket: context && locale.country === context.audienceCountry
      ? context.audienceMarket
      : context && locale.country === context.country ? context.market : null,
  });

  if (input.mode === "dry-run") {
    plan.warnings.push("dry run: estimated provider calls were not made; discovery seeds and market inference were not planned; competitive requests are selected only during collection");
    return {
      status: "planned",
      exitCode: 0,
      plan,
      runId: null,
      receipt: null,
      sections: [],
      totalCostMicros: 0,
      paidCalls: 0,
    };
  }
  // Keep the execute-only invariant locally visible to TypeScript as well as to
  // the early guard above (which runs before any context reads or inference).
  if (!approval) throw new BundleApprovalError();

  const existingResult = async (summary: BundleRunSummary): Promise<BundleResult> => {
    plan.warnings.push("existing bundle receipt reused; no provider calls were made, and discovery seeds and market inference were not planned");
    const stored = summary.id === receiptRun?.id
      ? receiptRun
      : await db.researchRun.findFirst({ where: { id: summary.id } });
    if (stored) checkBundleOwner(stored, plan.projectId, plan.domain);
    return {
      status: "existing",
      exitCode: summary.status === "RUNNING" ? 4 : 0,
      plan,
      runId: summary.id,
      receipt: stored ? receiptFromRun(stored) : null,
      sections: [],
      totalCostMicros: summary.costMicros,
      paidCalls: 0,
      error:
        summary.status === "RUNNING"
          ? "bundle run is already running or was interrupted; no paid calls were made"
          : undefined,
    };
  };

  if (existingRun) {
    // A completed bundle is returned as-is. A partial/failed bundle is only
    // continued when the caller explicitly asks with --resume; otherwise the
    // receipt is returned and no paid call is made.
    if (receiptOnly) {
      return existingResult(existingRun);
    }
  }

  if (!plan.credentials) throw new BundleCredentialsError();
  if (plan.estimatedMicros > runCaps.capMicros - priorSpendMicros) {
    throw new BundleCapError(
      priorSpendMicros > 0
        ? `estimated $${(plan.estimatedMicros / 1_000_000).toFixed(4)} plus prior committed spend $${(priorSpendMicros / 1_000_000).toFixed(4)} exceeds the cumulative bundle cap $${(runCaps.capMicros / 1_000_000).toFixed(4)}`
        : `estimated $${(plan.estimatedMicros / 1_000_000).toFixed(4)} exceeds the bundle cap $${(runCaps.capMicros / 1_000_000).toFixed(4)}`
    );
  }
  if (plan.estimatedMicros > plan.budget.remainingMicros) {
    throw new BundleCapError(
      `estimated $${(plan.estimatedMicros / 1_000_000).toFixed(4)} exceeds the remaining monthly allowance $${(plan.budget.remainingMicros / 1_000_000).toFixed(4)}`
    );
  }

  let run: RunRow;
  let previousAttempt: unknown = null;
  const attemptToken = randomUUID();
  if (existingRun) {
    const resumed = await resumeBundleRun(db, existingRun.id, existingRun.updatedAt, plan, approval, attemptToken);
    run = resumed.run;
    previousAttempt = resumed.previousAttempt;
  } else {
    const claimed = await claimBundleRun(db, {
      siteId: site.id,
      projectId: site.projectId,
      month,
      approval,
      attemptToken,
      plan,
      now,
    });
    if (!claimed.created) return existingResult(summarizeRun(claimed.run));
    run = claimed.run;
  }
  const bundleSite = { id: site.id, projectId: site.projectId, domain: site.domain };
  const authority = { projectId: site.projectId, siteId: site.id, domain: site.domain, runId: run.id, month, approval, attemptToken };
  const purchase = { ...authority, checkScheduledPurchase: input.checkScheduledPurchase };
  const spend = { totalMicros: 0, calls: 0, uncertain: 0, uncertainMicros: 0 };
  const sections: BundleSectionResult[] = [];
  const errors: string[] = [];
  const warnings = [...plan.warnings];
  const remaining = Math.min(runCaps.capMicros - priorSpendMicros, plan.budget.remainingMicros);
  let dispatchStopped = false;
  const canSpend = (estimateMicros: number) => !dispatchStopped && withinBundleCap(spend.totalMicros, estimateMicros, remaining);
  const collect: PaidSection["collect"] = async (estimate, execute) => {
    const before = spend.calls;
    const context: BundleCollectionContext = {
      siteId: site.id, runId: run.id, expectedMicros: estimate,
      retryReleased: original !== undefined,
      beforeDispatch: async (micros) => {
        try {
          if (!canSpend(micros)) throw new BundleCapError("bundle cap reached before provider dispatch");
          await requireBundlePurchase(db, purchase);
        } catch (error) {
          dispatchStopped = true;
          throw error;
        }
      },
      // Count dispatched requests even when settlement, storage or a second
      // discovery source fails before the collector can return an aggregate.
      recordCharge: (micros, uncertain) => {
        spend.totalMicros += micros;
        spend.calls++;
        if (uncertain) {
          spend.uncertain++;
          spend.uncertainMicros += micros;
        }
      },
    };
    const result = await execute(context).catch((error) => {
      if (error instanceof BundleError || error instanceof ConnectorError) dispatchStopped = true;
      throw error;
    });
    if (spend.calls === before) {
      // Injected collectors may only supply an aggregate receipt.
      spend.totalMicros += result.spentMicros;
      spend.calls++;
    }
    return result;
  };

  sections.push(await collectKnowledgeSection(db, bundleSite, deps));
  sections.push(...(await collectCrawlAndGscSections(db, bundleSite, deps)));

  const paid = { plan, locale, attemptToken, canSpend, collect, deps, errors };
  for (const section of [collectKeywordSection, collectDiscoverySection, collectSerpSection, collectAeoSection]) {
    const before = { ...spend };
    const result = await section(db, paid);
    result.paidCalls = spend.calls - before.calls;
    result.costMicros = spend.totalMicros - before.totalMicros;
    if (spend.uncertain > before.uncertain) {
      result.partial = true;
      result.uncertainMicros = spend.uncertainMicros - before.uncertainMicros;
      const uncertainCharges = spend.uncertain - before.uncertain;
      result.detail = { ...asRecord(result.detail), uncertainCharges };
      errors.push(`${result.name}: ${uncertainCharges} unknown charges; estimates reserved`);
    }
    sections.push(result);
  }

  // Investigation uses the new SERP and AI observations. Only the unspent part
  // of both ceilings is available; the project ledger also checks concurrent work.
  try {
    const competitive = await deps.collectCompetitive(db, {
      ...purchase,
      languageCode: locale.languageCode, locationCode: locale.locationCode,
      remainingMicros: dispatchStopped ? 0 : Math.max(0, remaining - spend.totalMicros),
      resumeMeasurements: original?.measurements,
    });
    spend.totalMicros += competitive.costMicros;
    spend.uncertainMicros += competitive.uncertainMicros ?? 0;
    spend.calls += competitive.paidCalls;
    sections.push(competitive);
    if (competitive.error) errors.push(`competitive: ${competitive.error}`);
  } catch (error) {
    const reason = errorMessage(error);
    errors.push(`competitive: ${reason}`);
    sections.push({ name: "competitive", status: "failed", stored: 0, reused: 0, costMicros: 0, evidenceIds: [], error: reason });
  }

  const newsSection = await collectNewsSection(authority, {
    plan,
    locale,
    caps,
    deps,
    errors,
  });
  sections.push(newsSection);

  const capReached = spend.totalMicros > remaining || sections.some((section) => asRecord(section.detail).capReached === true);
  if (capReached) warnings.push("bundle cap reached during collection; the run is partial");
  const uncertainMicros = priorUncertainMicros + spend.uncertainMicros;
  if (priorUncertainMicros) warnings.push(`prior provider charges remain unknown; ${priorUncertainMicros} micros reserved`);

  const failedSections = sections.filter((section) => section.status === "failed").length;
  const partialSections = sections.filter((section) => section.partial).length;
  const storedSections = sections.filter(
    (section) => section.status === "stored" || section.status === "reused"
  ).length;
  const status: "COMPLETED" | "PARTIAL" | "FAILED" =
    storedSections === 0
      ? "FAILED"
      : failedSections > 0 || partialSections > 0 || capReached || uncertainMicros > 0
        ? "PARTIAL"
        : "COMPLETED";

  const completedAt = new Date();
  const [evidenceByKind, runEvidenceByKind, monthEvidenceByKind] = await Promise.all([
    countEvidenceByKind(db, { projectId: site.projectId, siteId: site.id, since: null }),
    countEvidenceByKind(db, { projectId: site.projectId, siteId: site.id, since: run.startedAt ?? now }),
    countEvidenceByKind(db, {
      projectId: site.projectId,
      siteId: site.id,
      since: monthStartUtc(month),
      until: monthEndUtc(month),
    }),
  ]);
  const totalCostMicros = priorSpendMicros + spend.totalMicros;
  const totalPaidCalls = priorPaidCalls + spend.calls;
  const reportFor = (sourceCount: number) => buildBundleReport({
    plan,
    runId: run.id,
    status,
    sections,
    totalCostMicros,
    paidCalls: totalPaidCalls,
    evidenceByKind,
    runEvidenceByKind,
    monthEvidenceByKind,
    newsSources: sourceCount,
    approvalReference: approval,
    startedAt: run.startedAt ?? now,
    completedAt,
    warnings,
    errors,
    previousAttempt,
    attemptCostMicros: spend.totalMicros,
    attemptPaidCalls: spend.calls,
    uncertainMicros,
  });

  const { report, sourceCount } = await db.$transaction(async (tx) => {
    if (!await lockActiveSite(tx, site.id, authority)) throw new BundleError("bundle site changed or retired before completion", 2);
    // Source writes increment this count, including on earlier attempts. A
    // deduplicated or failed news fetch must not erase the existing sources.
    const current = await tx.researchRun.findFirst({ where: activeBundleWhere(authority), select: { sourceCount: true } });
    if (!current) throw new BundleError("bundle attempt changed before completion", 4);
    const report = reportFor(current.sourceCount);
    const result = await tx.researchRun.updateMany({
      where: { ...activeBundleWhere(authority), sourceCount: current.sourceCount },
      data: {
        status,
        report: report as never,
        costMicros: totalCostMicros,
        completedAt,
        findingCount: 0,
        actionCount: 0,
        errorCode: status === "FAILED" ? "BUNDLE_FAILED" : status === "PARTIAL" ? "BUNDLE_PARTIAL" : null,
      },
    });
    if (result.count !== 1) throw new BundleError("bundle attempt changed before completion", 4);
    return { report, sourceCount: current.sourceCount };
  });

  return {
    status: status.toLowerCase() as "completed" | "partial" | "failed",
    exitCode: status === "FAILED" ? 1 : status === "PARTIAL" ? 5 : 0,
    plan,
    runId: run.id,
    receipt: receiptFromRun({
      ...run,
      status,
      costMicros: totalCostMicros,
      completedAt,
      sourceCount,
      report,
    }),
    sections,
    totalCostMicros,
    paidCalls: totalPaidCalls,
    error: status === "FAILED" ? "bundle stored no evidence" : undefined,
  };
}

async function claimBundleRun(
  db: BundleDb,
  input: {
    siteId: string;
    projectId: string;
    month: string;
    approval: string;
    attemptToken: string;
    plan: BundlePlan;
    now: Date;
  }
): Promise<{ run: RunRow; created: boolean }> {
  const data = {
    siteId: input.siteId,
    projectId: input.projectId,
    kind: "SEO" as const,
    trigger: "MANUAL" as const,
    status: "RUNNING" as const,
    title: `Monthly evidence bundle — ${input.month}`,
    brief: {
      version: 1,
      month: input.month,
      idempotencyKey: input.plan.idempotencyKey,
      approvalReference: input.approval,
      attemptToken: input.attemptToken,
      domain: input.plan.domain,
      locale: input.plan.locale,
      caps: input.plan.caps,
      selected: input.plan.selected,
      reuse: input.plan.reuse,
      missing: input.plan.missing,
      paidCalls: input.plan.paidCalls,
      estimatedMicros: input.plan.estimatedMicros,
      budget: input.plan.budget,
    } as never,
    topics: input.plan.selected.keywordQueries as never,
    recencyDays: 31,
    promptVersion: "monthly-bundle-v1",
    idempotencyKey: input.plan.idempotencyKey,
    requestedBy: "research-bundle-cli",
    startedAt: input.now,
  };

  const attempt = async (client: Prisma.TransactionClient) => {
    const existing = await client.researchRun.findFirst({
      where: { siteId: input.siteId, idempotencyKey: input.plan.idempotencyKey },
    });
    if (existing) checkBundleOwner(existing, input.projectId, input.plan.domain);
    if (existing) return { run: existing as RunRow, created: false };
    const run = await client.researchRun.create({ data });
    return { run: run as RunRow, created: true };
  };

  return db.$transaction(async (tx) => {
    // `pg_advisory_xact_lock` returns void, which Prisma cannot deserialize from
    // `$queryRaw`; `$executeRaw` only needs the affected-row count.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${input.plan.idempotencyKey}))`;
    if (!await lockActiveSite(tx, input.siteId, input.plan)) throw new BundleError("bundle site changed or retired", 2);
    return attempt(tx);
  });
}

async function resumeBundleRun(
  db: BundleDb,
  runId: string,
  expectedUpdatedAt: string | null,
  plan: BundlePlan,
  approval: string,
  attemptToken: string,
): Promise<{ run: RunRow; previousAttempt: unknown }> {
  const resume = async (client: Prisma.TransactionClient) => {
    const current = await client.researchRun.findFirst({ where: { id: runId } });
    if (!current) throw new BundleError(`bundle run ${runId} not found`, 2);
    checkBundleOwner(current, plan.projectId, plan.domain);
    if (current.status !== "PARTIAL" && current.status !== "FAILED") {
      throw new BundleError(`bundle run ${runId} is ${current.status}, not resumable`, 4);
    }
    if (!expectedUpdatedAt || toIso(current.updatedAt) !== expectedUpdatedAt) {
      throw new BundleError(`bundle run ${runId} changed after it was read; refusing a stale resume`, 4);
    }
    const previousAttempt = current.report ?? null;
    const changed = await client.researchRun.updateMany({
      where: {
        id: runId,
        siteId: plan.siteId,
        projectId: plan.projectId,
        kind: "SEO",
        promptVersion: "monthly-bundle-v1",
        idempotencyKey: plan.idempotencyKey,
        site: { projectId: plan.projectId, domain: plan.domain, retiredAt: null, project: { retiredAt: null } },
        status: { in: ["PARTIAL", "FAILED"] },
        updatedAt: new Date(expectedUpdatedAt),
      },
      data: {
        status: "RUNNING",
        brief: { ...asRecord(current.brief), domain: plan.domain, approvalReference: approval, attemptToken } as never,
        errorCode: null,
        completedAt: null,
        report: { previousAttempt } as never,
      },
    });
    if (changed.count !== 1) {
      throw new BundleError(`bundle run ${runId} was claimed by another resume; no paid calls were made`, 4);
    }
    const run = await client.researchRun.findFirst({ where: { id: runId } });
    if (!run) throw new BundleError(`bundle run ${runId} disappeared during resume`, 4);
    return { run: run as RunRow, previousAttempt };
  };

  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`monthly-bundle-resume:${runId}`}))`;
    if (!await lockActiveSite(tx, plan.siteId, plan)) throw new BundleError("bundle site changed or retired", 2);
    return resume(tx);
  });
}

type RunRow = {
  id: string;
  status: string;
  idempotencyKey: string | null;
  costMicros: number;
  createdAt: Date;
  updatedAt: Date;
  completedAt: Date | null;
  sourceCount: number;
  startedAt: Date | null;
  brief?: unknown;
  report?: unknown;
};

async function collectKnowledgeSection(
  db: BundleDb,
  site: { id: string; projectId: string },
  deps: BundleDeps
): Promise<BundleSectionResult> {
  try {
    const result = await deps.bridgeKnowledge(db, { projectId: site.projectId, siteId: site.id });
    return {
      name: "business_knowledge",
      status: result.stored > 0 ? "stored" : "skipped",
      stored: result.stored,
      reused: 0,
      costMicros: 0,
      evidenceIds: [],
      detail: result,
    };
  } catch (error) {
    return {
      name: "business_knowledge",
      status: "failed",
      stored: 0,
      reused: 0,
      costMicros: 0,
      evidenceIds: [],
      error: errorMessage(error),
    };
  }
}

async function collectCrawlAndGscSections(
  db: BundleDb,
  site: { id: string; projectId: string },
  deps: BundleDeps
): Promise<BundleSectionResult[]> {
  try {
    const result = await deps.backfill(db, site.id, { projectId: site.projectId });
    return [
      {
        name: "crawl",
        status: result.crawlEvidence > 0 ? "stored" : "skipped",
        stored: result.crawlEvidence,
        reused: 0,
        costMicros: 0,
        evidenceIds: [],
        detail: { window: result.window, skipped: result.skipped },
      },
      {
        name: "gsc",
        status: result.rankEvidence + result.pageEvidence > 0 ? "stored" : "skipped",
        stored: result.rankEvidence + result.pageEvidence,
        reused: 0,
        costMicros: 0,
        evidenceIds: [],
        detail: {
          rankEvidence: result.rankEvidence,
          pageEvidence: result.pageEvidence,
          window: result.window,
          skipped: result.skipped,
        },
      },
    ];
  } catch (error) {
    const failure = errorMessage(error);
    return [
      { name: "crawl", status: "failed", stored: 0, reused: 0, costMicros: 0, evidenceIds: [], error: failure },
      { name: "gsc", status: "failed", stored: 0, reused: 0, costMicros: 0, evidenceIds: [], error: failure },
    ];
  }
}

/**
 * The reason a priced section cannot run, or null when the market is known.
 *
 * Written as one function because all four priced collectors need the same answer, and a
 * section that reports "skipped" without saying why is indistinguishable from one that had
 * nothing to do. The market being unresolved is a fact about the *site*, not an error in
 * the run: it is reported beside the section, and the run itself succeeds.
 */
function pricedSectionBlocked(locale: BundleLocale): string | null {
  if (locale.locationCode != null) return null;
  return locale.unresolved ?? "no market is known, so a location-scoped call cannot be made";
}

type PaidSection = {
  plan: BundlePlan;
  locale: BundleLocale;
  attemptToken: string;
  canSpend: (estimateMicros: number) => boolean;
  collect: <T extends { spentMicros: number }>(
    estimate: number, execute: (bundle: BundleCollectionContext) => Promise<T>,
  ) => Promise<T>;
  deps: BundleDeps;
  errors: string[];
};

async function collectKeywordSection(db: BundleDb, input: PaidSection): Promise<BundleSectionResult> {
  const missing = input.plan.missing.keywordQueries;
  const reused = input.plan.reuse.keywordQueries.length;
  const blocked = pricedSectionBlocked(input.plan.locale);
  if (blocked) {
    return { name: "keyword_metrics", status: "skipped", stored: 0, reused, costMicros: 0, evidenceIds: [], error: blocked };
  }
  if (missing.length === 0) {
    return {
      name: "keyword_metrics",
      status: reused > 0 ? "reused" : "skipped",
      stored: 0,
      reused,
      costMicros: 0,
      evidenceIds: [],
    };
  }

  let stored = 0;
  const evidenceIds: string[] = [];
  let error: string | undefined;
  let capReached = false;

  for (const batch of chunk(missing, BUNDLE_COST_ESTIMATES.keywordBatchSize)) {
    const estimate = estimateKeywordBatchMicros(batch.length);
    if (!input.canSpend(estimate)) {
      capReached = true;
      error = "bundle cap reached before a keyword batch";
      break;
    }
    try {
      const result = await input.collect(estimate, (bundle) => input.deps.collectKeywordMetrics(db, {
        bundle,
        projectId: input.plan.projectId,
        siteId: input.plan.siteId,
        queries: batch,
        languageCode: input.plan.locale.languageCode,
        locationCode: input.plan.locale.locationCode!,
        attempt: input.attemptToken,
      }));
      stored += result.evidence.length;
      evidenceIds.push(...result.evidence.map((row) => row.id));
    } catch (caught) {
      error = errorMessage(caught);
      input.errors.push(`keyword_metrics: ${error}`);
      break;
    }
  }

  return {
    name: "keyword_metrics",
    status: error && stored === 0 ? "failed" : stored > 0 ? "stored" : "skipped",
    stored,
    reused,
    costMicros: 0,
    evidenceIds,
    partial: Boolean(error) || capReached,
    detail: { capReached, requested: missing.length },
    error,
  };
}

async function collectDiscoverySection(db: BundleDb, input: PaidSection): Promise<BundleSectionResult> {
  const missing = input.plan.missing.discoverySources;
  const reused = input.plan.reuse.discoverySources.length;
  if (input.plan.discovery.error) {
    const error = input.plan.discovery.error;
    input.errors.push(`keyword_discovery: ${error}`);
    return { name: "keyword_discovery", status: "failed", stored: 0, reused, costMicros: 0, evidenceIds: [], error };
  }
  const blocked = pricedSectionBlocked(input.plan.locale);
  if (blocked) {
    return { name: "keyword_discovery", status: "skipped", stored: 0, reused, costMicros: 0, evidenceIds: [], error: blocked };
  }
  if (missing.length === 0) {
    return {
      name: "keyword_discovery",
      status: reused > 0 ? "reused" : "skipped",
      stored: 0,
      reused,
      costMicros: 0,
      evidenceIds: [],
    };
  }

  let stored = 0;
  const evidenceIds: string[] = [];
  let error: string | undefined;
  let capReached = false;

  for (const { seed, product } of missing) {
    const estimate = BUNDLE_COST_ESTIMATES.discoveryPerSourceMicros;
    if (!input.canSpend(estimate)) {
      capReached = true;
      error = `bundle cap reached before ${product}`;
      break;
    }
    try {
      const result = await input.collect(estimate, (bundle) => input.deps.collectKeywordDiscovery(db, {
        bundle,
        discoveryProduct: product,
        projectId: input.plan.projectId,
        siteId: input.plan.siteId,
        queries: [seed],
        languageCode: input.plan.locale.languageCode,
        locationCode: input.plan.locale.locationCode!,
        attempt: input.attemptToken,
      }));
      stored += result.evidence.length;
      evidenceIds.push(...result.evidence.map((row) => row.id));
    } catch (caught) {
      capReached = caught instanceof BundleCapError;
      error = errorMessage(caught);
      input.errors.push(`keyword_discovery (${product}, ${seed}): ${error}`);
      if (caught instanceof BundleError || caught instanceof ConnectorError || !input.canSpend(estimate)) break;
    }
  }

  return {
    name: "keyword_discovery",
    status: error && stored === 0 ? "failed" : stored > 0 ? "stored" : "skipped",
    stored,
    reused,
    costMicros: 0,
    evidenceIds,
    partial: Boolean(error) || capReached,
    detail: { capReached, requested: missing.length },
    error,
  };
}

async function collectSerpSection(db: BundleDb, input: PaidSection): Promise<BundleSectionResult> {
  const missing = input.plan.missing.serpQueries;
  const reused = input.plan.reuse.serpQueries.length;
  const blocked = pricedSectionBlocked(input.plan.locale);
  if (blocked) {
    return { name: "serp_snapshots", status: "skipped", stored: 0, reused, costMicros: 0, evidenceIds: [], error: blocked };
  }
  if (missing.length === 0) {
    return {
      name: "serp_snapshots",
      status: reused > 0 ? "reused" : "skipped",
      stored: 0,
      reused,
      costMicros: 0,
      evidenceIds: [],
    };
  }

  let stored = 0;
  const evidenceIds: string[] = [];
  let error: string | undefined;
  let capReached = false;

  for (const query of missing) {
    const estimate = BUNDLE_COST_ESTIMATES.serpPerQueryMicros;
    if (!input.canSpend(estimate)) {
      capReached = true;
      error = "bundle cap reached before a SERP snapshot";
      break;
    }
    try {
      const result = await input.collect(estimate, (bundle) => input.deps.collectSerpSnapshots(db, {
        bundle,
        projectId: input.plan.projectId,
        siteId: input.plan.siteId,
        queries: [query],
        languageCode: input.locale.languageCode,
        locationCode: input.locale.locationCode!,
        domain: input.plan.domain,
        attempt: input.attemptToken,
      }));
      stored += result.evidence.length;
      evidenceIds.push(...result.evidence.map((row) => row.id));
    } catch (caught) {
      error = errorMessage(caught);
      input.errors.push(`serp_snapshots: ${error}`);
      break;
    }
  }

  return {
    name: "serp_snapshots",
    status: error && stored === 0 ? "failed" : stored > 0 ? "stored" : "skipped",
    stored,
    reused,
    costMicros: 0,
    evidenceIds,
    partial: Boolean(error) || capReached,
    detail: { capReached, requested: missing.length },
    error,
  };
}

async function collectAeoSection(db: BundleDb, input: PaidSection): Promise<BundleSectionResult> {
  const missing = input.plan.missing.aeoQuestions;
  const reused = input.plan.reuse.aeoQuestions.length;
  const blocked = pricedSectionBlocked(input.plan.locale);
  if (blocked) {
    return { name: "aeo_geo", status: "skipped", stored: 0, reused, costMicros: 0, evidenceIds: [], error: blocked };
  }
  if (missing.length === 0) {
    return {
      name: "aeo_geo",
      status: reused > 0 ? "reused" : "skipped",
      stored: 0,
      reused,
      costMicros: 0,
      evidenceIds: [],
    };
  }

  let stored = 0;
  const evidenceIds: string[] = [];
  const absent: string[] = [];
  const failed: Array<{ question: string; error: string }> = [];
  let error: string | undefined;
  let capReached = false;

  for (const question of missing) {
    const estimate = BUNDLE_COST_ESTIMATES.aiOverviewPerQuestionMicros;
    if (!input.canSpend(estimate)) {
      capReached = true;
      error = "bundle cap reached before an AI Overview question";
      break;
    }
    try {
      const result = await input.collect(estimate, (bundle) => input.deps.collectAiOverviews(db, {
        bundle,
        projectId: input.plan.projectId,
        siteId: input.plan.siteId,
        questions: [question],
        languageCode: input.locale.languageCode,
        locationCode: input.locale.locationCode!,
        domain: input.plan.domain,
        brand: input.plan.brand,
        attempt: input.attemptToken,
      }));
      stored += result.evidence.length;
      evidenceIds.push(...result.evidence.map((row) => row.id));
      absent.push(...result.absent);
      failed.push(...result.failed);
    } catch (caught) {
      failed.push({ question, error: errorMessage(caught) });
    }
  }

  for (const failure of failed) input.errors.push(`aeo_geo: ${failure.question}: ${failure.error}`);
  if (failed.length > 0 && stored === 0) error = failed[0]?.error ?? "all AI Overview questions failed";

  return {
    name: "aeo_geo",
    status: error ? "failed" : stored > 0 ? "stored" : "skipped",
    stored,
    reused,
    costMicros: 0,
    evidenceIds,
    partial: failed.length > 0 || capReached,
    detail: { absent, failed, capReached, requested: missing.length },
    error,
  };
}

async function collectNewsSection(
  authority: BundleAuthority,
  input: {
    plan: BundlePlan;
    locale: BundleLocale;
    caps: BundleCaps;
    deps: BundleDeps;
    errors: string[];
  }
): Promise<BundleSectionResult> {
  const sources: ResearchSourceInput[] = [];
  const seen = new Set<string>();
  let errors = 0;

  // Google News search is scoped to a country edition, so it is a priced, market-scoped
  // section exactly like the DataForSEO calls.
  if (input.locale.country == null) {
    return {
      name: "news_events",
      status: "skipped",
      stored: 0,
      reused: 0,
      costMicros: 0,
      evidenceIds: [],
      error: pricedSectionBlocked(input.locale) ?? undefined,
    };
  }

  for (const query of input.plan.selected.newsQueries) {
    if (sources.length >= input.caps.newsItems) break;
    try {
      const items = await input.deps.fetchNews({
        query,
        limit: input.caps.newsItems,
        language: input.locale.languageCode,
        country: input.locale.country,
        // The bundle feeds the timely lane, so stale items are not evidence.
        recencyDays: TIMELY_NEWS_DAYS,
      });
      for (const item of items) {
        if (sources.length >= input.caps.newsItems) break;
        const key = item.contentHash || item.url;
        if (seen.has(key)) continue;
        seen.add(key);
        sources.push({
          provider: item.provider,
          url: item.url,
          title: item.title,
          author: item.author,
          community: item.community,
          publishedAt: item.publishedAt,
          excerpt: item.excerpt,
          contentHash: item.contentHash,
          language: item.language,
          metadata: { ...(item.metadata ?? {}), query },
        });
      }
    } catch (caught) {
      errors += 1;
      input.errors.push(`news_events: ${query}: ${errorMessage(caught)}`);
    }
  }

  if (sources.length === 0) {
    return {
      name: "news_events",
      status: errors > 0 ? "failed" : "skipped",
      stored: 0,
      reused: 0,
      costMicros: 0,
      evidenceIds: [],
      error: errors > 0 ? "no news/event query returned a source" : undefined,
    };
  }

  try {
    const saved = await input.deps.saveNews(authority.runId, sources, authority);
    return {
      name: "news_events",
      status: "stored",
      stored: saved.length,
      reused: 0,
      costMicros: 0,
      evidenceIds: [],
      partial: errors > 0,
      detail: {
        queries: input.plan.selected.newsQueries,
        requested: input.plan.selected.newsQueries.length,
        failedQueries: errors,
      },
    };
  } catch (caught) {
    return {
      name: "news_events",
      status: "failed",
      stored: 0,
      reused: 0,
      costMicros: 0,
      evidenceIds: [],
      error: errorMessage(caught),
    };
  }
}

async function countEvidenceByKind(
  db: BundleDb,
  input: { projectId: string; siteId: string; since: Date | null; until?: Date }
): Promise<Record<string, number>> {
  try {
    const rows = await db.evidenceRecord.groupBy({
      by: ["kind"],
      where: {
        projectId: input.projectId,
        siteId: input.siteId,
        ...(input.since || input.until
          ? {
              observedAt: {
                ...(input.since ? { gte: input.since } : {}),
                ...(input.until ? { lt: input.until } : {}),
              },
            }
          : {}),
      },
      _count: { _all: true },
    });
    return Object.fromEntries(rows.map((row) => [row.kind, row._count._all]));
  } catch {
    return {};
  }
}

async function reusableValues(
  db: BundleDb,
  input: {
    projectId: string;
    siteId: string;
    kind: "serp_snapshot" | "ai_visibility_observation";
    since: Date;
    until: Date;
    key: "query" | "question";
    match: (dimensions: Record<string, unknown>) => boolean;
  }
): Promise<Set<string>> {
  const rows = await db.evidenceRecord.findMany({
    where: {
      projectId: input.projectId,
      siteId: input.siteId,
      kind: input.kind,
      supersededById: null,
      observedAt: { gte: input.since, lt: input.until },
    },
    select: { dimensions: true },
  });
  const values = new Set<string>();
  for (const row of rows) {
    const dimensions = asRecord(row.dimensions);
    if (!input.match(dimensions)) continue;
    const value = stringValue(dimensions[input.key]);
    if (value) values.add(normalizePhrase(value));
  }
  return values;
}

function summarizeRun(run: {
  id: string;
  status: string;
  createdAt: Date;
  updatedAt: Date;
  completedAt: Date | null;
  costMicros: number;
  sourceCount: number;
}): BundleRunSummary {
  return {
    id: run.id,
    status: run.status,
    createdAt: toIso(run.createdAt),
    updatedAt: toIso(run.updatedAt),
    completedAt: toIso(run.completedAt),
    costMicros: run.costMicros,
    sourceCount: run.sourceCount,
  };
}

function chunk<T>(values: T[], size: number): T[][] {
  const output: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    output.push(values.slice(index, index + size));
  }
  return output;
}

function normalizePhrase(value: string): string {
  return canonicalKeyword(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function latestBundleReceipt(report: unknown): Record<string, unknown> {
  let current = asRecord(report);
  while (true) {
    const bundle = asRecord(current.bundle);
    if (Object.keys(bundle).length > 0) return bundle;
    const previous = current.previousAttempt;
    if (!previous) return {};
    current = asRecord(previous);
  }
}

function originalBundlePlan(run: { brief: unknown; report: unknown }) {
  const brief = asRecord(run.brief);
  let report = asRecord(run.report);
  // Later receipts describe a narrowed selection and a remaining cap. Only
  // the original receipt can stand in for a missing field in the brief.
  while (report.previousAttempt) report = asRecord(report.previousAttempt);
  const bundle = asRecord(report.bundle);
  const capMicros = asRecord(brief.caps).capMicros ?? asRecord(bundle.caps).capMicros;
  const locale = bundleLocale(brief.locale ?? bundle.locale);
  const selected = asRecord(brief.selected ?? report.selected ?? bundle.selected);
  const validList = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every(entry => typeof entry === "string" && entry.trim());
  const { keywordQueries, discoverySeeds, serpQueries, aeoQuestions } = selected;
  if (!validList(keywordQueries) || !validList(discoverySeeds) || !validList(serpQueries) ||
      !validList(aeoQuestions) || !locale || !locale.languageCode.trim() ||
      typeof capMicros !== "number" || !Number.isSafeInteger(capMicros) || capMicros <= 0) {
    throw new BundleError("resume requires the original selections, locale and positive approved cap", 2);
  }
  const competitive = Array.isArray(report.sections)
    ? report.sections.find(section => asRecord(section).name === "competitive") : undefined;
  const receipts = asRecord(asRecord(competitive).detail).receipts;
  return {
    selected: { keywordQueries, discoverySeeds, serpQueries, aeoQuestions },
    locale, capMicros,
    measurements: Array.isArray(receipts) ? receipts.map(row => asRecord(row).measurement) : [],
  };
}

function bundleLocale(value: unknown): BundleLocale | null {
  const locale = asRecord(value);
  const marketSource = locale.marketSource;
  if (
    typeof locale.language !== "string" ||
    typeof locale.languageCode !== "string" ||
    !(locale.country === null || typeof locale.country === "string") ||
    !(locale.locationCode === null || typeof locale.locationCode === "number") ||
    !["override", "audience", "business", "measured", "unresolved"].includes(String(marketSource)) ||
    !(locale.unresolved === null || typeof locale.unresolved === "string")
  ) return null;
  return locale as BundleLocale;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  return value;
}

function fieldText(fields: Record<string, unknown>, key: string): string | null {
  const fact = asRecord(fields[key]);
  const value = fact.value;
  if (typeof value === "string") return value.trim() || null;
  if (Array.isArray(value)) {
    const parts = value.filter((entry): entry is string => typeof entry === "string");
    return parts.length > 0 ? parts.join("; ") : null;
  }
  return null;
}

function fieldList(fields: Record<string, unknown>, key: string): string[] {
  const fact = asRecord(fields[key]);
  const value = fact.value;
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
  }
  if (typeof value === "string" && value.trim()) return [value.trim()];
  return [];
}

function errorMessage(error: unknown): string {
  if (error instanceof ConnectorError) return `${error.status}: ${error.message}`;
  if (error instanceof Error) return error.message;
  return String(error);
}
