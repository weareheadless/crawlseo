import { IssueType, type OpportunityType, type PrismaClient } from "@prisma/client";

import { storeEvidenceRecord, type EvidenceDb } from "@/lib/funnel/evidence";
import { currentPerformanceWindow, readPagePerformance, readQueryPagePerformance } from "@/lib/funnel/gsc-performance";
import { previousWindow } from "@/lib/funnel/performance-window";
import { bridgeBusinessKnowledgeToEvidence } from "@/lib/projects/business-knowledge-evidence";
import { bridgeQuestionCoverageToEvidence } from "@/lib/research/question-coverage-evidence";
import { brandTermsFromDomain, runDetectors, type DisabledDetector } from "@/lib/funnel/detectors";
import { ALL_CAPABILITIES, capabilitiesOwnedBy } from "@/lib/funnel/capabilities";
import { reassessLegacyFindings } from "@/lib/research/reassess-findings";
import type { OpportunityDb } from "@/lib/funnel/opportunity";

/**
 * Evidence backfill.
 *
 * The funnel starts clean, but "clean" does not mean empty: detectors backfill
 * opportunities from stored evidence that is already usable. This module
 * projects existing first-party data (our crawler, Search Console) into the
 * typed EvidenceRecord envelope so the funnel has real inputs before the
 * DataForSEO adapters (DS-04/05/06) land.
 *
 * Reads only. No paid calls, no mutation of legacy tables.
 */

export type BackfillDb = EvidenceDb &
  Pick<PrismaClient, "site" | "crawl" | "crawlIssue" | "auditPage" | "keyword" | "page" | "evidenceRecord" | "$queryRaw">;

export type BackfillResult = {
  projectId: string | null;
  crawlEvidence: number;
  rankEvidence: number;
  /** Page-level Search Console observations (the honest page demand signal). */
  pageEvidence: number;
  /** The window every performance observation covers, when there was data. */
  window: { start: string; end: string; days: number } | null;
  skipped: string[];
};

/** Crawl issue types that describe a technical defect with user/crawl impact. */
const CRAWLABILITY_ISSUES = new Set([
  "MISSING_TITLE",
  "DUPLICATE_TITLE",
  "MISSING_DESCRIPTION",
  "DUPLICATE_DESCRIPTION",
  "MISSING_H1",
  "MULTIPLE_H1",
  "MISSING_CANONICAL",
  "MISSING_SITEMAP",
  "BROKEN_LINK",
  "SLOW_PAGE",
  "SERVER_ERROR",
  "REDIRECT_CHAIN",
]);

/** Issue types that describe missing/mismatched structured data. */
const SCHEMA_ISSUES = new Set(["MISSING_SCHEMA", "INVALID_SCHEMA"]);
// The reader recognizes legacy issue names, but Prisma filters may only use
// enum values declared by the generated client.
const STORED_SCHEMA_ISSUES = Object.values(IssueType).filter((type) => SCHEMA_ISSUES.has(type));
const CRAWL_ISSUE_PAGE_SIZE = 500;

/**
 * Whether a MISSING_SCHEMA issue is actually about missing markup.
 *
 * `MISSING_SCHEMA` is a catch-all in the crawler: business-consistency audits that
 * could not run, sitemap coverage gaps, AI-crawler blocks and the crawl summary are
 * all stored under it. Counting every one as "no structured data" inflated a board
 * from 127 pages without schema to 513 — 500 of them being "business knowledge
 * unavailable", which is a missing input, not a missing tag.
 */
export function isSchemaAbsence(issue: { type: string; details?: unknown }): boolean {
  if (!SCHEMA_ISSUES.has(issue.type)) return false;
  const kind = (issue.details as { kind?: unknown } | null)?.kind;
  if (typeof kind !== "string") return true; // legacy rows without details
  return kind === "identity_jsonld_absence" || kind === "schema_absence";
}

/**
 * Issues that describe an HTTP response rather than page content. They stay valid
 * even when the page itself could not be assessed.
 */
const RESPONSE_ISSUES = new Set(["BROKEN_LINK", "SERVER_ERROR", "REDIRECT_CHAIN", "SLOW_PAGE"]);

const CHALLENGE_TITLE = /checking your (request|browser)|just a moment|access denied|attention required|captcha/i;

/** Whether the crawler actually saw the page, rather than a challenge or an error. */
export function isAssessedPage(page: { statusCode: number; title?: string | null }): boolean {
  if (page.statusCode !== 200) return false;
  return !(page.title && CHALLENGE_TITLE.test(page.title));
}

/** The structured-data type the page was expected to carry, when the crawl said. */
function schemaTypeOf(issue: { details?: unknown }): string | null {
  const value = (issue.details as { schemaType?: unknown } | null)?.schemaType;
  return typeof value === "string" && value.length > 0 ? value : null;
}

type CrawlEvidenceIssue = {
  type: string;
  severity: string;
  schemaAbsence: boolean;
  schemaType: string | null;
};

async function readCrawlIssuesByUrl(db: BackfillDb, crawlId: string) {
  const issuesByUrl = new Map<string, CrawlEvidenceIssue[]>();
  // Duplicate issue details can make a single Prisma result too large to decode.
  // Read both disjoint partitions to exhaustion; only schema needs its JSON.
  for (const includeDetails of [false, true]) {
    let afterId: string | undefined;
    for (;;) {
      const page = await db.crawlIssue.findMany({
        where: {
          crawlId,
          type: includeDetails ? { in: STORED_SCHEMA_ISSUES } : { notIn: STORED_SCHEMA_ISSUES },
          ...(afterId === undefined ? {} : { id: { gt: afterId } }),
        },
        orderBy: { id: "asc" },
        take: CRAWL_ISSUE_PAGE_SIZE,
        select: { id: true, url: true, type: true, severity: true, ...(includeDetails ? { details: true } : {}) },
      });
      const nextId = page.at(-1)?.id;
      if (page.length >= CRAWL_ISSUE_PAGE_SIZE && (!nextId || nextId === afterId)) {
        throw new Error("Crawl issue pagination did not advance");
      }
      for (const issue of page) {
        const evidenceIssue = {
          type: issue.type,
          severity: issue.severity,
          schemaAbsence: includeDetails && isSchemaAbsence(issue),
          schemaType: includeDetails ? schemaTypeOf(issue) : null,
        };
        const urlIssues = issuesByUrl.get(issue.url);
        if (urlIssues) urlIssues.push(evidenceIssue);
        else issuesByUrl.set(issue.url, [evidenceIssue]);
      }
      if (page.length < CRAWL_ISSUE_PAGE_SIZE) break;
      afterId = nextId;
    }
  }
  return issuesByUrl;
}

export async function backfillSiteEvidence(
  db: BackfillDb,
  siteId: string,
  opts: { projectId: string; maxKeywords?: number } = { projectId: "" }
): Promise<BackfillResult> {
  const result: BackfillResult = { projectId: opts.projectId || null, crawlEvidence: 0, rankEvidence: 0, pageEvidence: 0, window: null, skipped: [] };

  const crawl = await db.crawl.findFirst({
    where: { siteId, status: "COMPLETED" },
    orderBy: { finishedAt: "desc" },
    select: { id: true, finishedAt: true },
  });
  if (!crawl || !crawl.finishedAt) {
    result.skipped.push("no completed crawl");
  } else {
    const issuesByUrl = await readCrawlIssuesByUrl(db, crawl.id);
    const pages = await db.auditPage.findMany({
      where: { crawlId: crawl.id },
      select: { url: true, title: true, hasSchema: true, statusCode: true, responseTimeMs: true, h1Count: true },
    });

    // One evidence record per (page, issue): an opportunity must be able to
    // cite the exact observation that produced it, so a title can never say
    // "structured data" while its reason cites a duplicate title.
    for (const page of pages) {
      // A blocked or failed fetch observed a response, not a page. Its missing H1,
      // missing schema or thin content are unknown, and asserting them turns an
      // anti-bot challenge into a list of website defects.
      const assessed = isAssessedPage(page);
      const pageIssues = issuesByUrl.get(page.url) ?? [];
      const reported = pageIssues.filter((issue) =>
        RESPONSE_ISSUES.has(issue.type) ||
        (assessed && (
          CRAWLABILITY_ISSUES.has(issue.type) ||
          issue.schemaAbsence
        ))
      );

      for (const issue of reported) {
        const isSchema = SCHEMA_ISSUES.has(issue.type);
        await storeEvidenceRecord(db, {
          projectId: opts.projectId,
          siteId,
          kind: "onpage_crawl",
          observedAt: crawl.finishedAt,
          producer: "crawler",
          dimensions: {
            url: page.url,
            crawlId: crawl.id,
            statusCode: page.statusCode,
            issueType: issue.type,
            severity: issue.severity,
            impact: isSchema ? "structured_data" : "crawlability",
            schemaMissing: isSchema ? "true" : null,
            // The page's own declared type, when the crawl recorded one. Assuming
            // LocalBusiness for every page turned a blog post into a business-schema
            // defect.
            schemaType: issue.schemaType,
          },
          metrics: {
            "first_party:issueCount": { value: 1, unit: "count", source: "first_party" },
            "first_party:responseTimeMs": { value: page.responseTimeMs, unit: "ms", source: "first_party" },
          },
        });
        result.crawlEvidence += 1;
      }

      // A page with no schema and no reported schema issue is still a gap the
      // funnel should see: record it explicitly rather than inferring later.
      if (assessed && !page.hasSchema && !reported.some((issue) => SCHEMA_ISSUES.has(issue.type))) {
        await storeEvidenceRecord(db, {
          projectId: opts.projectId,
          siteId,
          kind: "onpage_crawl",
          observedAt: crawl.finishedAt,
          producer: "crawler",
          dimensions: {
            url: page.url,
            crawlId: crawl.id,
            statusCode: page.statusCode,
            issueType: "MISSING_SCHEMA",
            impact: "structured_data",
            schemaMissing: "true",
            schemaType: null,
          },
          metrics: {
            "first_party:issueCount": { value: 1, unit: "count", source: "first_party" },
          },
        });
        result.crawlEvidence += 1;
      }
    }
  }

  // Search Console performance, aggregated over an explicit window.
  //
  // The previous projection read at most 400 raw rows and kept one per query/page.
  // Those rows are split by day, device and country, so a query with 269
  // impressions over 28 days was represented by a single one-impression row, and
  // a site with 986 observed queries reached the board with 238. The window is
  // anchored to the latest day that has data: a lagging export must not read as a
  // complete window of zeroes.
  const window = await currentPerformanceWindow(db, siteId);
  if (!window) {
    result.skipped.push("no search console rows");
    return result;
  }
  result.window = { start: window.start.toISOString(), end: window.end.toISOString(), days: window.days };

  const pagePerformance = await readPagePerformance(db, siteId, window);
  for (const page of pagePerformance) {
    await storeEvidenceRecord(db, {
      projectId: opts.projectId,
      siteId,
      kind: "gsc_page",
      observedAt: window.end,
      producer: "search_console",
      dimensions: { url: page.url, windowDays: window.days, windowEnd: window.end.toISOString(), scope: "all" },
      metrics: {
        "first_party:clicks": { value: page.clicks, unit: "count", source: "first_party" },
        "first_party:impressions": { value: page.impressions, unit: "count", source: "first_party" },
        "first_party:ctr": { value: page.ctr, unit: "ratio", source: "first_party" },
        "first_party:position": { value: page.position, unit: "rank", source: "first_party" },
      },
    });
    result.pageEvidence += 1;
  }

  // Query/page performance is a separate observation from the page total: Search
  // Console query rows are privacy-limited and do not sum to the page total.
  const queryPerformance = await readQueryPagePerformance(db, siteId, window);
  for (const row of queryPerformance) {
    if (row.impressions <= 0) continue;
    await storeEvidenceRecord(db, {
      projectId: opts.projectId,
      siteId,
      kind: "keyword_rank",
      observedAt: window.end,
      producer: "search_console",
      dimensions: {
        query: row.query,
        url: row.url,
        windowDays: window.days,
        windowEnd: window.end.toISOString(),
        windowRole: "current",
        scope: "all",
        observations: row.observations,
        segments: row.segments,
      },
      metrics: {
        "first_party:position": { value: row.position, unit: "rank", source: "first_party" },
        "first_party:clicks": { value: row.clicks, unit: "count", source: "first_party" },
        "first_party:impressions": { value: row.impressions, unit: "count", source: "first_party" },
        "first_party:ctr": { value: row.ctr, unit: "ratio", source: "first_party" },
      },
    });
    result.rankEvidence += 1;
  }
  if (queryPerformance.length === 0) result.skipped.push("no search console query rows in the window");

  // The comparison window: decline and recovery cannot be stated from one window,
  // and comparing daily rows treated a normal oscillation as a trend.
  const previous = previousWindow(window);
  const previousPerformance = await readQueryPagePerformance(db, siteId, previous);
  for (const row of previousPerformance) {
    if (row.impressions <= 0) continue;
    await storeEvidenceRecord(db, {
      projectId: opts.projectId,
      siteId,
      kind: "keyword_rank",
      observedAt: previous.end,
      producer: "search_console",
      dimensions: {
        query: row.query,
        url: row.url,
        windowDays: previous.days,
        windowEnd: previous.end.toISOString(),
        windowRole: "previous",
        scope: "all",
        observations: row.observations,
        segments: row.segments,
      },
      metrics: {
        "first_party:position": { value: row.position, unit: "rank", source: "first_party" },
        "first_party:clicks": { value: row.clicks, unit: "count", source: "first_party" },
        "first_party:impressions": { value: row.impressions, unit: "count", source: "first_party" },
        "first_party:ctr": { value: row.ctr, unit: "ratio", source: "first_party" },
      },
    });
  }
  if (previousPerformance.length === 0) result.skipped.push("no comparison window: decline cannot be measured yet");

  return result;
}

export type RefreshDb = BackfillDb & OpportunityDb & Pick<PrismaClient, "demandMapCluster" | "keyword" | "businessKnowledgeDocument" | "siteProfile">;

/**
 * Refresh the funnel for one site: backfill evidence from first-party stores,
 * then run every detector. Idempotent (evidence upserts by observation hash,
 * opportunities dedupe by key). Reads only; makes no paid calls.
 */
/**
 * The demand map has one owner. When the model has already stored topics for
 * this project, lexical discovery would retire them and invent a second map
 * from the same evidence; the job map owns the topics, so discovery does not
 * run and its untracked legacy rows are retired. A project with no model topics
 * still bootstraps through discovery. Returns `modelled: 0` when the caller
 * should run discovery, and `retired: -1` when it did not touch the table.
 */
export async function retireLegacyClustersForTopicMap(
  db: Pick<PrismaClient, "demandMapCluster">,
  projectId: string
): Promise<{ modelled: number; retired: number }> {
  const modelled = await db.demandMapCluster.count({
    where: { projectId, supersededAt: null, proposedBy: "topic-map-v1" },
  });
  if (modelled === 0) return { modelled, retired: -1 };
  const retired = await db.demandMapCluster.updateMany({
    where: { projectId, supersededAt: null, tracked: false, proposedBy: { not: "topic-map-v1" } },
    data: { supersededAt: new Date() },
  });
  return { modelled, retired: retired.count };
}

/**
 * The topic map owns the opportunities too. When the project has model topics,
 * the legacy detectors must not add a parallel board beside the one the job map
 * produced; their detected rows are parked with a stated reason, and a human
 * decision (accepted, in progress, rejected) is never touched.
 */
/**
 * The opportunity types the topic map's producer can emit.
 *
 * Read from `CAPABILITY_PRODUCER`, the single declared ownership table, rather than listed here.
 * It was a hand-maintained list beside the producer's own `TYPE_FOR_PROPOSAL` map, and the two
 * agreeing was a coincidence rather than a check.
 *
 * Retirement below parks a legacy row only when the replacement can express the same kind of
 * finding; a type the producer never emits is a capability, and parking it deletes the
 * capability while reporting a successful migration. Measured 2026-11-25: 109 rows.
 */
export const TYPES_THE_TOPIC_MAP_PRODUCES: readonly OpportunityType[] = capabilitiesOwnedBy("topic-map");

const TOPIC_MAP_TYPES: readonly OpportunityType[] = TYPES_THE_TOPIC_MAP_PRODUCES;

/**
 * The topic map owns the opportunities it can express.
 *
 * When the project has model topics, the legacy detectors must not add a parallel board
 * beside the one the job map produced; their rows are parked with a stated reason, and a
 * human decision (accepted, in progress, rejected) is never touched.
 *
 * ## Retirement is per capability, not per producer
 *
 * This used to park every legacy row regardless of type, on the assumption that the topic map
 * replaced the detectors wholesale. It did not: the map's producer emits five of the fourteen
 * declared types. Measured 2026-11-25, that swept 352 rows away and **109 of them were types
 * the map cannot emit at all** — striking distance (31), user pain point (30), winnable rank
 * (28), structured data (15), cannibalisation (4), backlink gap (1). Cannibalisation is why
 * this was noticed: the detector runs, writes its rows, and the retirement immediately parks
 * them, so the functionality appears not to exist.
 *
 * A row of a type the map cannot express parks for a different reason, and says which: it is
 * *unreplaced*, not superseded. That keeps it visible in the census and in the board's own
 * reporting instead of being filed as a successful migration.
 */
export async function retireLegacyOpportunitiesForTopicMap(
  db: Pick<PrismaClient, "demandMapCluster" | "opportunity">,
  projectId: string
): Promise<{ modelled: number; parked: number; unreplaced: number }> {
  const modelled = await db.demandMapCluster.count({
    where: { projectId, supersededAt: null, proposedBy: "topic-map-v1" },
  });
  if (modelled === 0) return { modelled, parked: 0, unreplaced: 0 };

  const candidate = {
    projectId,
    status: "detected" as const,
    detectedBy: { notIn: ["phase3:topic-map", "phase5:weekly"] },
  };

  // Only the types the replacement can actually produce.
  const parked = await db.opportunity.updateMany({
    where: { ...candidate, type: { in: [...TOPIC_MAP_TYPES] } },
    data: {
      status: "parked",
      parkReason: "superseded by the topic-map pipeline",
      decidedBy: "topic-map-v1",
      decidedAt: new Date(),
    },
  });

  /**
   * The rest are left alone and counted.
   *
   * Deliberately not parked. They are the detectors' remaining output, and a board that shows
   * them beside the map's rows is telling the truth: two producers, one of which has no
   * replacement for this kind of finding yet. Silently dropping them is what made the board
   * look complete while missing whole classes of work.
   */
  const unreplaced = await db.opportunity.count({
    where: { ...candidate, type: { notIn: [...TOPIC_MAP_TYPES] } },
  });

  return { modelled, parked: parked.count, unreplaced };
}

/**
 * Evidence only: backfill, business knowledge, question coverage, clusters.
 *
 * Split out so a shadow run can rebuild the inputs without running the detectors
 * that write opportunities. Evidence writes are additive and idempotent.
 */
export async function refreshEvidenceForSite(
  db: RefreshDb,
  siteId: string,
  opts: { projectId?: string } = {}
): Promise<{ backfill: BackfillResult; knowledgeFacts: number; questionCoverage: number }> {
  const site = await db.site.findUnique({ where: { id: siteId }, select: { projectId: true } });
  const projectId = opts.projectId ?? site?.projectId;
  if (!projectId) {
    return {
      backfill: { projectId: null, crawlEvidence: 0, rankEvidence: 0, pageEvidence: 0, window: null, skipped: ["site is not attached to a project"] },
      knowledgeFacts: 0,
      questionCoverage: 0,
    };
  }
  const backfill = await backfillSiteEvidence(db, siteId, { projectId });
  const knowledge = await bridgeBusinessKnowledgeToEvidence(db as never, { projectId, siteId });
  const coverage = await bridgeQuestionCoverageToEvidence(db as never, { projectId, siteId });
  // Findings stored before the claim contract carry no verification. Re-check them
  // before detection so a contradicted premise cannot sit on the board for a month.
  try {
    await reassessLegacyFindings(db as never, { projectId, siteId });
  } catch (error) {
    console.error("[funnel] legacy finding reassessment failed", error);
  }
  // The demand map is owned by the topic map. `cluster-discovery` used to run
  // here whenever a project had no modelled map yet, proposing clusters from
  // lexical overlap and from business-knowledge *field names* — which is how
  // clusters called `voice`, `services` and `location` reached customers. Measured
  // 2026-11-25: every cluster it ever wrote is superseded, and all 103 live
  // clusters come from `topic-map-v1`. It is retired rather than fixed, because
  // proposing a taxonomy is the model's decision, not code's (AGENTS.md).
  const modelled = await retireLegacyClustersForTopicMap(db, projectId);
  backfill.skipped.push(
    modelled.modelled > 0
      ? `demand map is owned by the topic map${modelled.retired > 0 ? `, ${modelled.retired} legacy clusters retired` : ""}`
      : "demand map is owned by the topic map; no map stored yet, so nothing is proposed until the pipeline runs"
  );
  return { backfill, knowledgeFacts: knowledge.stored, questionCoverage: coverage.stored };
}

export async function refreshFunnelForSite(
  db: RefreshDb,
  siteId: string,
  opts: { detectedBy?: string } = {}
): Promise<
  BackfillResult & {
    created: number;
    updated: number;
    parked: number;
    /** Technical defects kept off the board: no demand on the pages they affect. */
    hygieneOnly: number;
    knowledgeFacts: number;
    questionCoverage: number;
    /**
     * Capabilities that could not be produced, with the input that is missing.
     *
     * Carried out rather than dropped, because this is the only place a missing capability can
     * become a number. `runDetectors` computed it and the caller discarded it, so a tenant with
     * no backlink profile reported an empty backlink board instead of "O9 needs
     * `backlink_profile`, which was never collected". Silence and absence are indistinguishable
     * without it.
     */
    disabled: DisabledDetector[];
  }
> {
  const site = await db.site.findUnique({ where: { id: siteId }, select: { projectId: true, domain: true } });
  if (!site?.projectId) {
    return {
      projectId: null,
      crawlEvidence: 0,
      rankEvidence: 0,
      pageEvidence: 0,
      window: null,
      skipped: ["site is not attached to a project"],
      created: 0,
      updated: 0,
      parked: 0,
      hygieneOnly: 0,
      knowledgeFacts: 0,
      questionCoverage: 0,
      disabled: [],
    };
  }
  // The why leg, question coverage and clusters all have to exist before
  // detection; refreshEvidenceForSite owns that order.
  const evidence = await refreshEvidenceForSite(db, siteId, { projectId: site.projectId });
  /**
   * One board per project — but one board is *both* producers, not whichever ran last.
   *
   * This used to return early whenever the project had modelled clusters, on the reading that a
   * modelled project's board is the topic map's. The map emits 5 of the 14 declared capabilities,
   * so the early return deleted the other 9 instead of dividing the work: cannibalisation,
   * striking distance, winnable rank, AEO presence, structured data, backlink gap, page
   * experience, user pain point and business fact mismatch had no producer at all. Measured
   * 2026-11-25, all 8 tenants had modelled clusters, so no detector had run in production for any
   * of them — and the run reported success, because the missing work was missing rather than
   * failed.
   *
   * The detectors now always run, for the capabilities they own. The map keeps its own, so the
   * "no second, differently-reasoned list of the same finding" rule still holds; it is
   * `CAPABILITY_PRODUCER` that decides which is which, in one place.
   */
  const owned = await retireLegacyOpportunitiesForTopicMap(db, site.projectId);
  const topicMapOwnsBoard = owned.modelled > 0;
  if (topicMapOwnsBoard) {
    evidence.backfill.skipped.push(
      `the topic map owns ${TYPES_THE_TOPIC_MAP_PRODUCES.length} capabilities; detectors ran for the other ${ALL_CAPABILITIES.length - TYPES_THE_TOPIC_MAP_PRODUCES.length}${owned.parked > 0 ? `, ${owned.parked} superseded legacy opportunities parked` : ""}`
    );
  }
  // Grouping is share-based as well as count-based: the denominator is the
  // pages the latest completed crawl actually assessed, not the pages that
  // happened to have an issue.
  const latestCompletedCrawl = await db.crawl.findFirst({
    where: { siteId, status: "COMPLETED" },
    orderBy: { finishedAt: "desc" },
    select: { pagesFound: true },
  });
  const detection = await runDetectors(db, site.projectId, {
    detectedBy: opts.detectedBy ?? "funnel-refresh",
    // The site's own name is not an opportunity: a brand query already ranks.
    brandTerms: brandTermsFromDomain(site.domain),
    topicMapOwnsBoard,
    ...(latestCompletedCrawl?.pagesFound ? { crawledPages: latestCompletedCrawl.pagesFound } : {}),
  });
  return {
    ...evidence.backfill,
    knowledgeFacts: evidence.knowledgeFacts,
    questionCoverage: evidence.questionCoverage,
    created: detection.created,
    updated: detection.updated,
    parked: detection.parked.length,
    // Technical defects kept off the board because the pages they affect carry no
    // demand. They are not lost — the crawl page lists them with severity and page
    // count — but their absence from the board has to be countable, not silent.
    hygieneOnly: detection.hygieneOnly ?? 0,
    disabled: detection.disabled,
  };
}
