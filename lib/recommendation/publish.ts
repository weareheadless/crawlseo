import type { PrismaClient } from "@prisma/client";

import { detectorScope, upsertOpportunity, type OpportunityDb } from "@/lib/funnel/opportunity";
import { readDecisionArchive, type RecommendationDecision } from "@/lib/recommendation/contracts";
import { projectDecision } from "@/lib/recommendation/projection";

/**
 * Publish one validated decision into the existing opportunity read model.
 *
 * This is projection, not another decision. It never changes readiness,
 * intervention, targets, benefits or uncertainty. Rejected and no-action outcomes
 * park an existing detected row instead of leaving an old premise visible.
 */

export type PublishDb = OpportunityDb & Pick<PrismaClient, "evidenceRecord">;

export {
  decisionOpportunityType,
  decisionTargetPages,
  scoreInputsFromDecision,
  type OpportunityProjection,
} from "@/lib/recommendation/projection";

export async function publishDecision(
  db: PublishDb,
  input: {
    projectId: string;
    siteId: string;
    decision: RecommendationDecision;
    findingType: string;
    evidenceId: string;
    /** The evidence record this decision supersedes, when it is a reassessment. */
    previousEvidenceId?: string | null;
  }
): Promise<{ published: boolean; opportunityId: string | null }> {
  const { decision } = input;
  const scope = detectorScope(input);
  const evidenceScope = {
    projectId: input.projectId, siteId: input.siteId, kind: "research_finding" as const,
    site: { projectId: input.projectId, retiredAt: null }, project: { retiredAt: null },
  };
  const record = await db.evidenceRecord.findUnique({
    where: { id: input.evidenceId, ...evidenceScope, supersededById: null },
    select: { dimensions: true },
  });
  const dimensions = (record?.dimensions ?? null) as Record<string, unknown> | null;
  const archive = readDecisionArchive(dimensions, {
    projectId: input.projectId, siteId: input.siteId, findingId: decision.candidateId, dedupKey: decision.dedupKey,
  }, decision);
  if (!archive || dimensions?.findingId !== decision.candidateId || archive.packet.candidate.findingType !== input.findingType) {
    throw new Error("decision requires its active, site-owned finding archive");
  }
  const evidenceIds = [input.evidenceId];
  if (input.previousEvidenceId && input.previousEvidenceId !== input.evidenceId) {
    const previous = await db.evidenceRecord.findUnique({
      where: { id: input.previousEvidenceId, ...evidenceScope, supersededById: input.evidenceId },
      select: { dimensions: true },
    });
    if ((previous?.dimensions as { findingId?: unknown } | null)?.findingId !== decision.candidateId) {
      throw new Error("previous evidence is not the superseded finding for this site");
    }
    evidenceIds.push(input.previousEvidenceId);
  }
  const linked = await db.evidenceEdge.findMany({
    where: { fromType: "evidence_record", fromId: { in: evidenceIds }, toType: "opportunity", relation: "supporting" },
    select: { toId: true },
  });
  const projection = projectDecision({
    decision,
    findingType: input.findingType,
    projectId: input.projectId,
    evidenceId: input.evidenceId,
    // publishDecision always supplies the why evidence and no how evidence; an
    // existing opportunity keeps a previously attached how leg in upsertOpportunity.
    evidenceCompleteness: "why",
  });
  const fingerprint = projection.recommendationFingerprint;

  if (decision.readiness === "rejected" || decision.readiness === "no_action") {
    const existing = await db.opportunity.findUnique({
      where: {
        projectId_siteId_dedupKey: { projectId: input.projectId, siteId: input.siteId, dedupKey: decision.dedupKey },
        detectedBy: scope.detectedBy,
      },
      select: { id: true, status: true },
    });
    // Legacy rows may have been created under an older dedup key. The evidence edge
    // still identifies the opportunity this finding produced.
    const ids = new Set<string>(linked.map((edge) => edge.toId));
    if (existing) ids.add(existing.id);
    for (const id of ids) {
      const row = await db.opportunity.findUnique({ where: { id, ...scope }, select: { id: true, status: true } });
      if (!row) continue;
      const decisionFields = {
        recommendationDecision: decision as never,
        recommendationVersion: decision.schemaVersion,
        recommendationFingerprint: fingerprint,
        recommendationEvidenceId: input.evidenceId,
      };
      if (row.status === "detected") {
        await db.opportunity.update({
          where: { id: row.id, ...scope, status: "detected" },
          data: {
            ...decisionFields,
            decidedBy: "recommendation-producer",
            decidedAt: new Date(),
            status: "parked",
            parkReason: `decision_${decision.readiness}`,
          },
        });
      } else if (row.status === "accepted" || row.status === "in_progress") {
        // The accepted task keeps its immutable snapshot. The opportunity still
        // records the new rejected/no-action assessment so the page can show that
        // the premise changed instead of hiding it behind a stale decision.
        await db.opportunity.update({
          where: { id: row.id, ...scope, status: row.status },
          data: decisionFields,
        });
      }
    }
    return { published: false, opportunityId: existing?.id ?? null };
  }

  // A legacy row for this finding may have a different dedup key. Once the finding
  // has a canonical actionable decision, the unassessed legacy placeholder must not
  // remain as a second recommendation.
  for (const edge of linked) {
    const row = await db.opportunity.findUnique({ where: { id: edge.toId, ...scope }, select: { id: true, dedupKey: true, status: true } });
    if (!row || row.status !== "detected" || row.dedupKey === decision.dedupKey) continue;
    await db.opportunity.update({
      where: { id: row.id, ...scope, status: "detected" },
      data: {
        status: "parked",
        parkReason: "superseded_by_decision",
        decidedBy: "recommendation-producer",
        decidedAt: new Date(),
      },
    });
  }

  const result = await upsertOpportunity(db, {
    ...projection,
    siteId: input.siteId,
    detectedBy: "recommendation-producer",
    whyEvidenceIds: [input.evidenceId],
    howEvidenceIds: [],
  });
  return { published: !result.unchanged, opportunityId: result.id };
}
