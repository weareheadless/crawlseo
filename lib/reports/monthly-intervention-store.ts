import { isDeepStrictEqual } from "node:util";

/**
 * Persistence of monthly-review interventions as ordinary opportunity cards.
 *
 * A review's `implement` interventions are executable page work: each one is
 * materialised as a normal detected `Opportunity` so the existing board, work
 * brief, acceptance and outcome loop read it without a second contract. Only
 * explicit fields from the validated intervention are written — the title,
 * type, dimension, evidence class, change, done-when, measure, cited rationale
 * and dated baseline. Nothing is scored and no semantic field is inferred:
 * `scoreValue` stays null.
 *
 * `investigate` and `monitor` stay review-only: they never create a card and
 * never change another card's status.
 *
 * Identity is deterministic per project, site, explicit page (locale and query
 * preserved, fragment ignored) and opportunity type. A re-run updates the same
 * detected row instead of duplicating it. A row that is accepted, decided or
 * already executed is never overwritten. Detected source cards named as
 * supporting evidence by an active implement intervention are parked with a
 * traceable reason; every other card is left untouched.
 */
import { Prisma } from "@prisma/client";
import type {
  EvidenceClass,
  OpportunityDimension,
  OpportunityType,
  PrismaClient,
} from "@prisma/client";

import { fallbackLane } from "@/lib/funnel/proposal";
import { pageIdentity } from "@/lib/opportunities/page-identity";
import type {
  InterventionClaim,
  InterventionBaseline,
  MonthlyIntervention,
} from "@/lib/reports/monthly-interventions";

/** The writer and source markers stored on cards created by this module. */
export const MONTHLY_INTERVENTION_SOURCE = "monthly-review";
export const MONTHLY_INTERVENTION_DETECTED_BY = "monthly-review";
export const MONTHLY_INTERVENTION_SCHEMA_VERSION = "monthly-intervention/1";

export type MonthlyInterventionStoreDb = Pick<PrismaClient, "opportunity"> &
  Partial<Pick<PrismaClient, "site">>;

export type InterventionWriteOutcome = "created" | "updated" | "unchanged" | "skipped";

export type InterventionWriteItem = {
  interventionKey: string;
  targetPage: string;
  dedupKey: string;
  opportunityId: string;
  outcome: InterventionWriteOutcome;
};

export type InterventionWriteResult = {
  created: number;
  updated: number;
  unchanged: number;
  /** An existing decided/executed row with the same identity was left alone. */
  skipped: number;
  /** Detected supporting source cards parked as superseded by an implement card. */
  parked: number;
  /** Interventions that stay in the stored review only (investigate/monitor). */
  reviewOnly: number;
  items: InterventionWriteItem[];
};

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * The comparison key of an explicit target page: shared page identity folds a
 * fragment, trailing slash, percent-encoding differences and Unicode NFC;
 * locale, case and query parameters stay distinct.
 */
export function monthlyInterventionPageKey(targetPage: string): string {
  return pageIdentity(targetPage);
}

function orderKey(initiativeKey: string, type: string, targetPage: string): string {
  return `${initiativeKey}\u0000${type}\u0000${monthlyInterventionPageKey(targetPage)}`;
}

/**
 * The analyst's own order of its implement interventions, read from the stored
 * review document: `initiative_key + type + target page` → position. The board
 * lists interventions in this order; every other reader of the plan (platform
 * list, editor queue) orders a monthly card by the same position so the two
 * cannot disagree.
 */
export function monthlyInterventionOrder(document: unknown): Map<string, number> {
  const order = new Map<string, number>();
  const record = document && typeof document === "object" ? (document as Record<string, unknown>) : null;
  const interventions = Array.isArray(record?.interventions) ? record.interventions : [];
  interventions.forEach((entry, index) => {
    if (!entry || typeof entry !== "object") return;
    const item = entry as Record<string, unknown>;
    if (item.disposition !== "implement") return;
    if (typeof item.initiative_key !== "string" || typeof item.type !== "string") return;
    if (typeof item.target_page !== "string") return;
    const key = orderKey(item.initiative_key, item.type, item.target_page);
    if (!order.has(key)) order.set(key, index);
  });
  return order;
}

/**
 * The position of a persisted monthly card in `monthlyInterventionOrder`, or
 * null for any card the monthly review did not write (weekly detector cards).
 */
export function monthlyCardPosition(
  order: Map<string, number>,
  card: { type?: unknown; recommendationDecision?: unknown },
  fallbackInitiativeKey: string,
): number | null {
  const decision =
    card.recommendationDecision && typeof card.recommendationDecision === "object"
      ? (card.recommendationDecision as Record<string, unknown>)
      : null;
  if (!decision || decision.schemaVersion !== MONTHLY_INTERVENTION_SCHEMA_VERSION) return null;
  if (decision.disposition !== "implement") return null;
  const target = decision.target && typeof decision.target === "object" ? (decision.target as Record<string, unknown>) : null;
  const url = typeof target?.url === "string" ? target.url : null;
  const type = typeof decision.type === "string" ? decision.type : typeof card.type === "string" ? card.type : null;
  const initiativeKey = typeof decision.initiativeKey === "string" ? decision.initiativeKey : fallbackInitiativeKey;
  if (!url || !type) return null;
  return order.get(orderKey(initiativeKey, type, url)) ?? null;
}

/**
 * The same target's path+query spelling for resolving a stored URL. This keeps
 * the stored path's original percent/Unicode spelling; only fragment and
 * trailing slash are folded, so writing a card does not rewrite the page URL.
 */
function resolvedTargetPath(targetPage: string): string {
  const trimmed = targetPage.trim();
  if (!trimmed) return "";
  let value = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      value = `${parsed.pathname}${parsed.search}`;
    } catch {
      return "";
    }
  }
  const withoutFragment = value.replace(/#.*$/, "");
  const queryIndex = withoutFragment.indexOf("?");
  const pathPart = queryIndex >= 0 ? withoutFragment.slice(0, queryIndex) : withoutFragment;
  const search = queryIndex >= 0 ? withoutFragment.slice(queryIndex) : "";
  if (!pathPart) return "";
  const withLeadingSlash = pathPart.startsWith("/") ? pathPart : `/${pathPart}`;
  const pathname = withLeadingSlash.replace(/\/+$/, "") || "/";
  return `${pathname}${search}`;
}

/** Stable identity: project, site, explicit page (no fragment) and type. */
export function monthlyInterventionDedupKey(input: {
  projectId: string;
  siteId: string;
  targetPage: string;
  type: string;
}): string {
  return `monthly:${input.projectId}:${input.siteId}:${monthlyInterventionPageKey(input.targetPage)}:${input.type}`;
}

/** Resolve an explicit own-site path against the site's domain. */
export function monthlyInterventionTargetUrl(targetPage: string, siteDomain: string): string | null {
  const pageKey = resolvedTargetPath(targetPage);
  if (!pageKey.startsWith("/")) return null;
  const domain = siteDomain.trim();
  if (!domain) return null;
  try {
    const parsed = new URL(/^https?:\/\//i.test(domain) ? domain : `https://${domain.replace(/^\/+/, "")}`);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return `${parsed.origin}${pageKey}`;
  } catch {
    return null;
  }
}

function packSiteDomain(pack: unknown): string | null {
  if (!isRecord(pack) || !isRecord(pack.site)) return null;
  return nonEmpty(pack.site.domain) ? pack.site.domain.trim() : null;
}

async function resolveSiteDomain(
  db: MonthlyInterventionStoreDb,
  siteId: string,
  pack: unknown,
): Promise<string | null> {
  const reader = db.site;
  if (reader?.findUnique) {
    const site = await reader.findUnique({
      where: { id: siteId },
      select: { domain: true },
    });
    if (nonEmpty(site?.domain)) return site.domain.trim();
  } else if (reader?.findFirst) {
    const site = await reader.findFirst({
      where: { id: siteId },
      select: { domain: true },
    });
    if (nonEmpty(site?.domain)) return site.domain.trim();
  }
  return packSiteDomain(pack);
}

/**
 * The decision JSON for an implement intervention. It is readable by
 * `decisionView`, `opportunityAnchor`, the board, the acceptance gate and the
 * outcome helpers: `change`, `success.measure`, `targets[].pageUrl`, `target`,
 * `rationale` and `disposition`, plus the review citations, done-when and
 * supporting card ids. Every value is an explicit field of the validated
 * intervention; nothing is inferred and no score is written.
 */
export function buildMonthlyInterventionDecision(input: {
  intervention: MonthlyIntervention;
  targetUrl: string;
  reviewId: string;
  reviewCutoff?: Date | string | null;
  initiativeKey: string;
}): Record<string, unknown> {
  const { intervention, targetUrl } = input;
  const change = intervention.change ?? "";
  const rationale: InterventionClaim = intervention.rationale;
  const baseline: InterventionBaseline = intervention.baseline;
  const cutoff =
    input.reviewCutoff instanceof Date
      ? input.reviewCutoff.toISOString()
      : typeof input.reviewCutoff === "string"
        ? input.reviewCutoff
        : null;
  const dimension = intervention.dimension ?? "";
  const supportingCardIds = [...intervention.card_ids];

  return {
    schemaVersion: MONTHLY_INTERVENTION_SCHEMA_VERSION,
    source: MONTHLY_INTERVENTION_SOURCE,
    reviewId: input.reviewId,
    ...(cutoff ? { reviewCutoff: cutoff } : {}),
    initiativeKey: input.initiativeKey,
    disposition: "implement",
    ...(intervention.segment_key
      ? { segmentKey: intervention.segment_key, segment_key: intervention.segment_key }
      : {}),
    ...(intervention.sb7_element
      ? { sb7Element: intervention.sb7_element, sb7_element: intervention.sb7_element }
      : {}),
    ...(intervention.target_check ? { targetCheck: intervention.target_check } : {}),
    readiness: "actionable",
    lane: fallbackLane(dimension),
    ...(intervention.type ? { type: intervention.type } : {}),
    ...(intervention.dimension ? { dimension: intervention.dimension } : {}),
    ...(intervention.evidence_class ? { evidenceClass: intervention.evidence_class } : {}),
    change,
    action: change,
    doneWhen: intervention.done_when,
    done_when: intervention.done_when,
    rationale: rationale.statement,
    rationaleClaim: {
      statement: rationale.statement,
      cite: rationale.cite,
      value: rationale.value,
    },
    success: { measure: intervention.measure },
    measure: intervention.measure,
    baseline: {
      cite: baseline.cite,
      value: baseline.value,
      window: baseline.window,
    },
    citations: {
      rationale: {
        statement: rationale.statement,
        cite: rationale.cite,
        value: rationale.value,
      },
      baseline: {
        cite: baseline.cite,
        value: baseline.value,
        window: baseline.window,
      },
    },
    targets: [
      {
        pageId: null,
        pageUrl: targetUrl,
        sectionId: null,
        role: "update",
        rationale: rationale.statement,
      },
    ],
    target: { url: targetUrl, newAsset: false, section: null },
    supportingCardIds,
    card_ids: [...supportingCardIds],
    missing_facts: [...intervention.missing_facts],
    ...(intervention.missing_facts.length === 0 ? { missingFacts: [] } : {}),
  };
}

function interventionScoreInputs(intervention: MonthlyIntervention, targetUrl: string) {
  return {
    worth: {
      targetPages: [targetUrl],
      change: intervention.change ?? "",
      successMeasure: intervention.measure,
      readiness: "actionable",
      disposition: "implement",
    },
  };
}

function requireImplementFields(intervention: MonthlyIntervention): void {
  const missing: string[] = [];
  if (!nonEmpty(intervention.initiative_key)) missing.push("initiative_key");
  if (!nonEmpty(intervention.target_page)) missing.push("target_page");
  if (!nonEmpty(intervention.title)) missing.push("title");
  if (!nonEmpty(intervention.type)) missing.push("type");
  if (!nonEmpty(intervention.dimension)) missing.push("dimension");
  if (!nonEmpty(intervention.evidence_class)) missing.push("evidence_class");
  if (!nonEmpty(intervention.change)) missing.push("change");
  if (!nonEmpty(intervention.done_when)) missing.push("done_when");
  if (!nonEmpty(intervention.measure)) missing.push("measure");
  if (!isRecord(intervention.rationale) || !nonEmpty(intervention.rationale.statement) || !nonEmpty(intervention.rationale.cite)) {
    missing.push("rationale");
  }
  if (!isRecord(intervention.baseline) || !nonEmpty(intervention.baseline.cite) || !nonEmpty(intervention.baseline.window)) {
    missing.push("baseline");
  }
  if (missing.length > 0) {
    throw new Error(
      `monthly implement intervention for ${intervention.target_page || "unknown target"} is missing explicit fields: ${missing.join(", ")}`,
    );
  }
}

type StoredOpportunity = {
  id: string;
  dedupKey?: string;
  status: string;
  title?: string;
  summary?: string;
  type?: string;
  dimension?: string;
  evidenceClass?: string;
  decidedBy?: string | null;
  decidedAt?: Date | null;
  scoreInputs?: unknown;
  recommendationDecision?: unknown;
  initiativeId?: string | null;
  tasks?: unknown[];
  opportunityExecutions?: unknown[];
};

function hasRows(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

/** Work a person decided or an executor already touched is never replaced. */
function protectedWork(row: StoredOpportunity): boolean {
  if (row.status !== "detected") return true;
  if (row.decidedBy != null || row.decidedAt != null) return true;
  if (hasRows(row.tasks) || hasRows(row.opportunityExecutions)) return true;
  return false;
}

function sameJson(left: unknown, right: unknown): boolean {
  // PostgreSQL jsonb reorders object keys, but array order remains significant.
  return isDeepStrictEqual(left ?? null, right ?? null);
}

type PlannedIntervention = {
  intervention: MonthlyIntervention;
  initiativeId: string;
  dedupKey: string;
  targetUrl: string;
  decision: Record<string, unknown>;
  scoreInputs: Record<string, unknown>;
  data: {
    title: string;
    summary: string;
    type: OpportunityType;
    dimension: OpportunityDimension;
    evidenceClass: EvidenceClass;
    scoreInputs: Prisma.InputJsonValue;
    recommendationDecision: Prisma.InputJsonValue;
    detectedBy: string;
    initiativeId: string;
  };
};

function supersededReason(plan: PlannedIntervention, opportunityId: string, reviewId: string): string {
  return `superseded_by_monthly_intervention:${plan.dedupKey} (opportunity ${opportunityId}, initiative ${plan.intervention.initiative_key}, review ${reviewId})`;
}

export async function persistMonthlyInterventions(input: {
  db: MonthlyInterventionStoreDb;
  projectId: string;
  siteId: string;
  reviewId: string;
  reviewCutoff?: Date | string | null;
  pack?: unknown;
  interventions: readonly MonthlyIntervention[];
  initiativeIdByKey: ReadonlyMap<string, string>;
  siteDomain?: string;
  now?: Date;
}): Promise<InterventionWriteResult> {
  if (!input.projectId || !input.siteId) throw new Error("Monthly intervention writes require a project and site");
  const result: InterventionWriteResult = {
    created: 0,
    updated: 0,
    unchanged: 0,
    skipped: 0,
    parked: 0,
    reviewOnly: 0,
    items: [],
  };
  const interventions = Array.isArray(input.interventions) ? input.interventions : [];
  const implement = interventions.filter((entry) => entry && entry.disposition === "implement");
  result.reviewOnly = interventions.length - implement.length;
  if (implement.length === 0) return result;

  const domain = input.siteDomain?.trim() || (await resolveSiteDomain(input.db, input.siteId, input.pack));
  if (!domain) {
    throw new Error(`site ${input.siteId} has no domain, so intervention targets cannot be made absolute`);
  }

  const plans: PlannedIntervention[] = [];
  for (const intervention of implement) {
    requireImplementFields(intervention);
    const initiativeId = input.initiativeIdByKey.get(intervention.initiative_key);
    if (!initiativeId) {
      throw new Error(`monthly intervention references unknown initiative "${intervention.initiative_key}"`);
    }
    const targetUrl = monthlyInterventionTargetUrl(intervention.target_page, domain);
    if (!targetUrl) {
      throw new Error(`monthly intervention target "${intervention.target_page}" cannot be resolved against ${domain}`);
    }
    const dedupKey = monthlyInterventionDedupKey({
      projectId: input.projectId,
      siteId: input.siteId,
      targetPage: intervention.target_page,
      type: intervention.type!,
    });
    const decision = buildMonthlyInterventionDecision({
      intervention,
      targetUrl,
      reviewId: input.reviewId,
      reviewCutoff: input.reviewCutoff,
      initiativeKey: intervention.initiative_key,
    });
    const scoreInputs = interventionScoreInputs(intervention, targetUrl);
    plans.push({
      intervention,
      initiativeId,
      dedupKey,
      targetUrl,
      decision,
      scoreInputs,
      data: {
        title: intervention.title!,
        summary: intervention.rationale.statement,
        type: intervention.type!,
        dimension: intervention.dimension!,
        evidenceClass: intervention.evidence_class!,
        scoreInputs: scoreInputs as unknown as Prisma.InputJsonValue,
        recommendationDecision: decision as unknown as Prisma.InputJsonValue,
        detectedBy: MONTHLY_INTERVENTION_DETECTED_BY,
        initiativeId,
      },
    });
  }

  const projectId = input.projectId;
  const dedupKeys = [...new Set(plans.map((plan) => plan.dedupKey))];
  const existingRows = (await input.db.opportunity.findMany({
    where: { projectId, siteId: input.siteId, dedupKey: { in: dedupKeys } },
    select: {
      id: true,
      dedupKey: true,
      status: true,
      title: true,
      summary: true,
      type: true,
      dimension: true,
      evidenceClass: true,
      scoreInputs: true,
      recommendationDecision: true,
      initiativeId: true,
      decidedBy: true,
      decidedAt: true,
      tasks: { select: { id: true }, take: 1 },
      opportunityExecutions: { select: { id: true }, take: 1 },
    },
  })) as unknown as StoredOpportunity[];
  const byKey = new Map<string, StoredOpportunity>();
  for (const row of existingRows ?? []) {
    if (row.dedupKey) byKey.set(row.dedupKey, row);
  }

  const now = input.now ?? new Date();
  const targetIds = new Set<string>();
  const activePlans: Array<{ plan: PlannedIntervention; opportunityId: string }> = [];

  for (const plan of plans) {
    const existing = byKey.get(plan.dedupKey);
    let opportunityId: string;
    let outcome: InterventionWriteOutcome;
    let active = true;

    if (!existing) {
      const created = await input.db.opportunity.create({
        data: {
          ...plan.data,
          projectId,
          siteId: input.siteId,
          dedupKey: plan.dedupKey,
          status: "detected",
          scoreValue: null,
        },
        select: { id: true },
      });
      opportunityId = created.id;
      byKey.set(plan.dedupKey, {
        id: opportunityId,
        dedupKey: plan.dedupKey,
        status: "detected",
        ...plan.data,
        decidedBy: null,
        decidedAt: null,
        tasks: [],
        opportunityExecutions: [],
      });
      result.created += 1;
      outcome = "created";
    } else if (protectedWork(existing)) {
      // Never replace accepted, decided or executed work. The existing row
      // keeps its status, decision and history; an active canonical row still
      // supersedes detected source signals.
      opportunityId = existing.id;
      result.skipped += 1;
      outcome = "skipped";
      active = !["parked", "rejected", "closed"].includes(existing.status);
    } else {
      opportunityId = existing.id;
      const unchanged =
        existing.title === plan.data.title &&
        existing.summary === plan.data.summary &&
        existing.type === plan.data.type &&
        existing.dimension === plan.data.dimension &&
        existing.evidenceClass === plan.data.evidenceClass &&
        existing.initiativeId === plan.data.initiativeId &&
        sameJson(existing.scoreInputs, plan.data.scoreInputs) &&
        sameJson(existing.recommendationDecision, plan.data.recommendationDecision);
      if (unchanged) {
        result.unchanged += 1;
        outcome = "unchanged";
      } else {
        const written = await input.db.opportunity.updateMany({
          where: {
            id: existing.id,
            projectId,
            siteId: input.siteId,
            status: "detected",
            decidedBy: null,
            decidedAt: null,
          },
          data: plan.data,
        });
        if (written.count === 0) {
          // The row changed while the review was being written; do not park
          // source work against a canonical card we could not update.
          result.skipped += 1;
          outcome = "skipped";
          active = false;
        } else {
          result.updated += 1;
          outcome = "updated";
          byKey.set(plan.dedupKey, {
            ...existing,
            ...plan.data,
          });
        }
      }
    }

    targetIds.add(opportunityId);
    result.items.push({
      interventionKey: plan.intervention.initiative_key,
      targetPage: plan.intervention.target_page,
      dedupKey: plan.dedupKey,
      opportunityId,
      outcome,
    });
    if (active) activePlans.push({ plan, opportunityId });
  }

  // --- Park only superseded detected source signals ------------------------
  const reasonsByCard = new Map<string, string>();
  for (const { plan, opportunityId } of activePlans) {
    for (const cardId of plan.intervention.card_ids) {
      if (!cardId || targetIds.has(cardId) || reasonsByCard.has(cardId)) continue;
      reasonsByCard.set(cardId, supersededReason(plan, opportunityId, input.reviewId));
    }
  }
  if (reasonsByCard.size > 0) {
    const sourceRows = (await input.db.opportunity.findMany({
      where: { projectId, siteId: input.siteId, id: { in: [...reasonsByCard.keys()] } },
      select: {
        id: true,
        status: true,
        decidedBy: true,
        decidedAt: true,
        tasks: { select: { id: true }, take: 1 },
        opportunityExecutions: { select: { id: true }, take: 1 },
      },
    })) as unknown as StoredOpportunity[];
    for (const row of sourceRows ?? []) {
      if (protectedWork(row)) continue;
      const reason = reasonsByCard.get(row.id);
      if (!reason) continue;
      const written = await input.db.opportunity.updateMany({
        where: {
          id: row.id,
          projectId,
          siteId: input.siteId,
          status: "detected",
          decidedBy: null,
          decidedAt: null,
        },
        data: {
          status: "parked",
          parkReason: reason,
          decidedBy: MONTHLY_INTERVENTION_DETECTED_BY,
          decidedAt: now,
        },
      });
      result.parked += written.count;
    }
  }

  return result;
}
