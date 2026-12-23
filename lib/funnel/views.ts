import type { PrismaClient } from "@prisma/client";
import { rankOf } from "@/lib/funnel/evidence";

import type {
  EvidenceRecordKind,
  OpportunityDimension,
  OpportunityStatus,
  OpportunityType,
  TaskStatus,
} from "@prisma/client";

import { fallbackLane, parseOpportunityProposal, type OpportunityLane, type OpportunityProposal } from "@/lib/funnel/proposal";
import { OUTCOME_MIN_DAYS } from "@/lib/funnel/outcome-measurement";
import { opportunityOrder } from "@/lib/funnel/opportunity-order";
import { sortCardsInReviewOrder, type ReviewCardOrder } from "@/lib/opportunities/card-order";
import { decisionView } from "@/lib/opportunities/decision-view";
import { readReviewCardOrder } from "@/lib/opportunities/monthly-initiative-platform";
import {
  decisionReady,
  readReviewDecisionContext,
  selectReviewCard,
  type ReviewDecisionContext,
} from "@/lib/platform/decision-ready";
import { parsePersistedDecision, type RecommendationDecision } from "@/lib/recommendation/contracts";
import {
  loadStoryContext,
  matchCardStory,
  readStoryQueriesByPage,
  type StoryLabel,
} from "@/lib/brandscript/story";
import { readPendingWorkAdvice, type WorkAdviceView } from "@/lib/reports/monthly-work-advice";

/**
 * Funnel read models (docs/seo-funnel-spine-plan.md §5).
 *
 * Every surface reads from here, so the UI is a projection of the schema rather
 * than a second interpretation of it. Read-only by contract: no paid calls, no
 * mutation, no synthesised numbers. A value the store does not have is `null`
 * and the UI must render it as "unknown", never as zero.
 */

export type FunnelDb = Pick<
  PrismaClient,
  | "opportunity"
  | "evidenceRecord"
  | "evidenceEdge"
  | "task"
  | "baseline"
  | "outcomeObservation"
  | "demandMapCluster"
  | "site"
  | "project"
  | "researchAction"
  // Cluster rollups project two jsonb keys out of a tall table; reading them in
  // Postgres is the difference between 1.4 s of JSON parsing and 50 ms.
  | "$queryRaw"
> &
  Partial<Pick<PrismaClient, "businessKnowledgeDocument" | "siteProfile" | "keyword" | "monthlyWorkAdvice">>;

export type EvidenceLeg = "why" | "how";

export type EvidenceLine = {
  id: string;
  kind: EvidenceRecordKind;
  producer: string;
  observedAt: Date;
  leg: EvidenceLeg;
  /** Human-readable decisive line, built from dimensions + metrics. */
  headline: string;
  /** Metric chips with declared unit and source, for the provenance badge. */
  metrics: Array<{ label: string; value: number | null; unit: string; source: string }>;
  /** Where the evidence came from, when the producer recorded it (a research source). */
  sourceUrl: string | null;
};

/**
 * How a row's demand was resolved, read from its stored inputs.
 *
 * A missing marker reads as `unrecorded`, never as `observed`: rows written before D3
 * existed have no marker, and assuming they were measured would present a legacy
 * projection as a measurement.
 */
function demandResolutionOf(scoreInputs: unknown): "observed" | "candidate" | "unrecorded" {
  const worth = (scoreInputs as { worth?: { demandResolution?: unknown } } | null)?.worth;
  const value = worth?.demandResolution;
  return value === "observed" || value === "candidate" ? value : "unrecorded";
}

export type OpportunityRow = {
  id: string;
  type: OpportunityType;
  status: OpportunityStatus;
  dimension: OpportunityDimension;
  title: string;
  summary: string;
  score: number | null;
  /**
   * D1: which kind of evidence the score rests on. The board is ordered by this before
   * the score, so the row has to carry it — an order the reader cannot see the reason
   * for is worse than the order it replaced.
   */
  evidenceClass: string;
  /**
   * D3: `candidate` when this row's demand is market size rather than measured reach —
   * a discovered topic with no present page and no bought SERP. Its expected clicks are
   * null, and the board must say so rather than show a number.
   */
  demandResolution: "observed" | "candidate" | "unrecorded";
  completeness: string;
  detectedBy: string;
  firstDetectedAt: Date;
  clusterSlug: string | null;
  /** One line of decisive evidence: the reason this row exists. */
  reason: string | null;
  evidenceCount: number;
  /** Readiness from the decision contract, so the board can separate work from questions. */
  readiness: string | null;
  measurement: string | null;
  /**
   * CMP-012: how many of the four measurable winnability inputs were measured, and how
   * many exist at all. A board row that says `0/4` is not a fair fight — it is a row whose
   * difficulty, authority, page strength and SERP competition were never looked at.
   */
  winnability: { measured: number; measurable: number; lowConfidence: boolean };
  /** The Phase 3 lane, explicit when the row carries the proposal contract. */
  lane: OpportunityLane;
  /** The minimal Phase 3 proposal, when this row has one. */
  proposal: OpportunityProposal | null;
  /** Whether the stored decision and latest review authorise executable work. */
  decisionReady: boolean;
  /** True when this is the current review's attached materialised implement card. */
  groupedAction: boolean;
  /**
   * The monthly initiative this card is attached to, when the review placed it
   * there. Null is every standalone card, including one the owner keeps on
   * maintenance.
   */
  initiativeId: string | null;
  /**
   * Deterministic brandscript segment and story stage label, when the card's
   * queries/page match one. Information only, never a gate; null is valid.
   */
  story?: StoryLabel | null;
  /**
   * Pending monthly-analyst proposals about owner-accepted / in-progress work.
   * Shown for the owner to accept or dismiss; never applied automatically.
   */
  advice?: WorkAdviceView[];
};

export type OpportunityDetail = OpportunityRow & {
  scoreInputs: unknown;
  /** The complete canonical decision, when this row has one. */
  recommendation: RecommendationDecision | null;
  /** True when the accepted task predates the current decision. */
  decisionChanged: boolean;
  /** The decision the board and the detail page both render. */
  decision: {
    readiness: string | null;
    measurement: string | null;
    track: string | null;
    intervention: string | null;
    benefit: string | null;
    /** The assessed change and its target, not a reconstructed generic sentence. */
    change: string | null;
    targetPages: string[];
    successMeasure: string | null;
    uncertainty: string[];
    coverage: string | null;
    coverageDetail: Array<{ pageId: string; url: string | null; state: string; rationale: string; excerpts: string[] }>;
    premise: { state: string; rationale: string } | null;
    investigation: { kind?: string; question: string; inspect: string[]; decisionCriteria: string[]; deliverable: string } | null;
    benefits: Array<{ track: string; mechanism: string; measurement: string; uncertainty: string[] }>;
    risks: string[];
    contradictions: string[];
    references: Array<{ ref: string; label: string; url: string | null }>;
    needRationale: string | null;
    needEvidenceUrls: string[];
    offerFitRationale: string | null;
    offerFitEvidenceUrls: string[];
    assessmentModel: string | null;
    reviews: string[];
  };
  decidedBy: string | null;
  decidedAt: Date | null;
  parkReason: string | null;
  whyEvidence: EvidenceLine[];
  howEvidence: EvidenceLine[];
  task: {
    id: string;
    title: string;
    status: TaskStatus;
    assignedTo: string;
    agentPreparedById: string | null;
    humanConfirmedBy: string | null;
    humanConfirmedAt: Date | null;
    plan: unknown;
    baselines: Array<{ id: string; metrics: unknown; observedAt: Date }>;
    outcomes: Array<{
      id: string;
      verdict: string;
      baselineMetrics: unknown;
      baselineObservedAt: Date;
      afterMetrics: unknown;
      afterObservedAt: Date;
      measuredBy: string;
    }>;
  } | null;
  /** The agent delivery task connected to this opportunity, when one exists. */
  agentTask: {
    id: string;
    kind: string;
    status: string;
    route: string | null;
    publishedUrl: string | null;
  } | null;
};

const LEG_WHY: ReadonlySet<EvidenceRecordKind> = new Set([
  "knowledge_fact",
  "research_finding",
  "question_coverage",
]);

export function legForKind(kind: EvidenceRecordKind): EvidenceLeg {
  return LEG_WHY.has(kind) ? "why" : "how";
}

type RawEvidence = {
  id: string;
  kind: EvidenceRecordKind;
  producer: string;
  observedAt: Date;
  dimensions: unknown;
  metrics: unknown;
};

function dims(record: RawEvidence): Record<string, unknown> {
  return (record.dimensions ?? {}) as Record<string, unknown>;
}

function metricsOf(record: RawEvidence): Record<string, { value: number | null; unit: string; source: string }> {
  return (record.metrics ?? {}) as Record<string, { value: number | null; unit: string; source: string }>;
}

function str(record: RawEvidence, key: string): string | null {
  const value = dims(record)[key];
  return typeof value === "string" ? value : null;
}

/** A single decisive sentence for an evidence record, per kind. */
export function headlineFor(record: RawEvidence): string {
  const m = metricsOf(record);
  const num = (key: string) => m[key]?.value ?? null;
  switch (record.kind) {
    case "keyword_rank": {
      const query = str(record, "query") ?? "query";
      const position = rankOf(m);
      const impressions = num("first_party:impressions") ?? num("provider:impressions");
      const parts = [position == null ? null : `position ${Math.round(position)}`, impressions == null ? null : `${impressions} impressions`].filter(Boolean);
      return parts.length ? `"${query}" — ${parts.join(", ")}` : `"${query}"`;
    }
    case "onpage_crawl": {
      const url = str(record, "url") ?? "page";
      const issue = str(record, "issueType");
      const count = num("first_party:issueCount");
      return issue ? `${issue.replaceAll("_", " ").toLowerCase()} on ${url}` : `${count ?? 0} issue(s) on ${url}`;
    }
    case "serp_snapshot":
      return `SERP analysed for "${str(record, "query") ?? "query"}"`;
    case "competitor_rank": {
      // A competitor row is a domain *and* a position. Showing only the query, as the
      // fallback did, made the row indistinguishable from our own rank and hid the one
      // fact it exists to state.
      const domain = str(record, "domain") ?? "a competitor";
      const raw = dims(record).rankAbsolute;
      const position = num("provider:position") ?? (typeof raw === "number" ? raw : null);
      const query = str(record, "query") ?? "this query";
      return position == null
        ? `${domain} ranks for "${query}"`
        : `${domain} at position ${Math.round(position)} for "${query}"`;
    }
    case "ai_visibility_observation":
      return `AI answer observed for "${str(record, "question") ?? "question"}"`;
    case "knowledge_fact": {
      const field = (str(record, "field") ?? str(record, "question") ?? "fact").replaceAll("_", " ");
      const value = str(record, "value");
      const short = value && value.length > 90 ? `${value.slice(0, 87)}…` : value;
      return short ? `Business knowledge — ${field}: ${short}` : `Business knowledge — ${field}`;
    }
    case "research_finding":
      return str(record, "painPointSummary") ?? str(record, "gapSummary") ?? "Research finding recorded";
    case "question_coverage":
      return `Question coverage: ${str(record, "question") ?? "question"}`;
    case "vitals":
      return `Vitals measured for ${str(record, "url") ?? "page"}`;
    default:
      return record.kind.replaceAll("_", " ");
  }
}

function evidenceLine(record: RawEvidence, leg: EvidenceLeg): EvidenceLine {
  const m = metricsOf(record);
  const dimensions = (record.dimensions ?? {}) as { sourceUrl?: unknown };
  return {
    id: record.id,
    kind: record.kind,
    producer: record.producer,
    observedAt: record.observedAt,
    leg,
    headline: headlineFor(record),
    sourceUrl: typeof dimensions.sourceUrl === "string" ? dimensions.sourceUrl : null,
    metrics: Object.entries(m).map(([label, value]) => ({
      label: label.split(":").slice(1).join(":"),
      value: value.value,
      unit: value.unit,
      source: value.source,
    })),
  };
}

export type OpportunityFilter = {
  projectId: string;
  statuses?: OpportunityStatus[];
  types?: OpportunityType[];
  dimensions?: OpportunityDimension[];
  /** "why" | "how" | "both" | "none" */
  completeness?: string[];
  search?: string;
  lane?: OpportunityLane;
  detectedBy?: string | string[];
  /** Restrict to one initiative, or to standalone cards with `null`. */
  initiativeId?: string | null;
  /** Restrict to a set of initiative ids (the board's attachments). */
  initiativeIds?: string[];
  /** Restrict to exactly these rows. */
  ids?: string[];
  /** Monthly-review card order; attached cards first in review order. */
  cardOrder?: ReviewCardOrder;
  /** Site whose review blocks govern execution; resolved from the project when absent. */
  siteId?: string;
  /** Pre-read review context; avoids a second review read on aggregated surfaces. */
  reviewContext?: ReviewDecisionContext;
};

/**
 * The board. Sorted by score desc, unknown scores last — the intersection
 * "worth doing and winnable" floats up, leaks stay visible.
 */
/**
 * Read the decision the opportunity was scored with.
 *
 * The board and the detail page must not each infer readiness from a different
 * field: a hypothesis read as a recommendation is exactly the failure the contract
 * exists to prevent.
 */
/**
 * CMP-012: how much of this row's winnability is actually measured.
 *
 * Read from the declared source, never from "the value is not null": a legacy row holds the
 * literal 0.5, and treating that as measured is precisely how the board came to present a
 * typed-in fair fight as a measurement.
 */
export function winnabilityOf(inputs: unknown): { measured: number; measurable: number; lowConfidence: boolean } {
  const measurable = ["rankDistance", "authorityGap", "pageStrength", "serpCompetition"] as const;
  const source = (inputs as { winProbabilitySource?: Record<string, string> } | null)?.winProbabilitySource ?? {};
  const measured = measurable.filter((key) => source[key] === "measured").length;
  return { measured, measurable: measurable.length, lowConfidence: measured === 0 };
}

function decisionFromScoreInputs(inputs: unknown): OpportunityDetail["decision"] {
  const worth = (inputs as { worth?: Record<string, unknown> } | null)?.worth ?? {};
  const assessment = (inputs as { assessment?: { kind?: string; incrementalClicksPerMonth?: number | null } } | null)?.assessment;
  const read = (key: string) => (typeof worth[key] === "string" ? (worth[key] as string) : null);
  const list = (key: string) =>
    Array.isArray(worth[key]) ? (worth[key] as unknown[]).filter((value): value is string => typeof value === "string") : [];
  return {
    readiness: read("readiness"),
    measurement: read("measurement") ?? (assessment?.kind === "hypothesis" ? "unquantified" : null),
    track: read("benefitTrack"),
    intervention: read("intervention"),
    benefit:
      assessment?.incrementalClicksPerMonth != null
        ? `about ${Math.round(assessment.incrementalClicksPerMonth)} additional clicks/month in the stated scenario`
        : null,
    change: read("change"),
    targetPages: list("targetPages"),
    successMeasure: read("successMeasure"),
    uncertainty: list("uncertainty"),
    coverage: read("coverageSummary"),
    coverageDetail: [],
    premise: null,
    investigation: null,
    benefits: [],
    risks: [],
    contradictions: [],
    references: [],
    needRationale: read("needRationale"),
    needEvidenceUrls: list("needEvidenceUrls"),
    offerFitRationale: read("offerFitRationale"),
    offerFitEvidenceUrls: list("offerFitEvidenceUrls"),
    assessmentModel: read("assessmentModel"),
    reviews: [],
  };
}

type ResolvedReference = { label: string; url: string | null };

/** Resolve packet refs to readable labels and URLs for the detail page. */
function resolvePacketReferences(packetJson: unknown): Map<string, ResolvedReference> {
  const refs = new Map<string, ResolvedReference>();
  const packet = (() => {
    if (typeof packetJson === "string") {
      try {
        return JSON.parse(packetJson) as Record<string, unknown>;
      } catch {
        return null;
      }
    }
    return (packetJson ?? null) as Record<string, unknown> | null;
  })();
  if (!packet) return refs;
  const facts = Array.isArray(packet.businessFacts) ? (packet.businessFacts as Array<Record<string, unknown>>) : [];
  for (const fact of facts) {
    if (typeof fact.id !== "string") continue;
    refs.set(fact.id, {
      label: `Business fact: ${String(fact.field ?? fact.id)}`,
      url: typeof fact.sourceUrl === "string" ? fact.sourceUrl : null,
    });
  }
  const sources = Array.isArray(packet.sources) ? (packet.sources as Array<Record<string, unknown>>) : [];
  for (const source of sources) {
    if (typeof source.id !== "string") continue;
    refs.set(source.id, {
      label: typeof source.title === "string" && source.title ? source.title : String(source.url ?? source.id),
      url: typeof source.url === "string" ? source.url : null,
    });
  }
  const pages = Array.isArray(packet.pages) ? (packet.pages as Array<Record<string, unknown>>) : [];
  for (const page of pages) {
    if (typeof page.id !== "string") continue;
    const url = typeof page.url === "string" ? page.url : null;
    refs.set(page.id, { label: url ?? page.id, url });
    const sections = Array.isArray(page.sections) ? (page.sections as Array<Record<string, unknown>>) : [];
    for (const section of sections) {
      if (typeof section.id !== "string") continue;
      refs.set(section.id, { label: `${url ?? page.id} (${String(section.locator ?? "section")})`, url });
    }
  }
  const search = Array.isArray(packet.search) ? (packet.search as Array<Record<string, unknown>>) : [];
  for (const row of search) {
    if (typeof row.id !== "string") continue;
    refs.set(row.id, {
      label: `Search: ${String(row.query ?? row.id)}`,
      url: typeof row.pageUrl === "string" ? row.pageUrl : null,
    });
  }
  return refs;
}

/** Project the canonical decision into the shared presentation shape. */
function decisionFromCanonical(
  decision: RecommendationDecision,
  references: Map<string, ResolvedReference> = new Map()
): OpportunityDetail["decision"] {
  const firstBenefit = decision.benefits[0];
  const resolve = (ref: string) => references.get(ref) ?? { label: ref, url: null };
  const usedRefs = new Set<string>();
  const collect = (refs: string[]) => refs.forEach((ref) => usedRefs.add(ref));
  decision.question.bases.forEach((basis) => collect(basis.references));
  collect(decision.premise.references);
  collect(decision.offerFit.references);
  return {
    readiness: decision.readiness,
    measurement: firstBenefit?.measurement ?? "unquantified",
    track: firstBenefit?.track ?? null,
    intervention: decision.intervention,
    benefit: firstBenefit?.mechanism ?? null,
    change: decision.change,
    targetPages: decision.targets.map((target) => target.pageUrl).filter((url): url is string => Boolean(url)),
    successMeasure: decision.success.measure,
    uncertainty: decision.uncertainty,
    coverage: decision.coverage[0]
      ? `${decision.coverage[0].state.replaceAll("_", " ")} at ${resolve(decision.coverage[0].pageId).label}`
      : null,
    coverageDetail: decision.coverage.map((entry) => ({
      pageId: entry.pageId,
      url: resolve(entry.pageId).url,
      state: entry.state,
      rationale: entry.rationale,
      excerpts: entry.excerpts,
    })),
    premise: { state: decision.premise.state, rationale: decision.premise.rationale },
    investigation: decision.investigation,
    benefits: decision.benefits.map((benefit) => ({
      track: benefit.track,
      mechanism: benefit.mechanism,
      measurement: benefit.measurement,
      uncertainty: benefit.uncertainty,
    })),
    risks: decision.risks,
    contradictions: decision.contradictions,
    references: [...usedRefs].map((ref) => ({ ref, ...resolve(ref) })),
    needRationale: decision.question.rationale,
    needEvidenceUrls: decision.question.bases.flatMap((basis) => basis.references),
    offerFitRationale: decision.offerFit.rationale,
    offerFitEvidenceUrls: decision.offerFit.references,
    assessmentModel: decision.model,
    reviews: decision.reviews.map((review) => `${review.requirement.replaceAll("_", " ")}: ${review.reason}`),
  };
}

function viewText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** A missing review relation reads as no review, never as "reviewed clean". */
function emptyReviewContext(): ReviewDecisionContext {
  return {
    hasReview: false,
    reviewId: null,
    hasInterventions: false,
    interventions: [],
    blocks: new Map(),
    supportingCardIds: new Set(),
  };
}

async function reviewContextForProject(
  db: FunnelDb,
  projectId: string | null | undefined,
  siteId?: string,
): Promise<ReviewDecisionContext> {
  if (!projectId) return emptyReviewContext();
  let resolvedSiteId = siteId;
  let siteDomain: string | null = null;
  if (!resolvedSiteId) {
    const siteReader = (db as unknown as {
      site?: { findFirst?: (args: unknown) => Promise<{ id?: unknown; domain?: unknown } | null> };
    }).site;
    if (typeof siteReader?.findFirst === "function") {
      const site = await siteReader.findFirst({
        where: { projectId },
        select: { id: true, domain: true },
        orderBy: { createdAt: "asc" },
      });
      if (typeof site?.id === "string") resolvedSiteId = site.id;
      if (typeof site?.domain === "string") siteDomain = site.domain;
    }
  }
  return readReviewDecisionContext(db, {
    projectId,
    siteId: resolvedSiteId,
    siteDomain,
  });
}

/** Withhold the executable instruction from a proposal without losing its target/context. */
function redactProposalForView(
  proposal: OpportunityProposal | null,
  executable: boolean,
): OpportunityProposal | null {
  if (!proposal || executable) return proposal;
  return {
    ...proposal,
    action: null as unknown as string,
    expectedOutcome: null as unknown as string,
  };
}

function redactDecisionForView(
  decision: OpportunityDetail["decision"],
  executable: boolean,
): OpportunityDetail["decision"] {
  if (executable) return decision;
  return { ...decision, change: null, successMeasure: null };
}

function decisionStateForView(
  row: {
    id: string;
    status: OpportunityStatus;
    initiativeId?: string | null;
    detectedBy?: string | null;
    recommendationDecision: unknown;
    scoreInputs: unknown;
  },
  reviewContext: ReviewDecisionContext,
): {
  view: ReturnType<typeof decisionView>;
  proposal: OpportunityProposal | null;
  worth: Record<string, unknown>;
  executable: boolean;
  groupedAction: boolean;
  action: string | null;
  successMeasure: string | null;
  decisionReady: boolean;
} {
  const view = decisionView(row.recommendationDecision);
  const proposal = parseOpportunityProposal(row.recommendationDecision);
  const worth = ((row.scoreInputs ?? {}) as { worth?: Record<string, unknown> }).worth ?? {};
  const selection = selectReviewCard(reviewContext, row);
  const executable = selection.executable;
  const action = executable ? view.action ?? viewText(worth.change) : null;
  const successMeasure = executable ? view.successMeasure ?? viewText(worth.successMeasure) : null;
  const worthTargets = Array.isArray(worth.targetPages) ? worth.targetPages : [];
  const pageUrl =
    view.pageUrl ??
    proposal?.target.url ??
    (typeof worthTargets[0] === "string" ? worthTargets[0] : null);
  const newPage = view.newPage ?? proposal?.target.newAsset ?? null;
  return {
    view,
    proposal,
    worth,
    executable,
    groupedAction: selection.groupedAction,
    action,
    successMeasure,
    decisionReady: decisionReady(
      {
        status: row.status,
        pageUrl,
        newPage,
        action,
        successMeasure,
        scoreInputs: row.scoreInputs,
        reviewBlocked: selection.reviewBlocked,
      },
      row.recommendationDecision,
      reviewContext.targetExistence,
    ),
  };
}

export async function listOpportunities(db: FunnelDb, filter: OpportunityFilter): Promise<OpportunityRow[]> {
  const opportunities = await db.opportunity.findMany({
    where: {
      projectId: filter.projectId,
      status: filter.statuses?.length ? { in: filter.statuses } : undefined,
      type: filter.types?.length ? { in: filter.types } : undefined,
      dimension: filter.dimensions?.length ? { in: filter.dimensions } : undefined,
      detectedBy: Array.isArray(filter.detectedBy) ? { in: filter.detectedBy } : filter.detectedBy,
      initiativeId: filter.initiativeIds?.length
        ? { in: filter.initiativeIds }
        : filter.initiativeId === null
          ? null
          : filter.initiativeId,
      id: filter.ids?.length ? { in: filter.ids } : undefined,
      evidenceCompleteness: filter.completeness?.length ? { in: filter.completeness as never } : undefined,
      OR: filter.search
        ? [{ title: { contains: filter.search, mode: "insensitive" } }, { summary: { contains: filter.search, mode: "insensitive" } }]
        : undefined,
    },
    orderBy: opportunityOrder(),
    select: {
      id: true,
      projectId: true,
      type: true,
      status: true,
      dimension: true,
      title: true,
      summary: true,
      scoreValue: true,
      evidenceClass: true,
      evidenceCompleteness: true,
      detectedBy: true,
      firstDetectedAt: true,
      clusterId: true,
      dedupKey: true,
      scoreInputs: true,
      recommendationDecision: true,
      initiativeId: true,
    },
  });

  const edges = await db.evidenceEdge.findMany({
    where: { toType: "opportunity", toId: { in: opportunities.map((row) => row.id) }, relation: "supporting" },
    select: { toId: true, fromId: true },
  });
  const evidenceIds = [...new Set(edges.map((edge) => edge.fromId))];
  const evidence = evidenceIds.length
    ? await db.evidenceRecord.findMany({
        where: { id: { in: evidenceIds } },
        select: { id: true, kind: true, producer: true, observedAt: true, dimensions: true, metrics: true },
      })
    : [];
  const evidenceById = new Map(evidence.map((row) => [row.id, row as RawEvidence]));
  const clusterIds = [...new Set(opportunities.map((row) => row.clusterId).filter((id): id is string => Boolean(id)))];
  const clusters = clusterIds.length
    ? await db.demandMapCluster.findMany({ where: { id: { in: clusterIds } }, select: { id: true, slug: true } })
    : [];
  const clusterSlug = new Map(clusters.map((row) => [row.id, row.slug]));
  const reviewContext =
    filter.reviewContext ?? (await reviewContextForProject(db, filter.projectId, filter.siteId));

  // Story labels are information for a reader, never a filter or gate. Match
  // card queries to segment search stages and use the stored taxonomy only to
  // tell a money page (direct-CTA) from an informational page (problem-aware).
  let storySiteId = filter.siteId ?? null;
  if (!storySiteId && typeof db.site?.findFirst === "function") {
    const site = await db.site.findFirst({
      where: { projectId: filter.projectId },
      select: { id: true },
      orderBy: { createdAt: "asc" },
    } as never) as { id?: string } | null;
    storySiteId = typeof site?.id === "string" ? site.id : null;
  }
  const declaredQueries = (row: { recommendationDecision: unknown; scoreInputs: unknown }): string[] => {
    const decision = (row.recommendationDecision ?? {}) as { queries?: unknown };
    const worth = ((row.scoreInputs ?? {}) as { worth?: { queries?: unknown } }).worth ?? {};
    const list = (value: unknown) =>
      Array.isArray(value)
        ? value.filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim())).map((entry) => entry.trim())
        : [];
    return [...list(decision.queries), ...list(worth.queries)];
  };
  const provisionalPageUrl = (row: {
    recommendationDecision: unknown;
    scoreInputs: unknown;
  }): string | null => {
    const view = decisionView(row.recommendationDecision);
    if (view.pageUrl) return view.pageUrl;
    const worth = ((row.scoreInputs ?? {}) as { worth?: { targetPages?: unknown } }).worth ?? {};
    const first = Array.isArray(worth.targetPages) && typeof worth.targetPages[0] === "string"
      ? worth.targetPages[0]
      : null;
    return first;
  };
  const pageUrls = opportunities.map(provisionalPageUrl);
  const adviceSiteId = filter.siteId ?? storySiteId;
  const [storyContext, queriesByPage, pendingAdvice] = await Promise.all([
    loadStoryContext(db, { projectId: filter.projectId, siteId: storySiteId }),
    readStoryQueriesByPage(db, storySiteId, pageUrls),
    adviceSiteId && opportunities.length > 0
      ? readPendingWorkAdvice(db as never, {
          siteId: adviceSiteId,
          projectId: filter.projectId,
          targetType: "card",
          targetIds: opportunities.map((row) => row.id),
        })
      : Promise.resolve([]),
  ]);
  const adviceByCard = new Map<string, WorkAdviceView[]>();
  for (const entry of pendingAdvice) {
    if (entry.targetType !== "card") continue;
    const list = adviceByCard.get(entry.targetId) ?? [];
    list.push(entry);
    adviceByCard.set(entry.targetId, list);
  }

  const rows = opportunities.map((row) => {
    const rowEdges = edges.filter((edge) => edge.toId === row.id);
    const first = rowEdges.map((edge) => evidenceById.get(edge.fromId)).find((value): value is RawEvidence => Boolean(value));
    const canonical = parsePersistedDecision(row.recommendationDecision);
    const legacy = decisionFromScoreInputs(row.scoreInputs);
    const state = decisionStateForView(row, reviewContext);
    const proposal = redactProposalForView(state.proposal, state.executable);
    const pageUrl =
      provisionalPageUrl(row) ??
      (state.view.pageUrl ?? null) ??
      (proposal?.target.url ?? null);
    const pageQueries = pageUrl ? queriesByPage.get(pageUrl) ?? [] : [];
    const story = matchCardStory({
      story: storyContext.story,
      queries: [...pageQueries, ...declaredQueries(row)],
      pageUrl,
      moneyPages: storyContext.moneyPages,
      contentPages: storyContext.contentPages,
    });
    return {
      id: row.id,
      type: row.type,
      status: row.status,
      dimension: row.dimension,
      title: row.title,
      summary: row.summary,
      score: row.scoreValue,
      evidenceClass: row.evidenceClass,
      demandResolution: demandResolutionOf(row.scoreInputs),
      completeness: row.evidenceCompleteness,
      detectedBy: row.detectedBy,
      firstDetectedAt: row.firstDetectedAt,
      clusterSlug: row.clusterId ? clusterSlug.get(row.clusterId) ?? null : null,
      reason: first ? headlineFor(first) : null,
      evidenceCount: rowEdges.length,
      readiness: canonical?.readiness ?? legacy.readiness,
      measurement: canonical ? canonical.benefits[0]?.measurement ?? "unquantified" : legacy.measurement,
      winnability: winnabilityOf(row.scoreInputs),
      lane: proposal?.lane ?? fallbackLane(row.dimension),
      proposal,
      decisionReady: state.decisionReady,
      groupedAction: state.groupedAction,
      initiativeId: row.initiativeId,
      story,
      ...(adviceByCard.get(row.id)?.length ? { advice: adviceByCard.get(row.id) } : {}),
    };
  }).filter((row) => !filter.lane || row.lane === filter.lane);
  const orderedRows = filter.cardOrder ? sortCardsInReviewOrder(rows, filter.cardOrder) : rows;
  if (!reviewContext.hasInterventions) return orderedRows;
  return [
    ...orderedRows.filter((row) => row.groupedAction),
    ...orderedRows.filter((row) => !row.groupedAction),
  ];
}

/** One page per opportunity: the whole chain, both legs, task, delivery, outcome. */
export async function getOpportunityDetail(db: FunnelDb, opportunityId: string): Promise<OpportunityDetail | null> {
  const row = await db.opportunity.findUnique({
    where: { id: opportunityId },
    select: {
      id: true,
      projectId: true,
      type: true,
      status: true,
      dimension: true,
      title: true,
      summary: true,
      scoreValue: true,
      scoreInputs: true,
      evidenceClass: true,
      evidenceCompleteness: true,
      detectedBy: true,
      firstDetectedAt: true,
      clusterId: true,
      decidedBy: true,
      decidedAt: true,
      parkReason: true,
      dedupKey: true,
      recommendationDecision: true,
      recommendationEvidenceId: true,
      initiativeId: true,
    },
  });
  if (!row) return null;

  const edges = await db.evidenceEdge.findMany({
    where: { toType: "opportunity", toId: opportunityId, relation: "supporting" },
    select: { fromId: true },
  });
  const evidence = edges.length
    ? await db.evidenceRecord.findMany({
        where: { id: { in: edges.map((edge) => edge.fromId) } },
        orderBy: { observedAt: "desc" },
        select: { id: true, kind: true, producer: true, observedAt: true, dimensions: true, metrics: true },
      })
    : [];

  const lines = evidence.map((record) => evidenceLine(record as RawEvidence, legForKind(record.kind)));
  const cluster = row.clusterId
    ? await db.demandMapCluster.findUnique({ where: { id: row.clusterId }, select: { slug: true } })
    : null;

  const task = await db.task.findFirst({
    where: { opportunityId },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      title: true,
      status: true,
      assignedTo: true,
      agentPreparedById: true,
      humanConfirmedBy: true,
      humanConfirmedAt: true,
      plan: true,
    },
  });

  const linkedAction = await db.researchAction.findFirst({
    where: { projectId: row.projectId, dedupeKey: `opportunity:${opportunityId}` },
    select: {
      agentTasks: {
        orderBy: { createdAt: "desc" },
        take: 1,
        select: { id: true, kind: true, status: true, route: true, publishedUrl: true },
      },
    },
  });

  const canonical = parsePersistedDecision(row.recommendationDecision);
  let packetJson: unknown = null;
  if (canonical && row.recommendationEvidenceId) {
    const packetRow = await db.evidenceRecord.findUnique({
      where: { id: row.recommendationEvidenceId },
      select: { dimensions: true },
    });
    const dimensions = (packetRow?.dimensions ?? null) as {
      recommendationFinalPacketJson?: unknown;
      recommendationPacketJson?: unknown;
    } | null;
    packetJson = dimensions?.recommendationFinalPacketJson ?? dimensions?.recommendationPacketJson ?? null;
  }
  const references = resolvePacketReferences(packetJson);
  const taskDecisionId = (task?.plan as { decisionId?: unknown } | null)?.decisionId;
  const decisionChanged = Boolean(
    task && canonical && typeof taskDecisionId === "string" && taskDecisionId !== canonical.decisionId
  );

  const [baselines, outcomes] = task
    ? await Promise.all([
        db.baseline.findMany({ where: { taskId: task.id }, orderBy: { observedAt: "desc" } }),
        db.outcomeObservation.findMany({ where: { taskId: task.id }, orderBy: { createdAt: "desc" } }),
      ])
    : [[], []];

  const reviewContext = await reviewContextForProject(db, row.projectId);
  const state = decisionStateForView(row, reviewContext);
  const rawProposal = state.proposal;
  const rawDecision = canonical ? decisionFromCanonical(canonical, references) : decisionFromScoreInputs(row.scoreInputs);
  const rawAction = state.view.action ?? viewText(state.worth.change) ?? rawDecision.change;
  const rawSuccessMeasure = state.view.successMeasure ?? viewText(state.worth.successMeasure) ?? rawDecision.successMeasure;
  const action = state.executable ? rawAction : null;
  const successMeasure = state.executable ? rawSuccessMeasure : null;
  const detailReady = decisionReady(
    {
      status: row.status,
      pageUrl: state.view.pageUrl ?? rawProposal?.target.url ?? rawDecision.targetPages[0] ?? null,
      newPage: state.view.newPage ?? rawProposal?.target.newAsset ?? null,
      action,
      successMeasure,
      scoreInputs: row.scoreInputs,
      reviewBlocked: !state.executable,
    },
    row.recommendationDecision,
    reviewContext.targetExistence,
  );

  return {
    id: row.id,
    type: row.type,
    status: row.status,
    dimension: row.dimension,
    title: row.title,
    summary: row.summary,
    readiness: canonical?.readiness ?? rawDecision.readiness,
    winnability: winnabilityOf(row.scoreInputs),
    measurement: canonical
      ? canonical.benefits[0]?.measurement ?? "unquantified"
      : rawDecision.measurement,
    score: row.scoreValue,
    evidenceClass: row.evidenceClass,
    demandResolution: demandResolutionOf(row.scoreInputs),
    scoreInputs: row.scoreInputs,
    recommendation: state.executable ? canonical : null,
    lane: rawProposal?.lane ?? fallbackLane(row.dimension),
    proposal: redactProposalForView(rawProposal, state.executable),
    decisionReady: detailReady,
    groupedAction: state.groupedAction,
    initiativeId: row.initiativeId,
    decisionChanged,
    decision: redactDecisionForView(rawDecision, state.executable),
    completeness: row.evidenceCompleteness,
    detectedBy: row.detectedBy,
    firstDetectedAt: row.firstDetectedAt,
    clusterSlug: cluster?.slug ?? null,
    reason: lines[0]?.headline ?? null,
    evidenceCount: lines.length,
    decidedBy: row.decidedBy,
    decidedAt: row.decidedAt,
    parkReason: row.parkReason,
    whyEvidence: lines.filter((line) => line.leg === "why"),
    howEvidence: lines.filter((line) => line.leg === "how"),
    task: task
      ? {
          ...task,
          baselines: baselines.map((baseline) => ({ id: baseline.id, metrics: baseline.metrics, observedAt: baseline.observedAt })),
          outcomes: outcomes.map((outcome) => ({
            id: outcome.id,
            verdict: outcome.verdict,
            baselineMetrics: outcome.baselineMetrics,
            baselineObservedAt: outcome.baselineObservedAt,
            afterMetrics: outcome.afterMetrics,
            afterObservedAt: outcome.afterObservedAt,
            measuredBy: outcome.measuredBy,
          })),
        }
      : null,
    agentTask: linkedAction?.agentTasks[0] ?? null,
  };
}

export type FunnelCounts = {
  detected: number;
  accepted: number;
  inProgress: number;
  delivered: number;
  parked: number;
  rejected: number;
  closed: number;
  total: number;
  byDimension: Record<string, number>;
  byLane: Record<string, number>;
  byType: Array<{ type: OpportunityType; count: number }>;
  missingWhy: number;
  missingHow: number;
  bothLegs: number;
  scoreSum: number;
  scored: number;
  evidenceTotal: number;
};

export async function getFunnelCounts(db: FunnelDb, projectId: string): Promise<FunnelCounts> {
  const rows = await db.opportunity.findMany({
    where: { projectId },
    select: { status: true, dimension: true, type: true, evidenceCompleteness: true, scoreValue: true, recommendationDecision: true },
  });
  const counts: FunnelCounts = {
    detected: 0,
    accepted: 0,
    inProgress: 0,
    delivered: 0,
    parked: 0,
    rejected: 0,
    closed: 0,
    total: rows.length,
    byDimension: {},
    byLane: {},
    byType: [],
    missingWhy: 0,
    missingHow: 0,
    bothLegs: 0,
    scoreSum: 0,
    scored: 0,
    evidenceTotal: 0,
  };
  const typeCounts = new Map<OpportunityType, number>();
  for (const row of rows) {
    if (row.status === "detected") counts.detected += 1;
    else if (row.status === "accepted") counts.accepted += 1;
    else if (row.status === "in_progress") counts.inProgress += 1;
    else if (row.status === "delivered") counts.delivered += 1;
    else if (row.status === "parked") counts.parked += 1;
    else if (row.status === "rejected") counts.rejected += 1;
    else if (row.status === "closed") counts.closed += 1;
    counts.byDimension[row.dimension] = (counts.byDimension[row.dimension] ?? 0) + 1;
    const lane = parseOpportunityProposal(row.recommendationDecision)?.lane ?? fallbackLane(row.dimension);
    counts.byLane[lane] = (counts.byLane[lane] ?? 0) + 1;
    typeCounts.set(row.type, (typeCounts.get(row.type) ?? 0) + 1);
    if (row.evidenceCompleteness === "both") counts.bothLegs += 1;
    else if (row.evidenceCompleteness === "why") counts.missingHow += 1;
    else if (row.evidenceCompleteness === "how") counts.missingWhy += 1;
    if (row.scoreValue != null) {
      counts.scoreSum += row.scoreValue;
      counts.scored += 1;
    }
  }
  counts.byType = [...typeCounts.entries()]
    .map(([type, count]) => ({ type, count }))
    .sort((a, b) => b.count - a.count);
  counts.evidenceTotal = await db.evidenceRecord.count({ where: { projectId } });
  return counts;
}

export type DemandClusterRow = {
  id: string;
  slug: string;
  name: string;
  intent: string;
  topicSummary: string;
  tracked: boolean;
  businessRelevance: unknown;
  proposedBy: string;
  confidence: number;
  /** Queries recorded as members of this cluster. */
  members: number;
  /** Members with a recorded rank, i.e. we have a page competing. */
  covered: number;
  /** Best recorded position across the members, null when we rank for none. */
  bestPosition: number | null;
  openOpportunities: number;
};

export async function listDemandClusters(db: FunnelDb, projectId: string): Promise<DemandClusterRow[]> {
  const clusters = await db.demandMapCluster.findMany({
    where: { projectId, supersededAt: null },
    orderBy: { slug: "asc" },
    select: {
      id: true,
      slug: true,
      name: true,
      intent: true,
      topicSummary: true,
      tracked: true,
      businessRelevance: true,
      proposedBy: true,
      confidence: true,
    },
  });
  const counts = await db.opportunity.groupBy({
    by: ["clusterId"],
    where: { projectId, status: { in: ["detected", "accepted", "in_progress"] } },
    _count: { _all: true },
  });
  const countByCluster = new Map(counts.map((row) => [row.clusterId, row._count._all]));

  // Membership and rank are tall tables whose interesting part is two keys
  // inside a jsonb document: this project holds 9.6k memberships and 32k ranks,
  // and the old shape pulled both documents for every row (21 MB of JSON, 1.4 s
  // of parsing) to compute a count and a best position. Postgres reads the two
  // keys and returns only the rollup, which is 50 ms.
  const [memberships, ranks] = await Promise.all([
    db.$queryRaw<Array<{ slug: string; query: string }>>`
      SELECT "dimensions"->>'cluster' AS slug, "dimensions"->>'query' AS query
      FROM "EvidenceRecord"
      WHERE "projectId" = ${projectId}
        AND "kind" = 'keyword_universe_membership'
        AND "supersededById" IS NULL
        AND "dimensions" ? 'cluster' AND "dimensions" ? 'query'
    `,
    db.$queryRaw<Array<{ query: string; position: number }>>`
      SELECT "dimensions"->>'query' AS query,
             MIN(COALESCE(
               ("metrics"->'provider:position'->>'value')::float8,
               ("metrics"->'first_party:position'->>'value')::float8
             )) AS position
      FROM "EvidenceRecord"
      WHERE "projectId" = ${projectId}
        AND "kind" = 'keyword_rank'
        AND "supersededById" IS NULL
        AND COALESCE(
          ("metrics"->'provider:position'->>'value')::float8,
          ("metrics"->'first_party:position'->>'value')::float8
        ) IS NOT NULL
      GROUP BY 1
    `,
  ]);
  const membersBySlug = new Map<string, Set<string>>();
  for (const row of memberships) {
    if (!row.slug || !row.query) continue;
    membersBySlug.set(row.slug, (membersBySlug.get(row.slug) ?? new Set()).add(row.query));
  }
  const ranked = new Map<string, number>();
  for (const row of ranks) {
    if (!row.query) continue;
    ranked.set(row.query, Number(row.position));
  }

  return clusters.map((cluster) => {
    const members = membersBySlug.get(cluster.slug) ?? new Set<string>();
    return {
      ...cluster,
      members: members.size,
      covered: [...members].filter((query) => ranked.has(query)).length,
      bestPosition: [...members].reduce<number | null>((best, query) => {
        const position = ranked.get(query);
        if (position == null) return best;
        return best == null || position < best ? position : best;
      }, null),
      openOpportunities: countByCluster.get(cluster.id) ?? 0,
    };
  });
}

export type TaskRow = {
  id: string;
  title: string;
  status: TaskStatus;
  assignedTo: string;
  agentPreparedById: string | null;
  humanConfirmedBy: string | null;
  humanConfirmedAt: Date | null;
  createdAt: Date;
  opportunityId: string;
  opportunityTitle: string;
  opportunityType: OpportunityType;
  opportunityScore: number | null;
  hasOutcome: boolean;
  verdict: string | null;
  /**
   * The measured verdict (`improved` / `unchanged` / `declined`), which is finer than the
   * schema enum. Null when nothing was measured, so a list never implies a result.
   */
  verdictDetail: string | null;
  /** Signed places moved, when measured. Null is "not measured", never zero. */
  positionDelta: number | null;
};

export async function listTasks(db: FunnelDb, projectId: string, statuses?: TaskStatus[]): Promise<TaskRow[]> {
  const tasks = await db.task.findMany({
    where: {
      opportunity: { projectId },
      status: statuses?.length ? { in: statuses } : undefined,
    },
    orderBy: [{ createdAt: "desc" }],
    select: {
      id: true,
      title: true,
      status: true,
      assignedTo: true,
      agentPreparedById: true,
      humanConfirmedBy: true,
      humanConfirmedAt: true,
      createdAt: true,
      opportunity: { select: { id: true, title: true, type: true, scoreValue: true } },
      // CMP-009: the schema enum cannot express `improved`, which collapses to
      // `no_effect`. The measured verdict travels in `afterMetrics`, so a real
      // improvement is shown as one instead of as "No effect".
      outcomeObservations: {
        select: { verdict: true, afterMetrics: true },
        orderBy: { createdAt: "desc" },
        take: 1,
      },
    },
  });
  return tasks.map((task) => ({
    id: task.id,
    title: task.title,
    status: task.status,
    assignedTo: task.assignedTo,
    agentPreparedById: task.agentPreparedById,
    humanConfirmedBy: task.humanConfirmedBy,
    humanConfirmedAt: task.humanConfirmedAt,
    createdAt: task.createdAt,
    opportunityId: task.opportunity.id,
    opportunityTitle: task.opportunity.title,
    opportunityType: task.opportunity.type,
    opportunityScore: task.opportunity.scoreValue,
    hasOutcome: task.outcomeObservations.length > 0,
    verdict: task.outcomeObservations[0]?.verdict ?? null,
    verdictDetail:
      ((task.outcomeObservations[0]?.afterMetrics ?? null) as { verdict?: unknown } | null)?.verdict as
        | string
        | null
        | undefined ?? null,
    positionDelta:
      ((task.outcomeObservations[0]?.afterMetrics ?? null) as { positionDelta?: unknown } | null)
        ?.positionDelta as number | null | undefined ?? null,
  }));
}

export type EvidenceRow = {
  id: string;
  kind: EvidenceRecordKind;
  producer: string;
  observedAt: Date;
  headline: string;
  superseded: boolean;
  usedBy: number;
};

export async function listEvidence(
  db: FunnelDb,
  filter: { projectId: string; kinds?: EvidenceRecordKind[]; search?: string; limit?: number }
): Promise<EvidenceRow[]> {
  const records = await db.evidenceRecord.findMany({
    where: {
      projectId: filter.projectId,
      kind: filter.kinds?.length ? { in: filter.kinds } : undefined,
    },
    orderBy: { observedAt: "desc" },
    take: filter.limit ?? 100,
    select: {
      id: true,
      kind: true,
      producer: true,
      observedAt: true,
      dimensions: true,
      metrics: true,
      supersededById: true,
    },
  });
  const edges = await db.evidenceEdge.findMany({
    where: { fromType: "evidence_record", fromId: { in: records.map((row) => row.id) } },
    select: { fromId: true },
  });
  const usage = new Map<string, number>();
  for (const edge of edges) usage.set(edge.fromId, (usage.get(edge.fromId) ?? 0) + 1);

  const rows = records.map((record) => ({
    id: record.id,
    kind: record.kind,
    producer: record.producer,
    observedAt: record.observedAt,
    headline: headlineFor(record as RawEvidence),
    superseded: Boolean(record.supersededById),
    usedBy: usage.get(record.id) ?? 0,
  }));
  return filter.search
    ? rows.filter((row) => row.headline.toLowerCase().includes(filter.search!.toLowerCase()))
    : rows;
}

export type LaneRecord = {
  /** The lane this history is for, from the proposal. Null for rows that predate lanes. */
  lane: string | null;
  /** Measured outcomes in this lane. */
  measured: number;
  /** Of those, how many the judge called a win. */
  improved: number;
  unchanged: number;
  declined: number;
  inconclusive: number;
  /** Improvement share, 0–1, or null when nothing has been measured. */
  winRate: number | null;
};

export type FunnelOverview = {
  counts: FunnelCounts;
  topOpportunities: OpportunityRow[];
  tasks: TaskRow[];
  recentVerdicts: Array<{ verdict: string; count: number }>;
  /**
   * CMP-009: what the system delivered against what it actually checked.
   *
   * The product's definition of done requires accepted work to be measured, so the
   * overview has to show the gap rather than a verdict count that reads like success.
   * `measured` is the number of `OutcomeObservation` rows; it reconciles with the table
   * by construction because it is counted from it.
   */
  outcomeCoverage: {
    /** Tasks in `delivered`. */
    delivered: number;
    /** Delivered tasks that carry at least one measurement. */
    measured: number;
    /** Delivered with a baseline captured and the window still open. */
    pending: number;
    /** Delivered with no baseline, so it can never be measured. */
    unbaselined: number;
    /** OutcomeObservation rows, which must equal `measured`. */
    observationRows: number;
  };
  /**
   * The measured track record, by lane.
   *
   * This is the loop closing: a lane that keeps coming back `declined` is a lane whose
   * proposals this business should stop paying for, and a lane with real wins is one to
   * do more of. Empty until something has been measured — the UI says so rather than
   * drawing a zero win rate.
   */
  trackRecord: {
    lanes: LaneRecord[];
    measured: number;
    improved: number;
  };
  evidenceTotal: number;
  clusters: number;
};

export async function getFunnelOverview(db: FunnelDb, projectId: string, siteId?: string): Promise<FunnelOverview> {
  const [counts, tasks, evidenceTotal, clusters, outcomes, reviewOrder, reviewContext] = await Promise.all([
    getFunnelCounts(db, projectId),
    listTasks(db, projectId),
    db.evidenceRecord.count({ where: { projectId } }),
    db.demandMapCluster.count({ where: { projectId } }),
    db.outcomeObservation.findMany({
      where: { task: { opportunity: { projectId } } },
      select: {
        verdict: true,
        task: {
          select: {
            opportunity: { select: { recommendationDecision: true } },
          },
        },
      },
    }),
    readReviewCardOrder(db as never, { projectId, siteId }),
    reviewContextForProject(db, projectId, siteId),
  ]);
  const openOpportunities = await listOpportunities(db, {
    projectId,
    statuses: ["detected", "accepted", "in_progress"],
    siteId,
    reviewContext,
  });
  // A reviewed site shows only what a person can act on today, through the same
  // shared selector as the board and direct brief, before the top-five limit is
  // applied. In a structured review the selector excludes detected attached raw
  // signals and superseded monthly decisions while keeping independent ready
  // unattached work and accepted/in-progress work. Sites without a valid review
  // keep the existing unfiltered overview.
  const visibleOpen = reviewContext.hasReview
    ? openOpportunities.filter((row) => row.decisionReady)
    : openOpportunities;
  // Same order as the platform board and the opportunities board: the latest
  // monthly review's grouped actions first, then independent ready work and
  // other review-ordered cards.
  const orderedOpen = sortCardsInReviewOrder(visibleOpen, reviewOrder);
  const topOpportunities = reviewContext.hasInterventions
    ? [
        ...orderedOpen.filter((row) => row.groupedAction),
        ...orderedOpen.filter((row) => !row.groupedAction),
      ]
    : orderedOpen;

  // CMP-009's coverage, counted from the rows themselves rather than assembled from
  // several queries that could drift: `measured` and `observationRows` are the same
  // number by construction, and the delivered list is the denominator.
  const deliveredTasks = await db.task.findMany({
    where: { status: "delivered", opportunity: { projectId } },
    select: {
      id: true,
      updatedAt: true,
      baselines: { select: { id: true, metrics: true }, orderBy: { observedAt: "desc" }, take: 1 },
      _count: { select: { outcomeObservations: true } },
    },
  });
  const observationRows = outcomes.length;
  let measuredDelivered = 0;
  let baselinedPending = 0;
  let unbaselined = 0;
  for (const task of deliveredTasks) {
    if (task._count.outcomeObservations > 0) {
      measuredDelivered += 1;
      continue;
    }
    const stored = (task.baselines[0]?.metrics ?? null) as { unobserved?: boolean; position?: number | null } | null;
    const hasBaseline = stored != null && stored.unobserved !== true && stored.position != null;
    /**
     * A delivery whose window is still open is **pending**, not unbaselined.
     *
     * These were counted as unbaselined because their baseline row was captured before
     * page-scoped baselines existed, so it recorded "no query to measure" — while the
     * measurement itself now reconstructs the baseline from the page aggregate and reports
     * the run as waiting. The two counters disagreed about the same task, and the overview
     * told an operator that work could never be measured when it was one sample away.
     *
     * The window is arithmetic: delivery plus `OUTCOME_MIN_DAYS`. A task past it with no
     * measurement is the genuine unbaselined case.
     */
    if (hasBaseline) {
      baselinedPending += 1;
      continue;
    }
    const windowOpen = Date.now() - task.updatedAt.getTime() < OUTCOME_MIN_DAYS * 86_400_000;
    const measurableByPage = stored != null && typeof (stored as { url?: unknown }).url === "string";
    if (windowOpen || measurableByPage) baselinedPending += 1;
    else unbaselined += 1;
  }
  const verdictCounts = new Map<string, number>();
  for (const row of outcomes) verdictCounts.set(row.verdict, (verdictCounts.get(row.verdict) ?? 0) + 1);

  /**
   * The track record, by lane.
   *
   * Read from the same `outcomes` rows the counts above come from, so the two views cannot
   * disagree. The lane comes from the proposal that produced the work, which is the only
   * place it is recorded; work that predates the proposal contract has no lane and is
   * counted under `null` rather than guessed from its opportunity type.
   */
  const lanes = new Map<string | null, LaneRecord>();
  for (const row of outcomes) {
    const decision = (row.task?.opportunity?.recommendationDecision ?? null) as { lane?: unknown } | null;
    const lane = typeof decision?.lane === "string" ? decision.lane : null;
    const record = lanes.get(lane) ?? {
      lane,
      measured: 0,
      improved: 0,
      unchanged: 0,
      declined: 0,
      inconclusive: 0,
      winRate: null,
    };
    record.measured += 1;
    if (row.verdict === "improved") record.improved += 1;
    else if (row.verdict === "no_effect") record.unchanged += 1;
    else if (row.verdict === "regression") record.declined += 1;
    else if (row.verdict === "inconclusive") record.inconclusive += 1;
    lanes.set(lane, record);
  }
  const laneRecords = [...lanes.values()]
    .map((record) => ({
      ...record,
      // A win rate is only stated when there is a measured outcome to divide by, and
      // `verified_win` is a person's word, so it is counted as an improvement here
      // rather than being the denominator's secret.
      winRate: record.measured > 0 ? Math.round((record.improved / record.measured) * 100) / 100 : null,
    }))
    .sort((a, b) => b.measured - a.measured);

  return {
    counts,
    topOpportunities: topOpportunities.slice(0, 5),
    tasks: tasks.slice(0, 5),
    recentVerdicts: [...verdictCounts.entries()].map(([verdict, count]) => ({ verdict, count })),
    trackRecord: {
      lanes: laneRecords,
      measured: laneRecords.reduce((sum, lane) => sum + lane.measured, 0),
      improved: laneRecords.reduce((sum, lane) => sum + lane.improved, 0),
    },
    outcomeCoverage: {
      delivered: deliveredTasks.length,
      measured: measuredDelivered,
      pending: baselinedPending,
      unbaselined,
      observationRows,
    },
    evidenceTotal,
    clusters,
  };
}
