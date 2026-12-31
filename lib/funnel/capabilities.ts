import type { OpportunityType, PrismaClient } from "@prisma/client";
import type { EvidenceRecordKind } from "@prisma/client";
import { EVIDENCE_REGISTRY } from "@/lib/funnel/evidence-registry";

/**
 * Who owns each opportunity capability.
 *
 * ## Why this file exists
 *
 * The board has one table and two producers: the topic map (`phase3:topic-map`, model
 * proposals derived from the demand map) and the detectors (`runDetectors`, arithmetic on
 * stored evidence). Producer eligibility is declared by capability; active detected topic-map
 * types transfer those individual capabilities for a specific project/site.
 *
 * That inference was wrong in the direction that loses work, twice over:
 *
 * 1. **Production.** `refreshFunnelForSite` returned early whenever the project had modelled
 *    clusters, so `runDetectors` never ran. Measured 2026-11-25: all 8 tenants have modelled
 *    clusters, so no detector ran in production for any of them. The topic map emits 5 of the
 *    14 declared types, so 9 capabilities had no producer at all — cannibalisation, striking
 *    distance, winnable rank, AEO presence, structured data, backlink gap, page experience,
 *    user pain point, business fact mismatch.
 * 2. **Retirement.** `retireLegacyOpportunitiesForTopicMap` parked every legacy row regardless
 *    of type, filing 109 rows of capability the topic map cannot express as "superseded by the
 *    topic-map pipeline".
 *
 * Both looked like success. The run reported `opportunities are owned by the topic map`, and
 * the census showed a healthy board, because the missing work was missing rather than failed.
 * The fix is per-capability ownership: a draft transfers only the type it represents, leaving
 * every uncovered capability with its detector.
 *
 * ## The rule
 *
 * Ownership is a property of the **capability**, not of the writer. `detectedBy` records which
 * run wrote a row — there are 23 distinct values in production, most of them one-off analysis
 * and verification scripts — so scoping a state transition by `detectedBy` would strand every
 * row written by a producer that no longer runs. Scoping by the type's declared owner means the
 * current owner can maintain rows its predecessors wrote, and no producer can evict work it does
 * not own.
 *
 * A producer may create rows of, and change the state of rows of, only the capabilities it owns
 * for the project/site. Detector lifecycle sweeps, including canonical-decision suppression,
 * receive the same active owner set as detection.
 */

/** The two producers that write the opportunity board. */
export type CapabilityProducer = "topic-map" | "detectors";

/**
 * The producer of record for each capability.
 *
 * The topic map is eligible to own types its proposal pipeline can express; that set is checked
 * against `opportunityTypesTheTopicMapCanProduce()` by
 * `tests/opportunity-capability-ownership.test.ts`. Active detected drafts transfer those types
 * individually. The detectors own the rest and any map-eligible types not active for a site.
 *
 * Adding a type means adding an owner. A type with no owner is a capability nobody produces,
 * and that is what this table exists to make impossible.
 */
export const CAPABILITY_PRODUCER: Record<OpportunityType, CapabilityProducer> = {
  O1_winnable_rank: "detectors",
  O2_striking_distance: "detectors",
  O3_content_gap: "topic-map",
  O4_aeo_citation_gap: "topic-map",
  O5_aeo_presence_gap: "detectors",
  O6_business_fact_mismatch: "detectors",
  O7_technical_defect: "topic-map",
  O8_structured_data_gap: "detectors",
  O9_backlink_gap: "detectors",
  O10_cannibalization: "detectors",
  O11_freshness_decay: "topic-map",
  O12_page_experience: "detectors",
  O13_user_pain_point: "detectors",
  O14_offer_positioning_gap: "topic-map",
};

/** Every declared capability. Derived, so a new enum member cannot be silently unowned. */
export const ALL_CAPABILITIES = Object.keys(CAPABILITY_PRODUCER) as OpportunityType[];

/**
 * Evidence required by a detector capability whose collection is not yet wired.
 * This is metadata for honest reporting only; it does not enable the detector.
 */
const CAPABILITY_EVIDENCE_REQUIREMENTS: Partial<Record<OpportunityType, EvidenceRecordKind[]>> = {
  O12_page_experience: ["vitals"],
};

export type CapabilityEvidenceGap = {
  type: OpportunityType;
  kind: EvidenceRecordKind;
  status: "declared_no_producer";
  reason: string;
};

export function capabilityEvidenceGaps(): CapabilityEvidenceGap[] {
  return Object.entries(CAPABILITY_EVIDENCE_REQUIREMENTS).flatMap(([type, kinds]) =>
    (kinds ?? []).flatMap((kind) => {
      const spec = EVIDENCE_REGISTRY[kind];
      if (spec.producers.length > 0) return [];
      return [{
        type: type as OpportunityType,
        kind,
        status: "declared_no_producer" as const,
        reason: spec.reason ?? "Evidence kind has no declared producer",
      }];
    })
  );
}

/** Split detector-eligible capabilities from the ones this run reports disabled. */
export function detectorCapabilityStatus(
  topicMapTypes: readonly OpportunityType[],
  disabled: readonly { type: OpportunityType }[],
  evidenceGaps: readonly CapabilityEvidenceGap[] = capabilityEvidenceGaps()
): {
  eligible: OpportunityType[];
  enabled: OpportunityType[];
  disabled: OpportunityType[];
  declaredNoProducer: CapabilityEvidenceGap[];
} {
  const eligible = detectorTypes(topicMapTypes);
  const disabledSet = new Set(disabled.map((entry) => entry.type));
  return {
    eligible,
    enabled: eligible.filter((type) => !disabledSet.has(type)),
    disabled: eligible.filter((type) => disabledSet.has(type)),
    declaredNoProducer: evidenceGaps.filter((gap) => eligible.includes(gap.type)),
  };
}

/** The types one producer owns. */
export function capabilitiesOwnedBy(producer: CapabilityProducer): OpportunityType[] {
  return ALL_CAPABILITIES.filter((type) => CAPABILITY_PRODUCER[type] === producer);
}

export function detectorTypes(topicMapTypes: readonly OpportunityType[] = []) {
  const declaredTopicMapTypes = new Set(capabilitiesOwnedBy("topic-map"));
  const topicMapOwned = new Set(topicMapTypes.filter((type) => declaredTopicMapTypes.has(type)));
  return ALL_CAPABILITIES.filter((type) => !topicMapOwned.has(type));
}

/**
 * Active detected draft types transfer ownership capability-by-capability.
 * Intersect with declared topic-map capabilities so malformed or future rows
 * cannot grant ownership of a type the producer does not own.
 */
export async function activeTopicMapTypes(
  db: Pick<PrismaClient, "opportunity">,
  projectId: string,
  siteId: string
): Promise<OpportunityType[]> {
  const topicMapTypes = new Set(capabilitiesOwnedBy("topic-map"));
  const rows = await db.opportunity.findMany({
    where: {
      projectId,
      siteId,
      detectedBy: "phase3:topic-map",
      status: "detected",
      type: { in: [...topicMapTypes] },
    },
    select: { type: true },
    distinct: ["type"],
  });
  return [...new Set(rows.map((row) => row.type).filter((type) => topicMapTypes.has(type)))];
}

/** Grouping depends on the share of crawled pages affected by a defect. */
export async function detectorCoverage(db: Pick<PrismaClient, "crawl">, siteId: string) {
  const crawl = await db.crawl.findFirst({
    where: { siteId, status: "COMPLETED" },
    orderBy: { finishedAt: "desc" },
    select: { pagesFound: true },
  });
  return crawl?.pagesFound ? { crawledPages: crawl.pagesFound } : {};
}
