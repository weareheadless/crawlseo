import type { PrismaClient } from "@prisma/client";

import { addEdge, type EdgeDb } from "@/lib/funnel/edges";
import { completenessLeg } from "@/lib/funnel/opportunity";
import { computeScore, freshnessFactor, type ScoreInputs } from "@/lib/funnel/scoring";
import { parseOpportunityProposal } from "@/lib/funnel/proposal";
import { parsePersistedDecision, readDecisionArchive } from "@/lib/recommendation/contracts";
import { readBaseline } from "@/lib/funnel/outcome-measurement";
import { taskTarget } from "@/lib/opportunities/decision-view";
import {
  loadTargetExistence,
  structuredNewAssetTarget,
  targetEligibility,
} from "@/lib/opportunities/target-existence";

/**
 * Missing-leg join scheduler.
 *
 * Opportunities detected with one leg are valid but score lower. This module
 * (a) classifies what follow-up collection would join the missing leg and
 * (b) applies a join when the corresponding evidence arrives, recomputing the
 * score. Follow-ups are computed, never guessed; the re-score uses only
 * stored evidence.
 */

export type JoinDb = EdgeDb & Pick<PrismaClient, "opportunity" | "evidenceRecord"> & {
  $transaction?: PrismaClient["$transaction"];
};

export type FollowUpRequest = {
  opportunityId: string;
  missingLeg: "why" | "how";
  /** declared collection that would join the leg */
  collection: string;
};

const FOLLOW_UP_COLLECTION: Record<string, { why: string; how: string }> = {
  O1_winnable_rank: { why: "link keyword to business knowledge / offer relevance", how: "" },
  O2_striking_distance: { why: "link keyword to business knowledge / offer relevance", how: "" },
  O3_content_gap: { why: "research grounding from market research", how: "" },
  O4_aeo_citation_gap: { why: "", how: "" },
  O5_aeo_presence_gap: { why: "link question to business knowledge / offer relevance", how: "schedule AI visibility evaluation for the question" },
  O6_business_fact_mismatch: { why: "", how: "" },
  O7_technical_defect: { why: "", how: "" },
  O8_structured_data_gap: { why: "", how: "" },
  O9_backlink_gap: { why: "", how: "" },
  O10_cannibalization: { why: "", how: "" },
  O11_freshness_decay: { why: "", how: "" },
  O12_page_experience: { why: "", how: "" },
  O13_user_pain_point: { why: "", how: "keyword validation (volume/competition) for the pain-point query" },
  O14_offer_positioning_gap: { why: "", how: "SERP composition evidence for the positioning query" },
};

export async function computeFollowUps(db: JoinDb, projectId: string, siteId: string): Promise<FollowUpRequest[]> {
  if (!projectId || !siteId) throw new Error("join follow-ups require project and site scope");
  const opportunities = await db.opportunity.findMany({
    where: { projectId, siteId, status: { in: ["detected", "accepted"] } },
    select: { id: true, type: true, evidenceCompleteness: true, scoreInputs: true, title: true, summary: true, dedupKey: true, dimension: true, detectedBy: true },
  });
  const requests: FollowUpRequest[] = [];
  for (const opportunity of opportunities) {
    if (opportunity.evidenceCompleteness === "both") continue;
    const missing = opportunity.evidenceCompleteness === "why" ? "how" : opportunity.evidenceCompleteness === "how" ? "why" : null;
    if (!missing) continue;
    const collection = FOLLOW_UP_COLLECTION[opportunity.type]?.[missing];
    // Every missing why leg can be joined from business knowledge, so it is a
    // follow-up even when the table has no label for it. A missing how leg needs a
    // declared collection, otherwise there is nothing to run.
    if (collection) requests.push({ opportunityId: opportunity.id, missingLeg: missing, collection });
    else if (missing === "why") requests.push({ opportunityId: opportunity.id, missingLeg: "why", collection: "link business knowledge / offer relevance" });
  }
  return requests;
}

export type EvidenceLike = {
  id: string;
  observedAt: Date;
  metrics: unknown;
  dimensions: unknown;
};

/**
 * Apply a join: attach newly-arrived evidence of the missing leg to the
 * opportunity and recompute the score from stored evidence. Only call this
 * when the evidence record genuinely addresses the opportunity (the caller
 * owns matching; this module owns the re-score and the edge write).
 */
/**
 * What a newly arrived observation changes about the assessment.
 *
 * Attaching an edge and raising completeness is not measurement: a keyword volume
 * that arrives must replace the demand inputs the score is computed from, or the
 * board shows "two legs" with no number behind it.
 */
export function assessmentOverridesFromEvidence(evidence: EvidenceLike): Partial<ScoreInputs["worth"]> {
  const metrics = (evidence.metrics ?? {}) as Record<string, { value?: number | null } | undefined>;
  const volume = metrics["provider:volume"]?.value;
  if (typeof volume === "number" && Number.isFinite(volume) && volume > 0) {
    return { volume, volumeSource: "provider" };
  }
  return {};
}

export async function applyJoin(
  db: JoinDb,
  opportunityId: string,
  evidence: EvidenceLike,
  leg: "why" | "how",
  scoreInputs: Omit<ScoreInputs, "evidenceCompleteness">,
  opts: { joinedBy: string; projectId: string; siteId: string; now?: Date }
): Promise<{ scoreValue: number; evidenceCompleteness: string }> {
  if (!opts.projectId || !opts.siteId) throw new Error("applying a join requires project and site scope");
  const opportunity = await db.opportunity.findFirst({
    where: { id: opportunityId, projectId: opts.projectId, siteId: opts.siteId },
  });
  if (!opportunity) throw new Error("opportunity not found in the requested site");
  if (!["detected", "accepted"].includes(opportunity.status)) {
    throw new Error("opportunity is no longer eligible for a join");
  }
  const persistedEvidence = await db.evidenceRecord.findFirst({
    where: {
      id: evidence.id,
      projectId: opts.projectId,
      ...(leg === "why"
        ? { OR: [{ siteId: opts.siteId }, { siteId: null, kind: "knowledge_fact" }] }
        : { siteId: opts.siteId }),
    },
  });
  if (!persistedEvidence) throw new Error("join evidence is not persisted for the requested site");
  const currentEvidence = persistedEvidence as EvidenceLike;
  const whyCount = leg === "why" ? 1 : 0;
  const howCount = leg === "how" ? 1 : 0;
  // The re-score recomputes completeness from the leg of the record we just
  // joined onto the leg recorded on the opportunity.
  const joinedLeg = completenessLeg(
    opportunity.evidenceCompleteness === "why" ? 1 : opportunity.evidenceCompleteness === "both" ? 1 : whyCount,
    opportunity.evidenceCompleteness === "how" ? 1 : opportunity.evidenceCompleteness === "both" ? 1 : howCount
  );
  const overrides = assessmentOverridesFromEvidence(currentEvidence);
  const { scoreValue, inputs, evidenceClass } = computeScore({
    ...(scoreInputs as Omit<ScoreInputs, "evidenceCompleteness">),
    worth: { ...(scoreInputs as Omit<ScoreInputs, "evidenceCompleteness">).worth, ...overrides },
    evidenceCompleteness: joinedLeg,
    freshness: Math.max(scoreInputs.freshness, freshnessFactor(currentEvidence.observedAt, opts.now ?? new Date())),
  });
  const write = async (tx: JoinDb) => {
    const changed = await tx.opportunity.updateMany({
      where: {
        id: opportunityId,
        projectId: opts.projectId,
        siteId: opts.siteId,
        status: opportunity.status,
        updatedAt: opportunity.updatedAt,
      },
      data: {
        scoreValue,
        evidenceClass,
        scoreInputs: inputs as never,
        evidenceCompleteness: joinedLeg,
        lastScoredAt: opts.now ?? new Date(),
      },
    });
    if (changed.count !== 1) throw new Error("opportunity changed while applying join");
    await addEdge(tx, {
      fromType: "evidence_record",
      fromId: currentEvidence.id,
      toType: "opportunity",
      toId: opportunity.id,
      relation: "supporting",
      createdBy: opts.joinedBy,
    });
    return { scoreValue, evidenceCompleteness: joinedLeg };
  };
  if (!db.$transaction) throw new Error("applying a join requires a transaction");
  return db.$transaction(async (tx) => write(tx as JoinDb));
}

/**
 * The task gate (plan §3, Wave 2): a task can only exist by accepting an
 * opportunity, at exactly one place. Agent output never creates tasks.
 */
export type TaskDb = Pick<PrismaClient, "task" | "opportunity"> & {
  $transaction?: PrismaClient["$transaction"];
};

/**
 * What accepting a task additionally needs: the evidence to read a baseline from, and
 * the table to write it to.
 *
 * CMP-009 requires the baseline at acceptance, not at measurement: a number captured
 * after the work shipped describes a position that already moved. Keeping it in the same
 * transaction means a task cannot exist without either a baseline or a recorded reason
 * it has none.
 */
export type AcceptDb = Pick<PrismaClient, "task" | "opportunity" | "baseline" | "evidenceRecord" | "site"> &
  Partial<Pick<PrismaClient, "crawl" | "auditPage">>;

const MIGRATED_TYPES = new Set(["O13_user_pain_point", "O14_offer_positioning_gap"]);

const MONTHLY_INTERVENTION_SCHEMA_VERSION = "monthly-intervention/1";
const MONTHLY_INTERVENTION_SOURCE = "monthly-review";
const RECOMMENDATION_DECISION_SCHEMA_VERSION = "recommendation-decision/2";
const PROPOSAL_LANES = new Set(["timely", "content_business", "aeo_geo", "technical"]);

type UnknownRecord = Record<string, unknown>;
type CanonicalRecommendationDecision = NonNullable<ReturnType<typeof parsePersistedDecision>>;

function isRecord(value: unknown): value is UnknownRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function jsonValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const row = value as UnknownRecord;
  return `{${Object.keys(row)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(row[key])}`)
    .join(",")}}`;
}

function absoluteHttpUrl(value: unknown): value is string {
  if (!text(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** The store clips canonical fields; compare against the exact monthly value. */
function clipLikeStore(value: string, max: number): string {
  const trimmed = value.trim();
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

function matchesClipped(stored: string, source: string, max: number): boolean {
  return stored === source || stored === clipLikeStore(source, max);
}

/** A monthly-review intervention decision, validated from its persisted JSON. */
export type MonthlyInterventionDecision = {
  /** Canonical shape written currently, or the earlier standalone shape. */
  schemaVersion: string;
  monthlyInterventionVersion: typeof MONTHLY_INTERVENTION_SCHEMA_VERSION;
  decisionId: string | null;
  packetHash: string | null;
  canonical: CanonicalRecommendationDecision | null;
  disposition: "implement";
  readiness: "actionable";
  change: string;
  action: string;
  done_when: string;
  doneWhen: string;
  measure: string;
  success: UnknownRecord;
  target: { url: string; newAsset?: boolean; section?: string | null; [key: string]: unknown };
  targets: UnknownRecord[] | null;
  lane: string | null;
  type: string | null;
  dimension: string | null;
  evidenceClass: string | null;
  reviewId: string | null;
  reviewCutoff: string | null;
  initiativeKey: string | null;
  rationale: string | null;
  rationaleClaim: unknown;
  baseline: UnknownRecord | null;
  citations: UnknownRecord | null;
  supportingCardIds: string[];
  card_ids: string[];
  missingFacts: unknown[];
};

/** True only when a stored JSON value declares the monthly intervention shape. */
export function declaresMonthlyInterventionDecision(value: unknown): boolean {
  const raw = jsonValue(value);
  if (!isRecord(raw)) return false;
  return raw.schemaVersion === MONTHLY_INTERVENTION_SCHEMA_VERSION
    || raw.monthlyInterventionVersion !== undefined
    || raw.source === MONTHLY_INTERVENTION_SOURCE
    || raw.policyVersion === MONTHLY_INTERVENTION_SCHEMA_VERSION;
}

/**
 * Validate a persisted monthly-review intervention decision.
 *
 * The store writes a canonical `recommendation-decision/2` carrying the monthly
 * facts (`monthlyInterventionVersion: "monthly-intervention/1"`, exact target,
 * done_when and measure), and an earlier revision wrote the standalone
 * `monthly-intervention/1` object. Both are accepted only when their declared
 * shape is complete and internally consistent; a malformed row is rejected, not
 * guessed from legacy worth fields.
 */
export function parseMonthlyInterventionDecision(value: unknown): MonthlyInterventionDecision | null {
  const raw = jsonValue(value);
  if (!isRecord(raw)) return null;
  const standalone = raw.schemaVersion === MONTHLY_INTERVENTION_SCHEMA_VERSION;
  const canonicalShape = raw.schemaVersion === RECOMMENDATION_DECISION_SCHEMA_VERSION;
  if (!standalone && !canonicalShape) return null;

  if (raw.disposition !== "implement") return null;
  if (raw.readiness !== "actionable") return null;

  if (standalone) {
    if (raw.source !== MONTHLY_INTERVENTION_SOURCE) return null;
    if (raw.monthlyInterventionVersion !== undefined && raw.monthlyInterventionVersion !== MONTHLY_INTERVENTION_SCHEMA_VERSION) {
      return null;
    }
  } else {
    if (raw.monthlyInterventionVersion !== MONTHLY_INTERVENTION_SCHEMA_VERSION) return null;
    if (raw.source !== MONTHLY_INTERVENTION_SOURCE) return null;
    if (raw.policyVersion !== MONTHLY_INTERVENTION_SCHEMA_VERSION) return null;
  }

  if (!text(raw.change) || !text(raw.done_when) || !text(raw.measure)) return null;
  if (raw.action !== undefined && (typeof raw.action !== "string" || raw.action !== raw.change)) return null;
  if (raw.doneWhen !== undefined && (typeof raw.doneWhen !== "string" || raw.doneWhen !== raw.done_when)) return null;

  const change = raw.change;
  const doneWhen = raw.done_when;
  const measure = raw.measure;
  let success: UnknownRecord = { measure };
  if (raw.success !== undefined) {
    if (!isRecord(raw.success) || typeof raw.success.measure !== "string" || !raw.success.measure.trim()) return null;
    if (!matchesClipped(raw.success.measure, measure, 400)) return null;
    success = raw.success;
  }

  if (!isRecord(raw.target) || !absoluteHttpUrl(raw.target.url)) return null;
  if (raw.target.newAsset !== undefined) {
    if (typeof raw.target.newAsset !== "boolean" || raw.target.newAsset) return null;
  }
  if (raw.target.section !== undefined && raw.target.section !== null && typeof raw.target.section !== "string") {
    return null;
  }
  const target = raw.target as MonthlyInterventionDecision["target"];

  let targets: UnknownRecord[] | null = null;
  if (raw.targets !== undefined) {
    if (!Array.isArray(raw.targets) || raw.targets.length === 0) return null;
    for (const entry of raw.targets) {
      if (!isRecord(entry) || !absoluteHttpUrl(entry.pageUrl)) return null;
    }
    if (!raw.targets.some((entry) => {
      const pageUrl = (entry as UnknownRecord).pageUrl;
      return typeof pageUrl === "string" && matchesClipped(pageUrl, target.url, 2000);
    })) return null;
    targets = raw.targets as UnknownRecord[];
  }

  if (raw.lane !== undefined && !PROPOSAL_LANES.has(String(raw.lane))) return null;
  for (const key of ["type", "dimension", "evidenceClass", "reviewId", "initiativeKey"] as const) {
    if (raw[key] !== undefined && !text(raw[key])) return null;
  }
  if (raw.reviewCutoff !== undefined && !text(raw.reviewCutoff)) return null;
  if (raw.rationale !== undefined && !text(raw.rationale)) return null;
  if (raw.baseline !== undefined) {
    if (!isRecord(raw.baseline) || !text(raw.baseline.cite) || !text(raw.baseline.window)) return null;
  }
  if (raw.citations !== undefined && !isRecord(raw.citations)) return null;
  const stringList = (entry: unknown): string[] | null => {
    if (entry === undefined) return [];
    if (!Array.isArray(entry)) return null;
    return entry.every((item) => typeof item === "string") ? (entry as string[]) : null;
  };
  const supportingCardIds = stringList(raw.supportingCardIds);
  if (!supportingCardIds) return null;
  const cardIds = stringList(raw.card_ids);
  if (!cardIds) return null;
  if (raw.missingFacts !== undefined) {
    if (!Array.isArray(raw.missingFacts) || raw.missingFacts.length > 0) return null;
  }
  if (raw.missing_facts !== undefined) {
    if (!Array.isArray(raw.missing_facts) || raw.missing_facts.length > 0) return null;
  }

  let canonical: CanonicalRecommendationDecision | null = null;
  if (canonicalShape) {
    canonical = parsePersistedDecision(raw);
    if (!canonical) return null;
    if (canonical.readiness !== "actionable") return null;
    if (canonical.intervention !== "update_page") return null;
    if (!text(canonical.change) || !matchesClipped(canonical.change, change, 1000)) return null;
    if (!text(canonical.success.measure) || !matchesClipped(canonical.success.measure, measure, 400)) return null;
    if (!canonical.targets.some((entry) =>
      entry.role !== "new_asset" && entry.pageUrl !== null && matchesClipped(entry.pageUrl, target.url, 2000)
    )) return null;
  }

  return {
    schemaVersion: standalone ? MONTHLY_INTERVENTION_SCHEMA_VERSION : RECOMMENDATION_DECISION_SCHEMA_VERSION,
    monthlyInterventionVersion: MONTHLY_INTERVENTION_SCHEMA_VERSION,
    decisionId: canonical?.decisionId ?? (typeof raw.decisionId === "string" ? raw.decisionId : null),
    packetHash: canonical?.packetHash ?? (typeof raw.packetHash === "string" ? raw.packetHash : null),
    canonical,
    disposition: "implement",
    readiness: "actionable",
    change,
    action: typeof raw.action === "string" ? raw.action : change,
    done_when: doneWhen,
    doneWhen: typeof raw.doneWhen === "string" ? raw.doneWhen : doneWhen,
    measure,
    success,
    target,
    targets,
    lane: typeof raw.lane === "string" ? raw.lane : null,
    type: typeof raw.type === "string" ? raw.type : null,
    dimension: typeof raw.dimension === "string" ? raw.dimension : null,
    evidenceClass: typeof raw.evidenceClass === "string" ? raw.evidenceClass : null,
    reviewId: typeof raw.reviewId === "string" ? raw.reviewId : null,
    reviewCutoff: typeof raw.reviewCutoff === "string" ? raw.reviewCutoff : null,
    initiativeKey: typeof raw.initiativeKey === "string" ? raw.initiativeKey : null,
    rationale: typeof raw.rationale === "string" ? raw.rationale : null,
    rationaleClaim: raw.rationaleClaim,
    baseline: isRecord(raw.baseline) ? raw.baseline : null,
    citations: isRecord(raw.citations) ? raw.citations : null,
    supportingCardIds,
    card_ids: cardIds,
    missingFacts: Array.isArray(raw.missingFacts) ? raw.missingFacts : [],
  };
}

/**
 * The brief a person receives when they accept a recommendation.
 *
 * Accepting used to create a task with the opportunity's title and nothing else, so
 * the person had to reconstruct the reason, the target page and the check. The
 * decision already holds those; this turns them into the task plan.
 */
export function taskPlanFromOpportunity(opportunity: {
  title: string;
  summary: string;
  scoreInputs: unknown;
  recommendationDecision?: unknown;
}): Record<string, unknown> {
  if (declaresMonthlyInterventionDecision(opportunity.recommendationDecision)) {
    const monthly = parseMonthlyInterventionDecision(opportunity.recommendationDecision);
    if (!monthly) throw new Error("the stored monthly intervention decision is malformed and cannot become work");
    const canonical = monthly.canonical;
    return {
      kind: "implementation",
      schemaVersion: MONTHLY_INTERVENTION_SCHEMA_VERSION,
      monthlyInterventionVersion: monthly.monthlyInterventionVersion,
      decisionVersion: canonical?.schemaVersion ?? monthly.schemaVersion,
      decisionId: monthly.decisionId,
      packetHash: monthly.packetHash,
      source: MONTHLY_INTERVENTION_SOURCE,
      disposition: monthly.disposition,
      readiness: monthly.readiness,
      lane: monthly.lane,
      type: monthly.type,
      dimension: monthly.dimension,
      evidenceClass: monthly.evidenceClass,
      reviewId: monthly.reviewId,
      reviewCutoff: monthly.reviewCutoff,
      initiativeKey: monthly.initiativeKey,
      ...(canonical
        ? {
            intervention: canonical.intervention,
            question: canonical.question.text,
            premise: canonical.premise,
            needRationale: canonical.question.rationale,
            needBases: canonical.question.bases,
            offerFitRationale: canonical.offerFit.rationale,
            coverage: canonical.coverage,
            assetJustification: canonical.assetJustification,
            investigation: canonical.investigation,
            benefits: canonical.benefits,
            effort: canonical.effort,
            risks: canonical.risks,
            reviews: canonical.reviews,
            uncertainty: canonical.uncertainty,
            contradictions: canonical.contradictions,
          }
        : {}),
      target: { ...monthly.target },
      targetPages: [monthly.target.url],
      targets: monthly.targets
        ? monthly.targets.map((entry) => ({ ...entry }))
        : canonical?.targets ?? null,
      change: monthly.change,
      action: monthly.action,
      done_when: monthly.done_when,
      doneWhen: monthly.doneWhen,
      measure: monthly.measure,
      successMeasure: monthly.measure,
      success: { ...monthly.success },
      rationale: monthly.rationale,
      rationaleClaim: monthly.rationaleClaim,
      baseline: monthly.baseline ? { ...monthly.baseline } : null,
      citations: monthly.citations ? { ...monthly.citations } : null,
      supportingCardIds: [...monthly.supportingCardIds],
      card_ids: [...monthly.card_ids],
      missingFacts: [...monthly.missingFacts],
      need: opportunity.summary,
    };
  }
  const proposal = parseOpportunityProposal(opportunity.recommendationDecision);
  if (proposal) {
    return {
      kind: proposal.kind === "business" ? "investigation" : "implementation",
      lane: proposal.lane,
      proposalKind: proposal.kind,
      readiness: proposal.readiness,
      whyNow: proposal.whyNow,
      target: proposal.target,
      action: proposal.action,
      expectedOutcome: proposal.expectedOutcome,
      effort: proposal.effort,
      confidence: proposal.confidence,
      expiresAt: proposal.expiresAt,
      sources: proposal.sources,
      critique: proposal.critique,
      change: proposal.action,
      targetPages: proposal.target.url ? [proposal.target.url] : [],
      successMeasure: proposal.expectedOutcome,
      need: opportunity.summary,
    };
  }
  const decision = parsePersistedDecision(opportunity.recommendationDecision);
  if (decision) {
    return {
      kind: decision.readiness === "needs_investigation" ? "investigation" : "implementation",
      decisionVersion: decision.schemaVersion,
      decisionId: decision.decisionId,
      packetHash: decision.packetHash,
      readiness: decision.readiness,
      intervention: decision.intervention,
      question: decision.question.text,
      premise: decision.premise,
      needRationale: decision.question.rationale,
      needBases: decision.question.bases,
      offerFitRationale: decision.offerFit.rationale,
      coverage: decision.coverage,
      change: decision.change,
      assetJustification: decision.assetJustification,
      investigation: decision.investigation,
      targets: decision.targets,
      benefits: decision.benefits,
      effort: decision.effort,
      risks: decision.risks,
      reviews: decision.reviews,
      success: decision.success,
      uncertainty: decision.uncertainty,
      contradictions: decision.contradictions,
    };
  }
  const worth = (opportunity.scoreInputs as { worth?: Record<string, unknown> } | null)?.worth ?? {};
  const read = (key: string) => (typeof worth[key] === "string" ? (worth[key] as string) : null);
  const targetPages = Array.isArray(worth.targetPages)
    ? (worth.targetPages as unknown[]).filter((value): value is string => typeof value === "string")
    : [];
  const list = (key: string) =>
    Array.isArray(worth[key]) ? (worth[key] as unknown[]).filter((value): value is string => typeof value === "string") : [];
  return {
    kind: "legacy",
    readiness: read("readiness"),
    intervention: read("intervention"),
    benefitTrack: read("benefitTrack"),
    measurement: read("measurement"),
    need: opportunity.summary,
    needRationale: read("needRationale"),
    needEvidenceUrls: list("needEvidenceUrls"),
    offerFitRationale: read("offerFitRationale"),
    offerFitEvidenceUrls: list("offerFitEvidenceUrls"),
    assessmentModel: read("assessmentModel"),
    existingCoverage: read("coverageSummary"),
    change: read("change"),
    targetPages,
    successMeasure: read("successMeasure"),
    uncertainty: list("uncertainty"),
  };
}

/**
 * Accept one opportunity into human work.
 *
 * The authoritative decision is loaded from the opportunity, not trusted from the
 * caller. A migrated recommendation must be a valid actionable decision or a
 * genuine bounded investigation; legacy-unassessed rows cannot become
 * implementation work. The task and the opportunity transition are written
 * together, with a version precondition that refuses a stale page.
 */
type TaskScope = { projectId: string; siteId: string };

function activeScope({ projectId, siteId }: TaskScope) {
  if (!projectId || !siteId) throw new Error("Task requires project and site scope");
  return { projectId, siteId, site: { projectId, retiredAt: null }, project: { retiredAt: null } };
}

export async function acceptOpportunityIntoTaskInTransaction(
  db: AcceptDb,
  opportunityId: string,
  input: {
    title: string;
    assignedTo: string;
    plan?: unknown;
    agentPreparedById?: string;
    recommendationDecision?: unknown;
    /** The decision version rendered to the person who clicked accept. */
    expectedDecisionId?: string | null;
    /** The project that owns the site the person is acting in. */
    expectedProjectId: string;
    expectedSiteId: string;
  }
): Promise<string> {
  if (!input.expectedProjectId) throw new Error("accepting a recommendation requires its project scope");
  const scope = activeScope({ projectId: input.expectedProjectId, siteId: input.expectedSiteId });
  const opportunity = await db.opportunity.findUnique({
    where: { id: opportunityId, ...scope },
    select: {
      id: true,
      updatedAt: true,
      projectId: true,
      siteId: true,
      status: true,
      type: true,
      title: true,
      summary: true,
      scoreInputs: true,
      recommendationDecision: true,
      recommendationEvidenceId: true,
      recommendationFingerprint: true,
      // CMP-009: the baseline is read from the query this opportunity is about.
      dedupKey: true,
    },
  });
  if (!opportunity) throw new Error("opportunity not found");
  if (opportunity.projectId !== input.expectedProjectId) {
    throw new Error("this opportunity does not belong to the site's project");
  }
  if (opportunity.siteId !== input.expectedSiteId) {
    throw new Error("this opportunity does not belong to the requested site");
  }
  if (!["detected", "parked"].includes(opportunity.status)) {
    throw new Error(`opportunity status "${opportunity.status}" cannot be accepted into a task`);
  }
  if (!input.assignedTo || input.assignedTo.trim() === "") {
    throw new Error("a task requires a human executor (plan decision 3)");
  }

  // A detected page-creation decision cannot be accepted once the latest
  // completed crawl shows its target already exists, or when the crawl cannot
  // prove the target absent. Accepted/history rows never reach this gate.
  if (opportunity.status === "detected" && structuredNewAssetTarget(opportunity.recommendationDecision)) {
    const targetExistence = await loadTargetExistence(db, { projectId: scope.projectId, siteId: scope.siteId });
    const eligibility = targetEligibility(
      { status: opportunity.status, recommendationDecision: opportunity.recommendationDecision },
      targetExistence,
    );
    if (!eligibility.eligible) {
      throw new Error(
        eligibility.reason === "target_exists"
          ? "cannot accept a page-creation recommendation: the target page already exists in the latest completed crawl"
          : "cannot accept a page-creation recommendation: the latest completed crawl cannot prove the target page does not already exist",
      );
    }
  }

  const decision = parsePersistedDecision(opportunity.recommendationDecision);
  const phase3 = parseOpportunityProposal(opportunity.recommendationDecision);
  const monthlyDeclared = declaresMonthlyInterventionDecision(opportunity.recommendationDecision);
  const monthly = monthlyDeclared ? parseMonthlyInterventionDecision(opportunity.recommendationDecision) : null;
  if (monthlyDeclared) {
    const raw = jsonValue(opportunity.recommendationDecision);
    if (!monthly) {
      if (isRecord(raw) && typeof raw.readiness === "string" && raw.readiness !== "actionable") {
        throw new Error(`opportunity readiness "${raw.readiness}" cannot be accepted into implementation work`);
      }
      if (isRecord(raw) && typeof raw.disposition === "string" && raw.disposition !== "implement") {
        throw new Error(`monthly intervention disposition "${raw.disposition}" cannot be accepted into implementation work`);
      }
      throw new Error("the monthly intervention decision is malformed and cannot be accepted");
    }
    if (monthly.canonical) {
      if (MIGRATED_TYPES.has(opportunity.type) && !input.expectedDecisionId) {
        throw new Error("accepting a recommendation requires the decision version shown to the user");
      }
      if (input.expectedDecisionId && input.expectedDecisionId !== monthly.decisionId) {
        throw new Error("the recommendation changed since this page was loaded; review the current decision before accepting");
      }
    } else if (input.expectedDecisionId) {
      throw new Error("the recommendation changed since this page was loaded; review the current decision before accepting");
    }
    if (input.recommendationDecision != null) {
      const supplied = parseMonthlyInterventionDecision(input.recommendationDecision);
      if (
        !supplied ||
        canonicalJson(jsonValue(input.recommendationDecision)) !==
          canonicalJson(jsonValue(opportunity.recommendationDecision))
      ) {
        throw new Error("the recommendation changed since this page was loaded; review the current decision before accepting");
      }
    }
  } else if (phase3) {
    if (phase3.readiness !== "actionable" && phase3.readiness !== "needs_investigation") {
      throw new Error(`opportunity readiness "${phase3.readiness}" cannot be accepted into work`);
    }
  } else if (MIGRATED_TYPES.has(opportunity.type)) {
    if (!decision) {
      throw new Error("this recommendation has not been assessed under the current contract and cannot become work");
    }
    if (!input.expectedDecisionId) {
      throw new Error("accepting a recommendation requires the decision version shown to the user");
    }
    if (input.expectedDecisionId !== decision.decisionId) {
      throw new Error("the recommendation changed since this page was loaded; review the current decision before accepting");
    }
    if (decision.readiness !== "actionable" && decision.readiness !== "needs_investigation") {
      throw new Error(`opportunity readiness "${decision.readiness}" cannot be accepted into work`);
    }
    if (input.recommendationDecision != null) {
      const supplied = parsePersistedDecision(input.recommendationDecision);
      if (!supplied || supplied.decisionId !== decision.decisionId) {
        throw new Error("the recommendation changed since this page was loaded; review the current decision before accepting");
      }
    }
    // A historical decision can still be inspected after its evidence changes.
    // Starting work requires the exact, still-active assessment the owner saw.
    const evidence = opportunity.recommendationEvidenceId
      ? await db.evidenceRecord.findUnique({
          where: { id: opportunity.recommendationEvidenceId, ...scope, kind: "research_finding", supersededById: null },
          select: { dimensions: true },
        })
      : null;
    const dimensions = evidence?.dimensions as Record<string, unknown> | null | undefined;
    if (dimensions?.findingId !== decision.candidateId || !readDecisionArchive(dimensions, {
      projectId: scope.projectId, siteId: scope.siteId, findingId: decision.candidateId, dedupKey: opportunity.dedupKey,
    }, decision)) {
      throw new Error("the recommendation no longer has its active finding archive; review it before accepting");
    }
  } else if (input.recommendationDecision != null) {
    const raw = input.recommendationDecision as { readiness?: unknown } | null;
    if (raw && typeof raw.readiness === "string" && raw.readiness !== "actionable") {
      throw new Error(`opportunity readiness "${raw.readiness}" cannot be accepted into implementation work`);
    }
    const supplied = parsePersistedDecision(input.recommendationDecision);
    if (!supplied) throw new Error("the recommendation decision is malformed and cannot be accepted");
    if (supplied.readiness !== "actionable") {
      throw new Error(`opportunity readiness "${supplied.readiness}" cannot be accepted into implementation work`);
    }
    if (input.expectedDecisionId && supplied.decisionId !== input.expectedDecisionId) {
      throw new Error("the recommendation changed since this page was loaded; review the current decision before accepting");
    }
    if (decision && supplied.decisionId !== decision.decisionId) {
      throw new Error("the recommendation changed since this page was loaded; review the current decision before accepting");
    }
  }

  const plan = decision || phase3 || monthly
    ? taskPlanFromOpportunity(opportunity)
    : ((input.plan ?? undefined) as Record<string, unknown> | undefined);
  const expectedFingerprint = opportunity.recommendationFingerprint ?? null;

  const write = async (tx: Pick<PrismaClient, "task" | "opportunity" | "baseline" | "evidenceRecord" | "site">) => {
    const where = {
      id: opportunityId,
      ...scope,
      updatedAt: opportunity.updatedAt,
      status: opportunity.status,
      recommendationFingerprint: expectedFingerprint,
    };
    const updated = await tx.opportunity.updateMany({
      where,
      data: { status: "accepted", decidedBy: input.assignedTo, decidedAt: new Date() },
    });
    if (updated.count === 0) {
      throw new Error("the recommendation changed while it was being accepted; reload and review it");
    }
    const created = await tx.task.create({
      data: {
        opportunityId,
        title: input.title,
        assignedTo: input.assignedTo,
        status: "todo",
        plan: (plan ?? undefined) as never,
        agentPreparedById: input.agentPreparedById ?? null,
      },
      select: { id: true },
    });

    // CMP-009: snapshot what the work is measured against, in the same transaction. A
    // task that shipped without a baseline could never be measured, and capturing it
    // later would compare against a position the work may already have moved.
    //
    // A client that cannot read the evidence store cannot supply a baseline. That is
    // recorded as `unobserved` with the reason, not skipped: a task with no baseline row
    // at all is indistinguishable from one that was never measured on purpose.
    let baseline: {
      position: number | null;
      competitorDomain: string | null;
      competitorPosition: number | null;
      url: string | null;
      query: string | null;
      impressions: number | null;
      clicks: number | null;
      observedAt: Date | null;
      unobserved: boolean;
      reason: string | null;
      scope: "query" | "page" | null;
    } = {
      position: null,
      competitorDomain: null as string | null,
      competitorPosition: null as number | null,
      url: null as string | null,
      query: null as string | null,
      impressions: null as number | null,
      clicks: null as number | null,
      observedAt: null as Date | null,
      unobserved: true,
      reason: "The acceptance did not have access to the evidence store, so no baseline was captured.",
      scope: null,
    };
    if (typeof tx.evidenceRecord?.findMany === "function" && typeof tx.site?.findFirst === "function") {
      const site = await tx.site.findFirst({
        where: { id: scope.siteId, projectId: scope.projectId, retiredAt: null },
        select: { domain: true },
      });
      if (!site) throw new Error("Active site not found for acceptance");
      baseline = await readBaseline({ evidenceRecord: tx.evidenceRecord } as never, {
        projectId: scope.projectId,
        siteId: scope.siteId,
        dedupKey: opportunity.dedupKey,
        siteDomain: site.domain,
        // readBaseline keeps a query from dedupKey first; the plan's recorded
        // target page is used only when the opportunity names no query.
        pageUrl: taskTarget(plan).pageUrl,
      });
    }
    if (typeof tx.baseline?.create === "function") {
      await tx.baseline.create({
        data: {
          taskId: created.id,
          observedAt: baseline.observedAt ?? new Date(),
          metrics: {
            unobserved: baseline.unobserved,
            reason: baseline.reason,
            query: baseline.query,
            position: baseline.position,
            competitorDomain: baseline.competitorDomain,
            competitorPosition: baseline.competitorPosition,
            url: baseline.url,
            impressions: baseline.impressions,
            clicks: baseline.clicks,
            scope: baseline.scope,
          } as never,
        },
      });
    }

    return created;
  };

  const task = await write(db);
  return task.id;
}

export async function acceptOpportunityIntoTask(
  db: TaskDb,
  opportunityId: string,
  input: Parameters<typeof acceptOpportunityIntoTaskInTransaction>[2],
): Promise<string> {
  if (!db.$transaction) throw new Error("accepting a recommendation requires a transaction-capable database client");
  return db.$transaction((tx) => acceptOpportunityIntoTaskInTransaction(tx, opportunityId, input), {
    isolationLevel: "Serializable",
  });
}

/**
 * The opportunity follows its task's lifecycle.
 *
 * An opportunity whose work shipped is no longer a to-do: it leaves the open
 * list and stays visible as delivered work. Verifying the outcome closes it.
 * Rows in any other state (parked, rejected) are left alone.
 */
export async function syncOpportunityStatus(
  db: TaskDb,
  taskId: string,
  taskStatus: string,
  scope: TaskScope,
): Promise<void> {
  const owner = activeScope(scope);
  const task = await db.task.findUnique({ where: { id: taskId, opportunity: owner }, select: { opportunityId: true } });
  if (!task?.opportunityId) return;
  const move: Record<string, { next: "in_progress" | "delivered" | "closed"; from: Array<"accepted" | "in_progress" | "delivered"> }> = {
    in_progress: { next: "in_progress", from: ["accepted"] },
    delivered: { next: "delivered", from: ["accepted", "in_progress"] },
    verified_outcome: { next: "closed", from: ["accepted", "in_progress", "delivered"] },
  };
  const target = move[taskStatus];
  if (!target) return;
  await db.opportunity.updateMany({
    where: { id: task.opportunityId, ...owner, status: { in: target.from } },
    data: { status: target.next },
  });
}

export type HumanTaskStep = {
  status: "in_progress" | "awaiting_human" | "delivered" | "verified_outcome";
  confirmedBy: string;
  expectedProjectId: string;
  expectedSiteId: string;
  opportunityId: string;
  expectedStatus?: string;
};

export class TaskTransitionError extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}

/** Same boundary for browser confirmations and authenticated connector relays. */
export async function confirmHumanStepInTransaction(
  db: Pick<PrismaClient, "task" | "opportunity">,
  taskId: string,
  input: HumanTaskStep,
): Promise<void> {
  if (!input.confirmedBy || input.confirmedBy.trim() === "") {
    throw new TaskTransitionError("human confirmation requires a name (distinct from agent-prepared artifacts)", 400);
  }
  const scope = activeScope({ projectId: input.expectedProjectId, siteId: input.expectedSiteId });
  const where = { id: taskId, opportunityId: input.opportunityId, opportunity: scope };
  const task = await db.task.findUnique({ where, include: { opportunity: true } });
  if (!task || !input.opportunityId
      || task.opportunity.projectId !== input.expectedProjectId || task.opportunityId !== input.opportunityId
      || task.opportunity.siteId !== input.expectedSiteId) {
    throw new TaskTransitionError("Task does not belong to the requested opportunity/project scope", 404);
  }
  if (input.expectedStatus !== undefined && input.expectedStatus !== task.status) {
    throw new TaskTransitionError("Task changed; refresh before confirming");
  }
  if (task.status === input.status) return;
  const transitions: Record<string, readonly string[]> = {
    todo: ["in_progress"], in_progress: ["awaiting_human", "delivered"],
    awaiting_human: ["in_progress", "delivered"], delivered: ["verified_outcome"], verified_outcome: [],
  };
  if (!transitions[task.status]?.includes(input.status)) {
    throw new TaskTransitionError(`Invalid task transition: ${task.status} → ${input.status}`);
  }
  if (!["accepted", "in_progress", "delivered"].includes(task.opportunity.status)) {
    throw new TaskTransitionError("Task opportunity is not active");
  }
  const updated = await db.task.updateMany({
    where: {
      ...where,
      status: task.status,
      updatedAt: task.updatedAt,
    },
    data: {
      status: input.status,
      humanConfirmedBy: input.confirmedBy.trim(),
      humanConfirmedAt: new Date(),
    },
  });
  if (updated.count !== 1) throw new TaskTransitionError("Task changed while confirming; refresh before retrying");
  const next = input.status === "verified_outcome" ? "closed"
    : input.status === "delivered" ? "delivered" : "in_progress";
  const opportunity = await db.opportunity.updateMany({
    where: {
      id: task.opportunityId,
      ...scope,
      updatedAt: task.opportunity.updatedAt,
      status: task.opportunity.status,
    },
    data: { status: next },
  });
  if (opportunity.count !== 1) throw new TaskTransitionError("Opportunity changed while confirming; refresh before retrying");
}

export async function confirmHumanStep(db: TaskDb, taskId: string, input: HumanTaskStep): Promise<void> {
  if (!db.$transaction) throw new TaskTransitionError("Task confirmation requires a transaction-capable database client", 500);
  await db.$transaction((tx) => confirmHumanStepInTransaction(tx, taskId, input));
}

/**
 * Agent-prepared artifacts land the task in `awaiting_human` (plan decision 3):
 * detection, research and drafting can be agent-driven, but execution and
 * publication stay human-confirmed. The agent identity is recorded on the
 * artifact, distinct from the human confirmation fields.
 */
export async function recordAgentPreparation(
  db: TaskDb,
  taskId: string,
  input: TaskScope & { opportunityId: string; agentId: string; plan: unknown }
): Promise<void> {
  if (!input.agentId || input.agentId.trim() === "") {
    throw new Error("agent-prepared artifacts require an agent identity");
  }
  const where = { id: taskId, opportunityId: input.opportunityId, opportunity: activeScope(input) };
  const task = await db.task.findUnique({ where, select: { status: true, updatedAt: true } });
  if (!task) throw new Error("task not found");
  if (task.status === "delivered" || task.status === "verified_outcome") {
    throw new Error(`cannot attach agent preparation to a ${task.status} task`);
  }
  await db.task.update({
    where: { ...where, status: task.status, updatedAt: task.updatedAt },
    data: {
      status: "awaiting_human",
      agentPreparedById: input.agentId,
      plan: input.plan as never,
    },
  });
}

export async function recordDeliveryOutcome(
  db: Pick<PrismaClient, "outcomeObservation" | "task" | "opportunity"> & { $transaction?: PrismaClient["$transaction"] },
  input: TaskScope & {
    taskId: string;
    baseline: { metrics: Record<string, { value: number; unit: string }>; observedAt: Date };
    after: { metrics: Record<string, { value: number; unit: string }>; observedAt: Date };
    verdict: "verified_win" | "no_effect" | "regression" | "unmeasured" | "pending";
    measuredBy: string;
  }
): Promise<string> {
  if (input.verdict !== "unmeasured" && input.verdict !== "pending") {
    if (!input.baseline?.observedAt || input.baseline.observedAt.getTime() >= input.after.observedAt.getTime()) {
      throw new Error("an outcome requires a pre-delivery baseline (invariant 9: no baseline ⇒ unmeasured)");
    }
  }
  if (!db.$transaction) throw new Error("recording a delivery outcome requires a transaction-capable database client");
  return db.$transaction(async (tx) => {
    const where = { id: input.taskId, opportunity: activeScope(input) };
    const task = await tx.task.findUnique({ where, select: { id: true, status: true, updatedAt: true, opportunityId: true } });
    if (!task) throw new Error("task not found");
    const measured = input.verdict !== "pending";
    if (measured && task.status !== "delivered" && task.status !== "verified_outcome") {
      throw new Error("a measured outcome requires a delivered task");
    }
    const observation = await tx.outcomeObservation.create({
      data: {
        taskId: input.taskId,
        baselineMetrics: input.baseline.metrics as never,
        baselineObservedAt: input.baseline.observedAt,
        afterMetrics: input.after.metrics as never,
        afterObservedAt: input.after.observedAt,
        verdict: input.verdict,
        measuredBy: input.measuredBy,
      },
      select: { id: true },
    });
    if (!measured) return observation.id;
    const nextStatus = input.verdict === "verified_win" ? "verified_outcome"
      : task.status === "verified_outcome" ? "verified_outcome" : "delivered";
    const changed = await tx.task.updateMany({
      where: { ...where, opportunityId: task.opportunityId, status: task.status, updatedAt: task.updatedAt },
      data: { status: nextStatus },
    });
    if (changed.count !== 1) throw new Error("task changed while recording outcome; refresh and retry");
    await syncOpportunityStatus(tx, input.taskId, nextStatus, input);
    return observation.id;
  });
}
