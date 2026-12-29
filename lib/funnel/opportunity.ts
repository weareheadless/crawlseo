import { type EvidenceLeg, type OpportunityDimension, type OpportunityStatus, type OpportunityType, type Prisma, type PrismaClient } from "@prisma/client";

import { addEdge, type EdgeDb } from "@/lib/funnel/edges";
import { computeScore, type ScoreInputs } from "@/lib/funnel/scoring";
import { ASSESSMENT_VERSION } from "@/lib/funnel/scoring";

/**
 * Opportunity store.
 *
 * Invariants enforced here:
 *  - an opportunity requires at least one supporting evidence edge;
 *  - dedup by (projectId, siteId, dedupKey): the same keyword+URL across detectors is
 *    one opportunity — edges merge, no duplicates;
 *  - score components are stored, declared, recomputable;
 *  - acceptance/parking/rejection is a human decision, recorded;
 *  - hysteresis: below-threshold detected opportunities park, they do not
 *    flicker or disappear.
 */

export type OpportunityDb = EdgeDb & Pick<PrismaClient, "opportunity">;

// These producers own their own refresh and retirement, even for overlapping types.
const INDEPENDENT_PRODUCERS = ["phase3:topic-map", "phase5:weekly", "monthly-review", "outcome-review"];

export function detectorScope({ projectId, siteId }: { projectId: string; siteId: string }) {
  if (!projectId || !siteId) throw new Error("Detector updates require a project and site");
  return { projectId, siteId, detectedBy: { notIn: INDEPENDENT_PRODUCERS } };
}

export type UpsertOpportunityInput = {
  projectId: string;
  siteId: string;
  type: OpportunityType;
  dimension: OpportunityDimension;
  title: string;
  summary: string;
  dedupKey: string;
  detectedBy: string;
  clusterId?: string | null;
  scoreInputs: Omit<ScoreInputs, "evidenceCompleteness">;
  /** evidence record ids on the why leg (business/knowledge) */
  whyEvidenceIds: string[];
  /** evidence record ids on the how leg (search/technical) */
  howEvidenceIds: string[];
  /** The complete validated decision, when this candidate came from the canonical producer. */
  recommendationDecision?: unknown;
  recommendationVersion?: string | null;
  recommendationFingerprint?: string | null;
  recommendationEvidenceId?: string | null;
};

const TYPE_DIMENSION: Record<OpportunityType, OpportunityDimension> = {
  O1_winnable_rank: "seo",
  O2_striking_distance: "seo",
  O3_content_gap: "content",
  O4_aeo_citation_gap: "aeo",
  O5_aeo_presence_gap: "aeo",
  O6_business_fact_mismatch: "technical",
  O7_technical_defect: "technical",
  O8_structured_data_gap: "technical",
  O9_backlink_gap: "seo",
  O10_cannibalization: "seo",
  O11_freshness_decay: "seo",
  O12_page_experience: "technical",
  O13_user_pain_point: "content",
  O14_offer_positioning_gap: "content",
};

export function completenessLeg(whyCount: number, howCount: number): EvidenceLeg {
  if (whyCount > 0 && howCount > 0) return "both";
  if (whyCount > 0) return "why";
  if (howCount > 0) return "how";
  return "none";
}

export async function upsertOpportunity(
  db: OpportunityDb,
  input: UpsertOpportunityInput
): Promise<{ id: string; status: OpportunityStatus; created: boolean; unchanged?: boolean }> {
  if (!input.siteId || !input.projectId) throw new Error("Opportunity writes require a project and site");
  if (!input.whyEvidenceIds.length && !input.howEvidenceIds.length) {
    throw new Error(`opportunity ${input.dedupKey} has no supporting evidence (invariant: no orphan opportunities)`);
  }
  if (input.dimension !== TYPE_DIMENSION[input.type]) {
    throw new Error(`opportunity type ${input.type} has fixed dimension ${TYPE_DIMENSION[input.type]}`);
  }

  const existing = await db.opportunity.findUnique({
    where: {
      projectId_siteId_dedupKey: {
        projectId: input.projectId,
        siteId: input.siteId,
        dedupKey: input.dedupKey,
      },
    },
    select: { id: true, status: true, parkReason: true, detectedBy: true, updatedAt: true, evidenceCompleteness: true },
  });
  const independent = INDEPENDENT_PRODUCERS.includes(input.detectedBy);
  const wasReplaced = existing?.status === "parked" &&
    (existing.parkReason === "superseded" || existing.parkReason === "superseded by the topic-map pipeline");
  if (existing) {
    const otherProducer = (independent || INDEPENDENT_PRODUCERS.includes(existing.detectedBy)) &&
      existing.detectedBy !== input.detectedBy;
    const systemPark = existing.status === "parked" &&
      (wasReplaced || RESTORABLE_PARK_REASONS.some((reason) => reason === existing.parkReason));
    if (otherProducer || (existing.status !== "detected" && !systemPark)) {
      return { id: existing.id, status: existing.status, created: false, unchanged: true };
    }
  }

  // A refresh re-detects one leg and knows nothing about the other: the detectors
  // pass `howEvidenceIds: []` because the how leg is attached later by the join
  // runner. Recomputing from the detector's input alone demoted every joined
  // opportunity back to why-only on the next research pass — 23 of them in one
  // refresh, with their join edges still in the graph. A leg, once attached, is
  // only removed deliberately, never by a refresh that did not look at it.
  const heldLeg = independent ? null : existing?.evidenceCompleteness;
  const heldWhy = heldLeg === "both" || heldLeg === "why" ? 1 : 0;
  const heldHow = heldLeg === "both" || heldLeg === "how" ? 1 : 0;
  const leg = completenessLeg(
    Math.max(input.whyEvidenceIds.length, heldWhy),
    Math.max(input.howEvidenceIds.length, heldHow)
  );
  const { scoreValue, inputs, evidenceClass } = computeScore({ ...input.scoreInputs, evidenceCompleteness: leg });

  const record = existing
    ? await db.opportunity.update({
        where: {
          id: existing.id, projectId: input.projectId, siteId: input.siteId,
          status: existing.status, detectedBy: existing.detectedBy, updatedAt: existing.updatedAt,
        },
        data: {
          ...(wasReplaced ? { status: "detected", parkReason: null, decidedBy: null, decidedAt: null } : {}),
          title: input.title,
          summary: input.summary,
          clusterId: input.clusterId ?? undefined,
          scoreValue,
          // The board's first sort key, written with the score it describes.
          evidenceClass,
          scoreInputs: inputs as unknown as Prisma.InputJsonValue,
          evidenceCompleteness: leg,
          assessmentVersion: ASSESSMENT_VERSION,
          ...(input.recommendationDecision !== undefined
            ? {
                recommendationDecision: input.recommendationDecision as Prisma.InputJsonValue,
                recommendationVersion: input.recommendationVersion ?? null,
                recommendationFingerprint: input.recommendationFingerprint ?? null,
                recommendationEvidenceId: input.recommendationEvidenceId ?? null,
              }
            : {}),
          lastScoredAt: new Date(),
        },
        select: { id: true, status: true },
      })
    : await db.opportunity.create({
        data: {
          projectId: input.projectId,
          siteId: input.siteId,
          type: input.type,
          dimension: TYPE_DIMENSION[input.type],
          title: input.title,
          summary: input.summary,
          dedupKey: input.dedupKey,
          clusterId: input.clusterId ?? null,
          scoreValue,
          // The board's first sort key, written with the score it describes.
          evidenceClass,
          scoreInputs: inputs as unknown as Prisma.InputJsonValue,
          evidenceCompleteness: leg,
          assessmentVersion: ASSESSMENT_VERSION,
          ...(input.recommendationDecision !== undefined
            ? {
                recommendationDecision: input.recommendationDecision as Prisma.InputJsonValue,
                recommendationVersion: input.recommendationVersion ?? null,
                recommendationFingerprint: input.recommendationFingerprint ?? null,
                recommendationEvidenceId: input.recommendationEvidenceId ?? null,
              }
            : {}),
          detectedBy: input.detectedBy,
          lastScoredAt: new Date(),
        },
        select: { id: true, status: true },
      });

  for (const evidenceId of input.whyEvidenceIds) {
    await addEdge(db, {
      fromType: "evidence_record",
      fromId: evidenceId,
      toType: "opportunity",
      toId: record.id,
      relation: "supporting",
      createdBy: input.detectedBy,
    });
  }
  for (const evidenceId of input.howEvidenceIds) {
    await addEdge(db, {
      fromType: "evidence_record",
      fromId: evidenceId,
      toType: "opportunity",
      toId: record.id,
      relation: "supporting",
      createdBy: input.detectedBy,
    });
  }

  return { id: record.id, status: record.status, created: !existing };
}

/** Parks the system applied. A human park uses its own reason and is left alone. */
/**
 * Reasons the system parks work without a person deciding anything.
 *
 * - `score_below_threshold` — hysteresis.
 * - `cap` — the open-opportunity overflow.
 * - `hygiene_only` — a technical defect whose affected pages carry no measured
 *   demand. It is a health line, not an opportunity, and it is visible on the crawl
 *   page. Parked rather than dropped so that the day those pages gain impressions or
 *   a cluster starts working them, the defect returns on its own.
 */
export const SYSTEM_PARK_REASONS = ["score_below_threshold", "cap", "hygiene_only"] as const;
/** `superseded` is not restorable: the detector no longer emits the key. */
const RESTORABLE_PARK_REASONS = [...SYSTEM_PARK_REASONS];

/**
 * Hysteresis: park detected opportunities that fall below their threshold, and
 * restore ones whose score recovered.
 *
 * Without the restore half, a row parked at score 1 stays parked after the
 * evidence improves — which is how 5 opportunities with scores 27–43 sat on the
 * board as "below threshold".
 */
export async function applyHysteresis(
  db: OpportunityDb,
  opts: {
    projectId: string;
    siteId: string;
    threshold: number;
    detectedBy: string;
    /**
     * The capabilities this run owns, and therefore the only rows it may park or restore.
     *
     * Both legs used to sweep every `detected` row in the project and use `detectedBy` only to
     * label the park. That made any producer able to evict — and to unpark — another
     * producer's work, which is how a capability disappears while every run reports success.
     * Ownership is by type, not by writer: `detectedBy` has 23 distinct values in production,
     * most of them one-off analysis scripts that will never run again, so scoping by writer
     * would strand the rows they left behind.
     */
    ownedTypes: OpportunityType[];
  }
): Promise<string[]> {
  const owned = { ...detectorScope(opts), type: { in: opts.ownedTypes } };
  const drifting = await db.opportunity.findMany({
    where: {
      ...owned,
      status: "detected",
      scoreValue: { lt: opts.threshold },
    },
    select: { id: true, updatedAt: true, scoreInputs: true, recommendationDecision: true },
  });
  // The compatibility index must not hide a classified recommendation. A supported
  // need with unquantified impact, an investigation or a backlog row is not a
  // low-score hypothesis; the score is only a legacy ordering device.
  const actionable = drifting.filter((row) => {
    if (row.recommendationDecision != null) return true;
    const worth = (row.scoreInputs as { worth?: { readiness?: unknown } } | null)?.worth;
    return (
      worth?.readiness === "actionable" ||
      worth?.readiness === "needs_investigation" ||
      worth?.readiness === "research_backlog" ||
      worth?.readiness === "no_action"
    );
  });
  const parked = drifting.filter((row) => !actionable.includes(row));
  for (const row of parked) {
    await db.opportunity.update({
      where: { id: row.id, ...owned, status: "detected", updatedAt: row.updatedAt },
      data: { status: "parked", parkReason: "score_below_threshold", decidedBy: opts.detectedBy, decidedAt: new Date() },
    });
  }
  const recoverable = {
    ...owned, status: "parked" as const,
    parkReason: { in: RESTORABLE_PARK_REASONS },
    scoreValue: { gte: opts.threshold },
  };
  const recovered = await db.opportunity.findMany({
    where: recoverable,
    select: { id: true },
  });
  if (recovered.length > 0) {
    await db.opportunity.updateMany({
      where: { ...recoverable, id: { in: recovered.map((row) => row.id) } },
      data: { status: "detected", parkReason: null, decidedBy: null, decidedAt: null },
    });
  }
  return [...parked.map((row) => row.id), ...recovered.map((row) => row.id)];
}

export type HumanDecision = "parked" | "rejected";

/** Acceptance belongs to the task gate; closure belongs to verified task work. */
export async function decideOpportunity(
  db: Pick<OpportunityDb, "opportunity">,
  id: string,
  decision: HumanDecision,
  decidedBy: string,
  reason: string | undefined,
  scope: { projectId: string; siteId: string; expectedUpdatedAt: Date },
): Promise<void> {
  if (!["parked", "rejected"].includes(decision) || !decidedBy.trim() || !scope.projectId) {
    throw new Error("Invalid scoped human opportunity decision");
  }
  const updated = await db.opportunity.updateMany({
    where: { id, projectId: scope.projectId, siteId: scope.siteId, updatedAt: scope.expectedUpdatedAt, status: { in: ["detected", "parked"] } },
    data: { status: decision, decidedBy, decidedAt: new Date(), parkReason: reason ?? null },
  });
  if (updated.count !== 1) throw new Error("Opportunity changed or does not belong to this project; refresh before deciding");
}
