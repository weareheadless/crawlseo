import { createHash } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";

import { backfillSiteEvidence, type BackfillResult } from "@/lib/funnel/backfill";
import {
  attachDetectedCardsToInitiatives,
  type MonthlyInitiativeAttachResult,
} from "@/lib/funnel/monthly-initiative-attach";
import { parseOpportunityProposal } from "@/lib/funnel/proposal";
import { activeSiteEvidence } from "@/lib/funnel/evidence";
import {
  bridgeBusinessKnowledgeToEvidence,
  type BusinessKnowledgeBridgeResult,
} from "@/lib/projects/business-knowledge-evidence";
import {
  bridgeQuestionCoverageToEvidence,
  type QuestionCoverageResult,
} from "@/lib/research/question-coverage-evidence";
import { normalizeResearchSourceUrl } from "@/lib/research/evidence";
import { buildNewsQueriesForSite } from "@/lib/research/monthly-bundle";
import { usableTopicMap } from "@/lib/research/map-staleness";
import { storeProposals, type Proposal } from "@/lib/research/opportunity-generation";
import { buildClusterEvidenceCatalogue, selectClusterEvidence } from "@/lib/research/opportunity-evidence";
import {
  draftTimelyProposals,
  TIMELY_WINDOW_DAYS,
  type DraftResult,
  type DraftMarketFinding,
} from "@/lib/research/opportunity-drafting";
import { fetchGoogleNewsRssSearch } from "@/lib/research/providers/google-news-rss";
import type { ResearchProviderSource } from "@/lib/research/providers/types";
import { saveResearchSources } from "@/lib/research/service";
import { topicMapKey, type TopicMap } from "@/lib/research/topic-map";
import { loadTopicTaxonomy } from "@/lib/research/topic-taxonomy";
import { businessKnowledgeFields, providerCountry, resolveSiteContext } from "@/lib/site/context";

/**
 * Phase 5 weekly refresh.
 *
 * Weekly work is free: refresh the first-party evidence, run a bounded news
 * sweep, and raise a timely proposal only when a source is current. It does not
 * call DataForSEO, does not re-run the monthly bundle, and does not run the
 * generic cluster discovery (that would fork the reviewed topic map).
 *
 * The weekly run is a `ResearchRun` with key `weekly:<siteId>:<YYYY-Www>`; the
 * news sources are `ResearchSource` rows under that run. No task is created.
 */

export type WeeklyRefreshDb = PrismaClient;

export type WeeklyNewsItem = {
  provider: string;
  title: string;
  url: string;
  publishedAt: string | null;
  excerpt: string | null;
  contentHash: string | null;
};

export type WeeklyTimelyProposal = Proposal;

/** The platform's weekly market research run, as served by its read-only endpoint. */
export const MARKET_RESEARCH_FRESH_DAYS = 8;
const MARKET_RESEARCH_FRESH_MS = MARKET_RESEARCH_FRESH_DAYS * 24 * 60 * 60 * 1000;
/** A stalled platform call is a reported gap, not a hung weekly sweep. */
export const MARKET_RESEARCH_TIMEOUT_MS = 10_000;
/** One bound for both the timely inputs and the ResearchSource rows of a weekly run. */
export const WEEKLY_SOURCE_LIMIT = 20;
/** Findings are separate from sources; keep their model-written text bounded too. */
export const WEEKLY_MARKET_FINDING_LIMIT = 12;
export const MARKET_RESEARCH_PROVIDER = "market_research";

export type PlatformMarketResearchSource = {
  sourceId: string;
  url: string;
  title: string | null;
  excerpt: string | null;
  publishedAt: string | null;
  contentHash: string | null;
};

export type PlatformMarketResearchFinding = {
  findingId: string;
  statement: string;
  sourceIds: string[];
};

export type PlatformMarketResearchResponse = {
  siteId: string;
  runId: string;
  finishedAt: string;
  status: "completed" | "completed_with_gaps";
  sources: PlatformMarketResearchSource[];
  findings: PlatformMarketResearchFinding[];
};

export type WeeklyMarketFeed = {
  runId: string;
  finishedAt: string;
  status: "completed" | "completed_with_gaps";
  sources: PlatformMarketResearchSource[];
  findings: PlatformMarketResearchFinding[];
  rejectedSources: number;
  rejectedFindings: number;
};

export type WeeklyMarketFeedResult =
  | { ok: true; feed: WeeklyMarketFeed }
  | { ok: false; gap: string };

export type WeeklyMarketEvidence = {
  status: "completed" | "completed_with_gaps" | "unavailable" | "skipped";
  runId: string | null;
  finishedAt: string | null;
  /** Valid sources and findings the platform feed returned. */
  sourceCount: number;
  findingCount: number;
  /** What fitted the weekly bound and was passed on to drafting. */
  usedSourceCount: number;
  usedFindingCount: number;
  /** Why the feed could not be used; null when it was read successfully or skipped. */
  gap: string | null;
  /** Bound findings, with their cited sources resolved for the drafting call. */
  findings: DraftMarketFinding[];
  notes: string[];
};

export type WeeklyRefreshResult = {
  status: "planned" | "completed" | "existing" | "partial";
  runId: string | null;
  week: string;
  queries: string[];
  evidence: {
    crawl: number;
    gsc: number;
    knowledge: number;
    questionCoverage: number;
  };
  news: {
    fetched: number;
    stored: number;
    omitted: number;
    items: WeeklyNewsItem[];
  };
  market: WeeklyMarketEvidence;
  /** Explicit input gaps (for example a missing or failed weekly market feed). */
  gaps: string[];
  evidenceSelection: { notes: string[]; truncations: string[] };
  timely: {
    proposals: WeeklyTimelyProposal[];
    stored: number;
    dropped: Array<{ title: string; reason: string }>;
    rejected: Array<{ title: string; reason: string }>;
    errors: string[];
    truncations: string[];
    undecided: string[];
    expired: number;
    superseded: number;
    reason: string | null;
  };
  /** New cards filed under an open initiative of the latest monthly review. */
  initiatives: {
    attached: number;
    ambiguous: number;
  };
};

export type WeeklyMarketResearchFetcher = (input: {
  siteId: string;
  /** The platform's name for the site, `platform:<customerId>[:<siteRef>]`, when it registered it. */
  platformRef?: string | null;
  now: Date;
}) => Promise<WeeklyMarketFeedResult>;

export type WeeklyDeps = {
  backfill: (db: WeeklyRefreshDb, siteId: string, opts: { projectId: string }) => Promise<BackfillResult>;
  bridgeKnowledge: (
    db: WeeklyRefreshDb,
    opts: { projectId: string; siteId: string }
  ) => Promise<BusinessKnowledgeBridgeResult>;
  bridgeCoverage: (
    db: WeeklyRefreshDb,
    opts: { projectId: string; siteId: string }
  ) => Promise<QuestionCoverageResult>;
  fetchNews: (input: {
    query: string;
    limit?: number;
    language?: string;
    country?: string;
    recencyDays?: number;
  }) => Promise<ResearchProviderSource[]>;
  /** Optional test/alternative reader for the platform's finished weekly market run. */
  fetchMarketResearch?: WeeklyMarketResearchFetcher;
  saveNews: (runId: string, sources: ResearchProviderSource[]) => Promise<Array<{ id: string }>>;
  storeProposals: typeof storeProposals;
  draftTimely: typeof draftTimelyProposals;
  /** Place this week's cards under the open initiatives they are about. */
  attachInitiatives: (
    db: WeeklyRefreshDb,
    input: { siteId: string; projectId: string }
  ) => Promise<MonthlyInitiativeAttachResult>;
};

export const defaultWeeklyDeps: WeeklyDeps = {
  backfill: backfillSiteEvidence,
  bridgeKnowledge: bridgeBusinessKnowledgeToEvidence,
  bridgeCoverage: bridgeQuestionCoverageToEvidence,
  fetchNews: fetchGoogleNewsRssSearch,
  fetchMarketResearch: fetchPlatformWeeklyMarketResearch,
  saveNews: saveResearchSources,
  storeProposals,
  draftTimely: draftTimelyProposals,
  attachInitiatives: attachDetectedCardsToInitiatives,
};

export function isoWeekKey(now: Date): string {
  const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((date.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

export function weeklyKey(siteId: string, week: string): string {
  return `weekly:${siteId}:${week}`;
}

function emptyMarketEvidence(
  status: "skipped" | "unavailable" = "skipped",
  gap: string | null = null
): WeeklyMarketEvidence {
  return {
    status,
    runId: null,
    finishedAt: null,
    sourceCount: 0,
    findingCount: 0,
    usedSourceCount: 0,
    usedFindingCount: 0,
    gap,
    findings: [],
    notes: [],
  };
}

function recordOrNull(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

/**
 * A publication date is a fact supplied by the source or it is absent. Never
 * substitute the retrieval or run time: that would turn an undated page into
 * this week's news.
 */
function preservedDate(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const trimmed = value.trim();
  return Number.isFinite(Date.parse(trimmed)) ? trimmed : null;
}

function safeSourceUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const trimmed = value.trim();
  return normalizeResearchSourceUrl(trimmed) ? trimmed : null;
}

/**
 * Read the platform's existing weekly market research for one site.
 *
 * This is a read of evidence the platform already collected: it starts no
 * research and does not replay the platform's paid sweep. The platform bearer
 * is the one credential, redirects are refused so the bearer cannot be forwarded
 * to another host, and the call is bounded by a timeout.
 */
export async function fetchPlatformWeeklyMarketResearch(input: {
  siteId: string;
  platformRef?: string | null;
  now: Date;
  baseUrl?: string;
  token?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<WeeklyMarketFeedResult> {
  const baseUrl = (input.baseUrl ?? process.env.HEADLESS_PLATFORM_URL ?? "").trim().replace(/\/+$/, "");
  const token = (input.token ?? process.env.PLATFORM_INTERNAL_TOKEN ?? "").trim();
  if (!baseUrl || !token) {
    return {
      ok: false,
      gap: "weekly market research feed is not configured (HEADLESS_PLATFORM_URL or PLATFORM_INTERNAL_TOKEN is missing)",
    };
  }
  const fetchImpl = input.fetchImpl ?? fetch;
  // The platform answers for the site by its own ref; CrawlSEO's id is the fallback for a site it
  // did not register, which the platform does not hold.
  const requestedSite = input.platformRef?.trim() || input.siteId;
  const url = `${baseUrl}/api/internal/platform/sites/${encodeURIComponent(requestedSite)}/market-research`;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(input.timeoutMs ?? MARKET_RESEARCH_TIMEOUT_MS),
    });
  } catch (error) {
    const name = error && typeof error === "object" ? String((error as { name?: unknown }).name ?? "") : "";
    if (name === "TimeoutError" || name === "AbortError") {
      return { ok: false, gap: "weekly market research feed timed out" };
    }
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return { ok: false, gap: `weekly market research feed failed: ${detail}` };
  }
  if (response.redirected) {
    return { ok: false, gap: "weekly market research feed redirected; redirects are not followed" };
  }
  if (response.status >= 300 && response.status < 400) {
    return { ok: false, gap: `weekly market research feed redirected (HTTP ${response.status}); redirects are not followed` };
  }
  if (!response.ok) {
    return { ok: false, gap: `weekly market research feed returned HTTP ${response.status}` };
  }

  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    return { ok: false, gap: "weekly market research feed returned invalid JSON" };
  }
  const body = recordOrNull(raw);
  if (!body) return { ok: false, gap: "weekly market research feed returned an invalid response" };

  if (typeof body.siteId !== "string" || !body.siteId.trim() || body.siteId !== requestedSite) {
    return { ok: false, gap: `weekly market research feed is for site ${String(body.siteId ?? "none")}, not ${requestedSite}` };
  }
  if (body.status !== "completed" && body.status !== "completed_with_gaps") {
    return { ok: false, gap: `weekly market research feed is not completed (status ${String(body.status ?? "missing")})` };
  }
  const runId = cleanText(body.runId, 120);
  if (!runId) return { ok: false, gap: "weekly market research feed has no runId" };
  const finishedAt = preservedDate(body.finishedAt);
  if (!finishedAt) return { ok: false, gap: "weekly market research feed has no valid finishedAt" };
  if (input.now.getTime() - Date.parse(finishedAt) > MARKET_RESEARCH_FRESH_MS) {
    return {
      ok: false,
      gap: `weekly market research feed finished more than ${MARKET_RESEARCH_FRESH_DAYS} days ago (${finishedAt})`,
    };
  }
  if (!Array.isArray(body.sources) || !Array.isArray(body.findings)) {
    return { ok: false, gap: "weekly market research feed is missing sources or findings" };
  }

  const sources: PlatformMarketResearchSource[] = [];
  const sourceIds = new Set<string>();
  let rejectedSources = 0;
  for (const entry of body.sources) {
    const row = recordOrNull(entry);
    const sourceId = row ? cleanText(row.sourceId, 120) : null;
    const sourceUrl = row ? safeSourceUrl(row.url) : null;
    if (!row || !sourceId || !sourceUrl || sourceIds.has(sourceId)) {
      rejectedSources += 1;
      continue;
    }
    sourceIds.add(sourceId);
    const publishedAt = preservedDate(row.publishedAt);
    const contentHash = typeof row.contentHash === "string" && row.contentHash.trim()
      ? row.contentHash.trim().slice(0, 128)
      : null;
    sources.push({
      sourceId,
      url: sourceUrl,
      title: cleanText(row.title, 500),
      excerpt: cleanText(row.excerpt, 4_000),
      publishedAt,
      contentHash,
    });
  }

  const findings: PlatformMarketResearchFinding[] = [];
  const findingIds = new Set<string>();
  let rejectedFindings = 0;
  for (const entry of body.findings) {
    const row = recordOrNull(entry);
    const findingId = row ? cleanText(row.findingId, 120) : null;
    const statement = row ? cleanText(row.statement, 2_000) : null;
    const cited = row && Array.isArray(row.sourceIds)
      ? [...new Set(row.sourceIds
          .map((id) => cleanText(id, 120))
          .filter((id): id is string => Boolean(id)))]
      : [];
    // Bind every cited source id to a source in this response. A finding that
    // cites a source nobody supplied is not evidence and is dropped.
    if (
      !row || !findingId || !statement || cited.length === 0 ||
      findingIds.has(findingId) || cited.some((id) => !sourceIds.has(id))
    ) {
      rejectedFindings += 1;
      continue;
    }
    findingIds.add(findingId);
    findings.push({ findingId, statement, sourceIds: cited });
  }

  return {
    ok: true,
    feed: {
      runId,
      finishedAt,
      status: body.status,
      sources,
      findings,
      rejectedSources,
      rejectedFindings,
    },
  };
}

function researchContentHash(source: PlatformMarketResearchSource): string {
  if (source.contentHash) return source.contentHash;
  return createHash("sha256")
    .update([
      MARKET_RESEARCH_PROVIDER,
      source.sourceId,
      source.url,
      source.title ?? "",
      source.publishedAt ?? "",
      source.excerpt ?? "",
    ].join("\n"), "utf8")
    .digest("hex");
}

function marketProviderSource(
  source: PlatformMarketResearchSource,
  input: { siteId: string; feed: WeeklyMarketFeed; findingIds: string[] }
): ResearchProviderSource {
  const metadata: Record<string, unknown> = {
    source_id: source.sourceId,
    sourceId: source.sourceId,
    origin: "platform_market_research",
    siteId: input.siteId,
    runId: input.feed.runId,
    finishedAt: input.feed.finishedAt,
    status: input.feed.status,
    finding_ids: input.findingIds,
  };
  return {
    provider: MARKET_RESEARCH_PROVIDER,
    url: source.url,
    title: source.title ?? "",
    ...(source.excerpt ? { excerpt: source.excerpt } : {}),
    ...(source.publishedAt ? { publishedAt: source.publishedAt } : {}),
    contentHash: researchContentHash(source),
    metadata,
  };
}

function dedupeKeys(source: { url: string; contentHash?: string | null }): {
  url: string;
  hash: string | null;
} {
  const normalized = normalizeResearchSourceUrl(source.url);
  const hash = typeof source.contentHash === "string" && source.contentHash.trim()
    ? source.contentHash.trim()
    : null;
  return { url: normalized ?? source.url.trim(), hash };
}

function instantMs(value: string | null | undefined): number | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function isoWeekOfInstant(value: string | null | undefined): string | null {
  const ms = instantMs(value);
  return ms === null ? null : isoWeekKey(new Date(ms));
}

export async function runWeeklyRefresh(
  db: WeeklyRefreshDb,
  input: {
    siteId: string;
    week?: string;
    mode: "dry-run" | "execute";
    refresh?: boolean;
    approval?: string | null;
    now?: Date;
  },
  deps: WeeklyDeps = defaultWeeklyDeps
): Promise<WeeklyRefreshResult> {
  const startedAt = new Date();
  const now = input.now ?? new Date();
  const week = input.week?.trim() || isoWeekKey(now);
  if (!/^\d{4}-W\d{2}$/.test(week)) throw new Error("--week must be YYYY-Www");
  const site = await db.site.findUnique({
    where: { id: input.siteId },
    select: {
      id: true,
      domain: true,
      projectId: true,
      retiredAt: true,
      siteRef: true,
      project: { select: { externalProjectId: true, retiredAt: true } },
    },
  });
  if (!site) throw new Error(`site ${input.siteId} not found`);
  // The platform names its tenants by its own ids: the project's `platform:<customerId>` and, for
  // a site it registered, that site's siteRef. A site of an unregistered project keeps its own id.
  const external = site.project?.externalProjectId?.trim() ?? "";
  const platformRef = external.startsWith("platform:")
    ? site.siteRef?.trim() ? `${external}:${site.siteRef.trim()}` : external
    : null;
  if (site.retiredAt || site.project?.retiredAt) throw new Error(`site ${site.domain} or its project is retired`);
  if (!site.projectId) throw new Error(`site ${site.domain} is not attached to a project`);
  const activeOwner = {
    projectId: site.projectId,
    siteId: site.id,
    site: {
      is: {
        id: site.id,
        projectId: site.projectId,
        domain: site.domain,
        retiredAt: null,
        project: { is: { retiredAt: null } },
      },
    },
  };

  const context = await resolveSiteContext(db, site.id);
  if (context.siteId !== site.id || context.projectId !== site.projectId) {
    throw new Error(`site context ownership does not match site ${site.id}`);
  }
  const fields = await businessKnowledgeFields(db, site.projectId);
  const taxonomy = await loadTopicTaxonomy(db, site.id);
  const queries = buildNewsQueriesForSite({
    businessName: fieldText(fields, "businessName"),
    services: fieldList(fields, "services"),
    location: fieldText(fields, "location"),
    serviceArea: fieldList(fields, "serviceArea"),
    domain: site.domain,
    taxonomyQueries: taxonomy?.newsQueries,
  });

  const existing = await db.researchRun.findFirst({
    where: { projectId: site.projectId, siteId: site.id, kind: "SEO", idempotencyKey: weeklyKey(site.id, week) },
    orderBy: { createdAt: "desc" },
  });
  let prefetchedMarket: WeeklyMarketFeedResult | null = null;
  const report = existing?.report as {
    projectId?: string;
    site?: { id?: string; domain?: string };
    week?: string;
    evidence?: WeeklyRefreshResult["evidence"];
    evidenceSelection?: WeeklyRefreshResult["evidenceSelection"];
    news?: Partial<WeeklyRefreshResult["news"]>;
    market?: WeeklyMarketEvidence;
    gaps?: string[];
    timely?: WeeklyRefreshResult["timely"];
    initiatives?: WeeklyRefreshResult["initiatives"];
  } | null;
  const reportMatchesScope = Boolean(
    report?.projectId === site.projectId
    && report.site?.id === site.id
    && report.site?.domain === site.domain
    && report.week === week
  );
  const cachedTimely = report?.timely;
  const cachedResult = (status: "existing" | "partial"): WeeklyRefreshResult => ({
    status,
    runId: existing?.id ?? null,
    week,
    queries,
    evidence: report?.evidence ?? { crawl: 0, gsc: 0, knowledge: 0, questionCoverage: 0 },
    news: {
      fetched: report?.news?.fetched ?? 0,
      stored: report?.news?.stored ?? 0,
      omitted: report?.news?.omitted ?? 0,
      items: Array.isArray(report?.news?.items) ? report.news.items : [],
    },
    market: report?.market ?? emptyMarketEvidence(),
    gaps: Array.isArray(report?.gaps) ? report.gaps : [],
    evidenceSelection: {
      notes: Array.isArray(report?.evidenceSelection?.notes) ? report.evidenceSelection.notes : [],
      truncations: Array.isArray(report?.evidenceSelection?.truncations) ? report.evidenceSelection.truncations : [],
    },
    timely: {
      proposals: Array.isArray(cachedTimely?.proposals) ? cachedTimely.proposals : [],
      stored: typeof cachedTimely?.stored === "number" ? cachedTimely.stored : 0,
      dropped: Array.isArray(cachedTimely?.dropped) ? cachedTimely.dropped : [],
      rejected: Array.isArray(cachedTimely?.rejected) ? cachedTimely.rejected : [],
      errors: Array.isArray(cachedTimely?.errors) ? cachedTimely.errors : [],
      truncations: Array.isArray(cachedTimely?.truncations) ? cachedTimely.truncations : [],
      undecided: Array.isArray(cachedTimely?.undecided) ? cachedTimely.undecided : [],
      expired: typeof cachedTimely?.expired === "number" ? cachedTimely.expired : 0,
      superseded: typeof cachedTimely?.superseded === "number" ? cachedTimely.superseded : 0,
      reason: typeof cachedTimely?.reason === "string"
        ? cachedTimely.reason
        : status === "partial" ? "partial run" : "existing run",
    },
    initiatives: report?.initiatives ?? { attached: 0, ambiguous: 0 },
  });
  if (existing?.status === "PARTIAL" && reportMatchesScope && !input.refresh) {
    return cachedResult("partial");
  }
  if (existing?.status === "COMPLETED" && reportMatchesScope && !input.refresh) {
    const existingResult = () => cachedResult("existing");

    const currentWeek = isoWeekKey(now);
    const existingMarket = report?.market;
    const existingMarketRunId = typeof existingMarket?.runId === "string" && existingMarket.runId.trim()
      ? existingMarket.runId.trim()
      : null;
    const existingMarketWeek = isoWeekOfInstant(existingMarket?.finishedAt);
    const hasCurrentWeekMarket = Boolean(existingMarketRunId && existingMarketWeek && existingMarketWeek >= currentWeek);

    // A completed sweep is final unless this is an execute invocation and its
    // stored market evidence is absent or from an earlier ISO week. In that
    // case the platform's read-only feed is rechecked once; a dry run, or a
    // report already carrying this week's market run, never touches the network.
    if (hasCurrentWeekMarket || input.mode !== "execute") return existingResult();

    const readMarket = deps.fetchMarketResearch
      ?? defaultWeeklyDeps.fetchMarketResearch
      ?? fetchPlatformWeeklyMarketResearch;
    let checked: WeeklyMarketFeedResult;
    try {
      checked = await readMarket({ siteId: site.id, platformRef, now });
    } catch {
      return existingResult();
    }
    if (!checked.ok) return existingResult();

    const feed = checked.feed;
    const feedWeek = isoWeekOfInstant(feed.finishedAt);
    const feedFinishedMs = instantMs(feed.finishedAt);
    const existingFinishedMs = instantMs(existingMarket?.finishedAt);
    const sameRun = existingMarketRunId !== null && feed.runId === existingMarketRunId;
    const fromCurrentWeek = feedWeek !== null && feedWeek >= currentWeek;
    const newerThanExisting = existingMarketRunId === null
      || existingFinishedMs === null
      || (feedFinishedMs !== null && feedFinishedMs > existingFinishedMs);
    if (sameRun || !fromCurrentWeek || !newerThanExisting) return existingResult();

    // Reuse the existing completed run and the normal refresh path below,
    // carrying the feed already read so it is not requested a second time.
    prefetchedMarket = checked;
  }

  if (input.mode === "dry-run") {
    return {
      status: "planned",
      runId: null,
      week,
      queries,
      evidence: { crawl: 0, gsc: 0, knowledge: 0, questionCoverage: 0 },
      news: { fetched: 0, stored: 0, omitted: 0, items: [] },
      market: emptyMarketEvidence(),
      gaps: [],
      evidenceSelection: { notes: [], truncations: [] },
      timely: { proposals: [], stored: 0, dropped: [], rejected: [], errors: [], truncations: [], undecided: [], expired: 0, superseded: 0, reason: "dry run" },
      initiatives: { attached: 0, ambiguous: 0 },
    };
  }

  const run = existing
    ? await (async () => {
        if (existing.status === "RUNNING") {
          throw new Error("weekly run is already running; refusing concurrent refresh claim");
        }
        const data = { status: "RUNNING" as const, completedAt: null, errorCode: null };
        const claimed = await db.researchRun.updateMany({
          where: {
            id: existing.id,
            projectId: site.projectId,
            siteId: site.id,
            kind: "SEO",
            idempotencyKey: weeklyKey(site.id, week),
            status: existing.status,
            updatedAt: existing.updatedAt,
          },
          data,
        });
        if (claimed.count !== 1) throw new Error("weekly run ownership or status changed before refresh");
        return { ...existing, ...data };
      })()
    : await db.researchRun.create({
        data: {
          siteId: site.id,
          projectId: site.projectId,
          kind: "SEO",
          trigger: "SCHEDULED",
          status: "RUNNING",
          title: `Weekly refresh — ${week}`,
          brief: {
            week,
            approvalReference: input.approval ?? null,
            queries,
            cadence: "weekly",
          } as never,
          topics: queries as never,
          recencyDays: 14,
          promptVersion: "weekly-refresh-v1",
          idempotencyKey: weeklyKey(site.id, week),
          requestedBy: "research-weekly-cli",
          startedAt: now,
        },
      });

  try {
    const backfill = await deps.backfill(db, site.id, { projectId: site.projectId });
    const knowledge = await deps.bridgeKnowledge(db, { projectId: site.projectId, siteId: site.id });
    const coverage = await deps.bridgeCoverage(db, { projectId: site.projectId, siteId: site.id });

    // Weekly market evidence is read from the platform before the RSS sweep so
    // its sources take their place first under the one weekly bound. A missing
    // or failed feed is an explicit gap, never a failed weekly run: the free
    // first-party refresh and RSS sweep still run.
    const gaps: string[] = [];
    const marketNotes: string[] = [];
    let feed: WeeklyMarketFeed | null = null;
    let market = emptyMarketEvidence();
    try {
      const readMarket = deps.fetchMarketResearch
        ?? defaultWeeklyDeps.fetchMarketResearch
        ?? fetchPlatformWeeklyMarketResearch;
      const result = prefetchedMarket ?? await readMarket({ siteId: site.id, platformRef, now });
      if (!result.ok) {
        market = emptyMarketEvidence("unavailable", result.gap);
        gaps.push(result.gap);
      } else {
        feed = result.feed;
        if (feed.status === "completed_with_gaps") {
          gaps.push("weekly market research feed completed with gaps; some collection inputs may be missing");
        }
        market = {
          status: feed.status,
          runId: feed.runId,
          finishedAt: feed.finishedAt,
          sourceCount: feed.sources.length,
          findingCount: feed.findings.length,
          usedSourceCount: 0,
          usedFindingCount: 0,
          gap: null,
          findings: [],
          notes: [],
        };
        if (feed.rejectedSources > 0) {
          marketNotes.push(`${feed.rejectedSources} market research source(s) were invalid and skipped`);
        }
        if (feed.rejectedFindings > 0) {
          marketNotes.push(`${feed.rejectedFindings} market research finding(s) were invalid or cited no supplied source and were skipped`);
        }
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
      const gap = `weekly market research feed failed: ${detail}`;
      market = emptyMarketEvidence("unavailable", gap);
      gaps.push(gap);
    }

    const selected: Array<{ source: ResearchProviderSource; market?: PlatformMarketResearchSource }> = [];
    const seenUrls = new Set<string>();
    const seenHashes = new Set<string>();
    const addSelected = (source: ResearchProviderSource, marketSource?: PlatformMarketResearchSource): boolean => {
      const keys = dedupeKeys(source);
      if (seenUrls.has(keys.url) || (keys.hash !== null && seenHashes.has(keys.hash))) return false;
      if (selected.length >= WEEKLY_SOURCE_LIMIT) return false;
      seenUrls.add(keys.url);
      if (keys.hash !== null) seenHashes.add(keys.hash);
      selected.push({ source, market: marketSource });
      return true;
    };

    let marketCandidateCount = 0;
    if (feed) {
      for (const source of feed.sources) {
        marketCandidateCount += 1;
        const providerSource = marketProviderSource(source, { siteId: site.id, feed, findingIds: [] });
        addSelected(providerSource, source);
      }
    }

    const rssFetched: ResearchProviderSource[] = [];
    let failedNewsQueries = 0;
    for (const query of queries) {
      try {
        const items = await deps.fetchNews({
          query,
          limit: 10,
          language: context.language,
          country: context.country ?? providerCountry(context) ?? undefined,
          recencyDays: TIMELY_WINDOW_DAYS,
        });
        for (const item of items) {
          const keys = dedupeKeys(item);
          const duplicate = rssFetched.some((existingItem) => {
            const existingKeys = dedupeKeys(existingItem);
            return existingKeys.url === keys.url || (keys.hash !== null && existingKeys.hash === keys.hash);
          });
          if (duplicate) continue;
          rssFetched.push({ ...item, metadata: { ...(item.metadata ?? {}), query } });
        }
      } catch {
        failedNewsQueries += 1;
      }
    }
    if (failedNewsQueries > 0) {
      gaps.push(`${failedNewsQueries} of ${queries.length} weekly news queries failed; source coverage is incomplete`);
    }
    for (const item of rssFetched) addSelected(item);

    const fetchedCount = marketCandidateCount + rssFetched.length;
    const omitted = Math.max(0, fetchedCount - selected.length);

    const selectedMarketEntries = selected.flatMap((entry) =>
      entry.market ? [{ providerSource: entry.source, marketSource: entry.market }] : []
    );
    const selectedMarketById = new Map(
      selectedMarketEntries.map((entry) => [entry.marketSource.sourceId, entry.marketSource])
    );
    // Only findings whose cited source ids all survived into the bounded input
    // are passed on: a citation to a dropped or unknown source is not bound
    // evidence. Model statements stay separate from each source's literal text.
    const boundFeedFindings = feed
      ? feed.findings.filter((finding) => finding.sourceIds.every((id) => selectedMarketById.has(id)))
      : [];
    const omittedFindings = feed ? feed.findings.length - boundFeedFindings.length : 0;
    const boundedFindings = boundFeedFindings.slice(0, WEEKLY_MARKET_FINDING_LIMIT);
    if (feed && omittedFindings > 0) {
      marketNotes.push(`${omittedFindings} market research finding(s) cited sources outside the weekly bound and were omitted`);
    }
    if (boundFeedFindings.length > boundedFindings.length) {
      marketNotes.push(`${boundFeedFindings.length - boundedFindings.length} market research finding(s) were omitted at the ${WEEKLY_MARKET_FINDING_LIMIT}-finding bound`);
    }
    const draftFindings: DraftMarketFinding[] = boundedFindings.map((finding) => ({
      findingId: finding.findingId,
      statement: finding.statement,
      sourceIds: [...finding.sourceIds],
      sources: finding.sourceIds.map((id) => {
        const source = selectedMarketById.get(id)!;
        return { sourceId: source.sourceId, url: source.url, title: source.title, publishedAt: source.publishedAt };
      }),
    }));
    for (const entry of selectedMarketEntries) {
      const findingIds = boundedFindings
        .filter((finding) => finding.sourceIds.includes(entry.marketSource.sourceId))
        .map((finding) => finding.findingId);
      entry.providerSource.metadata = {
        ...(entry.providerSource.metadata ?? {}),
        finding_ids: findingIds,
      };
    }
    if (feed) {
      market = {
        ...market,
        usedSourceCount: selectedMarketEntries.length,
        usedFindingCount: draftFindings.length,
        findings: draftFindings,
        notes: marketNotes,
      };
    }

    const toSave = selected.map((entry) => entry.source);
    const saved = toSave.length > 0 ? await deps.saveNews(run.id, toSave) : [];
    const newsItems: WeeklyNewsItem[] = selected.map((entry) => ({
      provider: entry.source.provider,
      title: entry.source.title,
      url: entry.source.url,
      publishedAt: entry.source.publishedAt ?? null,
      excerpt: entry.source.excerpt ?? null,
      contentHash: entry.source.contentHash ?? null,
    }));

    const month = now.toISOString().slice(0, 7);
    const topicRun = await db.researchRun.findFirst({
      where: {
        projectId: site.projectId,
        siteId: site.id,
        kind: "SEO",
        status: "COMPLETED",
        idempotencyKey: topicMapKey(site.id, month),
      },
      orderBy: { createdAt: "desc" },
    });
    const topicReport = topicRun?.report as { map?: TopicMap } | null;
    const candidateMap = topicReport?.map;
    const map = usableTopicMap(candidateMap, { siteId: site.id, projectId: site.projectId, domain: site.domain, month })
      ? candidateMap
      : null;
    const checkRevision = map && topicRun
      ? async (tx: Prisma.TransactionClient): Promise<void> => {
          const current = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT m.id FROM "ResearchRun" m
            JOIN "Site" s ON s.id = m."siteId" AND s."projectId" = m."projectId"
            JOIN "Project" p ON p.id = s."projectId"
            WHERE m.id = ${topicRun.id}
              AND m."updatedAt" = ${topicRun.updatedAt}
              AND m."projectId" = ${site.projectId}
              AND m."siteId" = ${site.id}
              AND m.kind = 'SEO'
              AND m.status = 'COMPLETED'
              AND m."idempotencyKey" = ${topicMapKey(site.id, month)}
              AND s.domain = ${site.domain}
              AND s."retiredAt" IS NULL
              AND p."retiredAt" IS NULL
            FOR SHARE OF m, s, p`;
          if (current.length !== 1) {
            throw new Error("site scope or monthly topic map changed during weekly drafting");
          }
        }
      : undefined;
    const clusters = map
      ? await db.demandMapCluster.findMany({
          where: {
            projectId: site.projectId,
            siteId: site.id,
            slug: { in: map.clusters.map((cluster) => cluster.slug) },
            supersededAt: null,
          },
          select: { id: true, slug: true },
        })
      : [];
    const knowledgeEvidence = await db.evidenceRecord.findMany({
      where: { ...activeSiteEvidence(site.projectId, site.id), kind: "knowledge_fact" },
      select: { id: true },
    });
    const clusterEvidenceRows = map
      ? await db.evidenceRecord.findMany({
          where: {
            ...activeSiteEvidence(site.projectId, site.id),
            kind: {
              in: [
                "keyword_rank",
                "keyword_metrics",
                "serp_snapshot",
                "competitor_rank",
                "keyword_universe_membership",
              ],
            },
          },
          select: { id: true, kind: true, dimensions: true, metrics: true, observedAt: true },
        })
      : [];
    const clusterEvidenceSelection = map
      ? selectClusterEvidence(map.clusters, clusterEvidenceRows)
      : { idsByCluster: new Map<string, string[]>(), notes: [], truncations: [], unfiled: [] };
    const clusterEvidence = clusterEvidenceSelection.idsByCluster;

    // Expire timely items that were detected but never accepted. Expiry is a
    // park, not a delete: the row and its evidence stay for audit.
    const expiring = await db.opportunity.findMany({
      where: {
        projectId: site.projectId,
        siteId: site.id,
        status: "detected",
        detectedBy: { in: ["phase3:topic-map", "phase5:weekly"] },
      },
      select: { id: true, detectedBy: true, status: true, recommendationDecision: true, updatedAt: true },
    });
    let expiredCount = 0;
    for (const row of expiring
      .filter((row) => {
        const proposal = parseOpportunityProposal(row.recommendationDecision);
        return Boolean(proposal?.expiresAt && Date.parse(proposal.expiresAt) <= now.getTime());
      })) {
      const result = await db.opportunity.updateMany({
        where: {
          ...activeOwner,
          id: row.id,
          detectedBy: row.detectedBy,
          status: "detected",
          updatedAt: { equals: row.updatedAt, lt: startedAt },
        },
        data: { status: "parked", parkReason: "timely item expired" },
      });
      expiredCount += result.count;
    }

    const timely: DraftResult = map
      ? await deps.draftTimely({
          map,
          marketScope: map.marketScope,
          evidenceByCluster: buildClusterEvidenceCatalogue(map.clusters, clusterEvidenceRows, clusterEvidence),
          aeoQuestions: [],
          news: newsItems.map((item) => ({
            id: item.url,
            title: item.title,
            url: item.url,
            publishedAt: item.publishedAt,
            excerpt: item.excerpt,
          })),
          marketFindings: draftFindings,
          knowledgeEvidenceIds: knowledgeEvidence.map((row) => row.id),
          now,
        })
      : {
          proposals: [],
          errors: ["no topic map for this month"],
          rejected: [],
          truncations: [],
          summary: null,
          model: null,
          pageDecisions: [],
          undecided: [],
      };

    const draftTruncations = timely.truncations;
    let stored = 0;
    let dropped: Array<{ title: string; reason: string }> = [];
    let supersededCount = 0;
    if (map) {
      if (timely.proposals.length > 0) {
        const result = await deps.storeProposals(db, {
          projectId: site.projectId,
          siteId: site.id,
          domain: site.domain,
          map,
          topicMapRunId: topicRun?.id ?? "",
          checkRevision,
          startedAt,
          proposals: timely.proposals,
          detectedBy: "phase5:weekly",
          evidenceIds: new Set([
            ...[...clusterEvidence.values()].flat(),
            ...knowledgeEvidence.map((row) => row.id),
          ]),
          knowledgeEvidenceIds: knowledgeEvidence.map((row) => row.id),
          clusters,
        });
        stored = result.stored.length;
        dropped = result.dropped;
      }
      const fullySuccessfulDraft = timely.errors.length === 0
        && timely.rejected.length === 0
        && draftTruncations.length === 0
        && clusterEvidenceSelection.truncations.length === 0
        && timely.undecided.length === 0
        && gaps.length === 0
        && marketNotes.length === 0
        && omitted === 0
        && omittedFindings === 0
        && boundFeedFindings.length === boundedFindings.length
        && dropped.length === 0;
      const currentKeys = new Set(timely.proposals.map((proposal) => proposal.dedupKey));
      if (fullySuccessfulDraft && checkRevision) {
        supersededCount = await db.$transaction(async (tx) => {
          await checkRevision(tx);
          const existingTimely = await tx.opportunity.findMany({
            where: {
              ...activeOwner,
              detectedBy: "phase5:weekly",
              status: "detected",
              updatedAt: { lt: startedAt },
            },
            select: { id: true, dedupKey: true, updatedAt: true },
          });
          const stale = existingTimely.filter((row) => !currentKeys.has(row.dedupKey));
          if (stale.length === 0) return 0;
          const superseded = await tx.opportunity.updateMany({
            where: {
              ...activeOwner,
              detectedBy: "phase5:weekly",
              status: "detected",
              updatedAt: { lt: startedAt },
              id: { in: stale.map((row) => row.id) },
              OR: stale.map((row) => ({
                id: row.id,
                dedupKey: row.dedupKey,
                updatedAt: row.updatedAt,
              })),
            },
            data: { status: "parked", parkReason: "superseded by refreshed timely sweep" },
          });
          return superseded.count;
        });
      }
    } else if (!map) {
      dropped = [{ title: "timely proposals", reason: "no topic map for this month; proposals were not stored" }];
    }

    // The monthly review placed last month's cards; a card this sweep raised
    // about a page an open initiative already covers is evidence for work in
    // progress, so it joins that initiative instead of asking for a second
    // acceptance. A card the review kept standalone is not touched.
    const attachment = await deps.attachInitiatives(db, {
      siteId: site.id,
      projectId: site.projectId,
    });

    const evidence = {
      crawl: backfill.crawlEvidence,
      gsc: backfill.rankEvidence + backfill.pageEvidence,
      knowledge: knowledge.stored,
      questionCoverage: coverage.stored,
    };
    const draftIncomplete = draftTruncations.length > 0
      || clusterEvidenceSelection.truncations.length > 0
      || timely.errors.length > 0
      || timely.rejected.length > 0
      || timely.undecided.length > 0
      || dropped.length > 0;
    const report = {
      version: 1,
      week,
      site: { id: site.id, domain: site.domain },
      projectId: site.projectId,
      evidence,
      news: { fetched: fetchedCount, stored: saved.length, omitted, items: newsItems },
      market,
      gaps,
      evidenceSelection: {
        notes: clusterEvidenceSelection.notes,
        truncations: clusterEvidenceSelection.truncations,
      },
      timely: {
        proposals: timely.proposals,
        stored,
        dropped,
        rejected: timely.rejected,
        errors: timely.errors,
        truncations: draftTruncations,
        undecided: timely.undecided,
        expired: expiredCount,
        superseded: supersededCount,
        reason: timely.errors.length > 0 ? timely.errors.join("; ") : timely.summary,
      },
      initiatives: { attached: attachment.attached, ambiguous: attachment.ambiguous },
      approvalReference: input.approval ?? null,
      generatedAt: new Date().toISOString(),
      counts: {
        queries: queries.length,
        newsFetched: fetchedCount,
        newsStored: saved.length,
        newsOmitted: omitted,
        marketSources: market.usedSourceCount,
        marketFindings: market.usedFindingCount,
        timelyProposals: timely.proposals.length,
        timelyStored: stored,
        initiativeAttached: attachment.attached,
        initiativeAmbiguous: attachment.ambiguous,
      },
    };
    const completedRun = await db.researchRun.updateMany({
      where: {
        id: run.id,
        ...activeOwner,
        kind: "SEO",
        idempotencyKey: weeklyKey(site.id, week),
        status: "RUNNING",
      },
      data: {
        status: draftIncomplete ? "PARTIAL" : "COMPLETED",
        report: report as never,
        completedAt: new Date(),
        sourceCount: saved.length,
        findingCount: 0,
        actionCount: 0,
        costMicros: 0,
      },
    });
    if (completedRun.count !== 1) throw new Error("weekly run ownership or status changed before completion");
    return {
      status: draftIncomplete ? "partial" : "completed",
      runId: run.id,
      week,
      queries,
      evidence,
      news: { fetched: fetchedCount, stored: saved.length, omitted, items: newsItems },
      market,
      gaps,
      evidenceSelection: {
        notes: clusterEvidenceSelection.notes,
        truncations: clusterEvidenceSelection.truncations,
      },
      timely: {
        proposals: timely.proposals,
        stored,
        dropped,
        rejected: timely.rejected,
        errors: timely.errors,
        truncations: draftTruncations,
        undecided: timely.undecided,
        expired: expiredCount,
        superseded: supersededCount,
        reason: timely.errors.length > 0 ? timely.errors.join("; ") : timely.summary,
      },
      initiatives: { attached: attachment.attached, ambiguous: attachment.ambiguous },
    };
  } catch (error) {
    await db.researchRun.updateMany({
      where: {
        id: run.id,
        ...activeOwner,
        kind: "SEO",
        idempotencyKey: weeklyKey(site.id, week),
        status: "RUNNING",
      },
      data: {
        status: "FAILED",
        completedAt: new Date(),
        errorCode: "WEEKLY_REFRESH_FAILED",
        report: { error: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500) } as never,
      },
    });
    throw error;
  }
}

export function renderWeeklyReport(result: WeeklyRefreshResult, domain: string): string {
  const lines: string[] = [];
  lines.push(`# Weekly refresh — ${domain} — ${result.week}`);
  lines.push("");
  lines.push(`Run ${result.runId ?? "not stored"} · status ${result.status}. Free weekly work: first-party evidence and news, no DataForSEO.`);
  lines.push("");
  lines.push("## Evidence refreshed");
  lines.push("");
  lines.push(`- Crawl observations: ${result.evidence.crawl}`);
  lines.push(`- GSC observations: ${result.evidence.gsc}`);
  lines.push(`- Business knowledge facts: ${result.evidence.knowledge}`);
  lines.push(`- Question coverage: ${result.evidence.questionCoverage}`);
  lines.push("");
  lines.push("## News sweep");
  lines.push("");
  lines.push(`- Queries: ${result.queries.length}`);
  lines.push(`- Sources fetched: ${result.news.fetched}; stored: ${result.news.stored}; omitted: ${result.news.omitted}`);
  lines.push("");
  if (result.news.items.length > 0) {
    lines.push("| Published | Source |");
    lines.push("|---|---|");
    for (const item of result.news.items) {
      lines.push(`| ${item.publishedAt?.slice(0, 10) ?? "—"} | ${item.title.replace(/\|/g, "\\|")} |`);
    }
    lines.push("");
  }
  lines.push("## Weekly market evidence");
  lines.push("");
  for (const gap of result.gaps) lines.push(`- Input gap: ${gap}`);
  if (result.market.gap) {
    lines.push(`- Gap: ${result.market.gap}`);
  } else if (result.market.status === "skipped") {
    lines.push("- Skipped (no platform read in this mode/run).");
  } else {
    lines.push(`- Run ${result.market.runId ?? "—"} · ${result.market.status} · finished ${result.market.finishedAt ?? "—"}`);
    lines.push(`- Sources used: ${result.market.usedSourceCount} of ${result.market.sourceCount}; findings used: ${result.market.usedFindingCount} of ${result.market.findingCount}`);
  }
  for (const note of result.market.notes ?? []) lines.push(`- Note: ${note}`);
  if (result.evidenceSelection.notes.length > 0 || result.evidenceSelection.truncations.length > 0) {
    lines.push("");
    lines.push("## Evidence selection");
    lines.push("");
    for (const note of result.evidenceSelection.notes) lines.push(`- Note: ${note}`);
    for (const omission of result.evidenceSelection.truncations) lines.push(`- Omitted: ${omission}`);
  }
  lines.push("");
  lines.push("## Timely proposals");
  lines.push("");
  for (const error of result.timely.errors) lines.push(`- Draft error: ${error}`);
  for (const omission of result.timely.truncations) lines.push(`- Draft omission: ${omission}`);
  for (const slug of result.timely.undecided) lines.push(`- Undecided topic: ${slug}`);
  for (const item of result.timely.rejected) lines.push(`- Rejected: ${item.title} — ${item.reason}`);
  for (const item of result.timely.dropped) lines.push(`- Not stored: ${item.title} — ${item.reason}`);
  if (result.timely.errors.length > 0 || result.timely.truncations.length > 0
    || result.timely.undecided.length > 0 || result.timely.rejected.length > 0 || result.timely.dropped.length > 0) {
    lines.push("");
  }
  if (result.timely.expired > 0) lines.push(`- Expired timely items parked: ${result.timely.expired}`);
  if (result.initiatives.attached > 0) {
    lines.push(`- Cards filed under an open monthly initiative: ${result.initiatives.attached}`);
  }
  if (result.initiatives.ambiguous > 0) {
    lines.push(`- Cards left standalone because two open initiatives name their page: ${result.initiatives.ambiguous}`);
  }
  lines.push(`- Stored proposals: ${result.timely.stored}`);
  if (result.timely.proposals.length === 0) {
    lines.push(`No timely proposal. ${result.timely.reason ?? ""}`);
  } else {
    for (const proposal of result.timely.proposals) {
      lines.push(`- **${proposal.title}** — ${proposal.whyNow ?? ""}`);
      lines.push(`  - Action: ${proposal.action}`);
      lines.push(`  - Target: ${proposal.target.url ?? (proposal.target.newAsset ? "new asset" : "none")}`);
      lines.push(`  - Expires: ${proposal.expiresAt?.slice(0, 10) ?? "—"}`);
    }
  }
  lines.push("");
  lines.push("## Limits");
  lines.push("");
  lines.push("- Weekly work does not call DataForSEO and does not re-run the monthly bundle.");
  lines.push("- The crawl itself is a separate scheduled job; this run projects the latest completed crawl and Search Console window.");
  lines.push("- No task is created; a timely proposal still needs human acceptance on the board.");
  lines.push("");
  return lines.join("\n");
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
  if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
  if (typeof value === "string" && value.trim()) return [value.trim()];
  return [];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
