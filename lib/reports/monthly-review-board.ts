/**
 * The monthly review as the opportunities board reads it.
 *
 * The board is a projection of what the review decided, not a second reading of
 * the model's JSON: an initiative is a row with its decision, an attached card
 * is an opportunity carrying `initiativeId`, and a closed card is the row the
 * review parked with its reason. Only the prose that has no table of its own
 * (the diagnosis and the not-now ideas) is read from the stored review document.
 *
 * Validated page-level interventions are projected beside their initiative.
 * `implement` interventions are executable work and point at the ordinary
 * opportunity card the store materialised for them. `investigate` and `monitor`
 * interventions remain review-only: they carry the target page, the question,
 * the cited rationale, missing facts and the dated measure, and their cards are
 * supporting signals rather than separate actions. A legacy review has no
 * structured interventions; its initiatives and cards are kept as history and
 * are never presented as validated executable groups.
 *
 * `FunnelDb` stays as it is: the board already reads its rows through
 * `listOpportunities`, and adding a second responsibility to that contract would
 * make every existing caller and fake answer for a table it never touches.
 */
import type { PrismaClient } from "@prisma/client";

import { db as defaultDb } from "@/lib/db";
import type { CardPlacement, MonthlyReview, ReviewClaim } from "@/lib/reports/monthly-review-analyst";
import type { CitationValue } from "@/lib/reports/monthly-site-review-pack";
import {
  MONTHLY_INTERVENTION_DETECTED_BY,
  MONTHLY_INTERVENTION_SCHEMA_VERSION,
  monthlyInterventionPageKey,
} from "@/lib/reports/monthly-intervention-store";
import { isSb7Element, type Sb7Element } from "@/lib/brandscript/story";
import {
  readPendingWorkAdvice,
  type WorkAdviceView,
} from "@/lib/reports/monthly-work-advice";

export type MonthlyReviewBoardDb = Pick<PrismaClient, "monthlySiteReview" | "monthlyInitiative" | "opportunity"> &
  Partial<Pick<PrismaClient, "monthlyWorkAdvice">>;

export const BOARD_INTERVENTION_DISPOSITIONS = ["implement", "investigate", "monitor"] as const;
export type BoardInterventionDisposition = (typeof BOARD_INTERVENTION_DISPOSITIONS)[number];

export type BoardInterventionClaim = { statement: string; cite: string; value: CitationValue };

export type BoardInterventionBaseline = { cite: string; value: CitationValue; window: string };

/** A card that supports work without becoming a second action of its own. */
export type BoardSupportingSignal = {
  id: string;
  title: string | null;
  status: string | null;
};

export type BoardIntervention = {
  initiativeKey: string;
  /** Explicit own-site path from the initiative's pages. */
  targetPage: string;
  disposition: BoardInterventionDisposition;
  /** Brandscript segment key this page serves, when the review named one. */
  segmentKey?: string | null;
  /** The SB7 checklist element this intervention fixes, when the review named one. */
  sb7Element?: Sb7Element | null;
  /** Passed rows (0..7) from the review's money-page checklist for this target. */
  checklistScore?: number | null;
  /** True only for a validated `implement` intervention. */
  executable: boolean;
  /** Cards named as supporting evidence (never separate actionable rows). */
  cardIds: string[];
  change: string | null;
  question: string | null;
  title: string | null;
  type: string | null;
  dimension: string | null;
  evidenceClass: string | null;
  rationale: BoardInterventionClaim | null;
  doneWhen: string;
  measure: string;
  baseline: BoardInterventionBaseline | null;
  missingFacts: string[];
  /** The ordinary opportunity materialised for an `implement` intervention, when present. */
  opportunityId: string | null;
  opportunityStatus: string | null;
  supportingSignals: BoardSupportingSignal[];
};

export type BoardInitiative = {
  id: string;
  key: string;
  title: string;
  outcome: string;
  /** Paths on our own site this initiative changes. */
  pages: string[];
  evidence: ReviewClaim[];
  priority: string;
  doneWhen: string;
  successMeasure: string;
  reviewDate: Date;
  size: string;
  decision: "pending" | "accepted" | "parked" | "rejected";
  decidedAt: Date | null;
  decidedBy: string | null;
  decisionReason: string | null;
  agentTaskId: string | null;
  /** Validated page-level work for this initiative, in the order the review wrote it. */
  interventions: BoardIntervention[];
  /** Pending analyst proposals about this accepted initiative; owner decides. */
  advice?: WorkAdviceView[];
  /**
   * True when this initiative has no validated interventions (or the review
   * itself is legacy): its group is history, not an executable action.
   */
  legacy: boolean;
};

/**
 * A card the review closed, with the reason it closed it. The card is shown
 * under "Not now" so the person sees the same decision the review made, instead
 * of a card quietly disappearing between two months.
 */
export type BoardClosedCard = {
  id: string;
  title: string;
  summary: string;
  reason: string;
};

/** Pending advice on an accepted initiative not shown in the latest review. */
export type BoardWorkAdvice = WorkAdviceView & {
  targetTitle: string | null;
};

export type MonthlyReviewBoard = {
  reviewId: string | null;
  /** Last day the review could read; the review's own period ends here. */
  cutoff: Date | null;
  periodStart: Date | null;
  periodEnd: Date | null;
  diagnosis: MonthlyReview["diagnosis"] | null;
  notNow: MonthlyReview["not_now"];
  lastMonthVerdict: string | null;
  initiatives: BoardInitiative[];
  closed: BoardClosedCard[];
  /** Pending advice on accepted initiatives that are not part of the latest review. */
  advice?: BoardWorkAdvice[];
  /** True when the latest valid review predates validated page-level interventions. */
  legacy: boolean;
};

type RawBoardIntervention = Omit<
  BoardIntervention,
  "opportunityId" | "opportunityStatus" | "supportingSignals" | "checklistScore"
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function readClaim(value: unknown): BoardInterventionClaim | null {
  if (!isRecord(value)) return null;
  const statement = textOrNull(value.statement);
  const cite = textOrNull(value.cite);
  const rawValue = value.value;
  if (!statement || !cite) return null;
  if (typeof rawValue !== "number" && typeof rawValue !== "string" && typeof rawValue !== "boolean") return null;
  return { statement, cite, value: rawValue };
}

function readBaseline(value: unknown): BoardInterventionBaseline | null {
  if (!isRecord(value)) return null;
  const cite = textOrNull(value.cite);
  const window = textOrNull(value.window);
  const rawValue = value.value;
  if (!cite || !window) return null;
  if (typeof rawValue !== "number" && typeof rawValue !== "string" && typeof rawValue !== "boolean") return null;
  return { cite, value: rawValue, window };
}

/**
 * Read the validated interventions the review stored. The document was checked
 * before it was written, so this only guards the board against a malformed or
 * old document: an entry without an initiative key, explicit path or known
 * disposition is skipped rather than thrown.
 */
function readInterventions(value: unknown): RawBoardIntervention[] {
  if (!Array.isArray(value)) return [];
  const out: RawBoardIntervention[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const initiativeKey = textOrNull(entry.initiative_key);
    const targetPage = textOrNull(entry.target_page);
    const disposition = textOrNull(entry.disposition);
    if (!initiativeKey || !targetPage || !targetPage.startsWith("/")) continue;
    if (!disposition || !(BOARD_INTERVENTION_DISPOSITIONS as readonly string[]).includes(disposition)) continue;
    const cardIds = [
      ...new Set(
        strings(entry.card_ids)
          .map((cardId) => cardId.trim())
          .filter(Boolean),
      ),
    ];
    const missingFacts = strings(entry.missing_facts)
      .map((fact) => fact.trim())
      .filter(Boolean);
    const sb7Raw = textOrNull(entry.sb7_element);
    out.push({
      initiativeKey,
      targetPage,
      disposition: disposition as BoardInterventionDisposition,
      segmentKey: textOrNull(entry.segment_key),
      sb7Element: isSb7Element(sb7Raw) ? sb7Raw : null,
      executable: disposition === "implement",
      cardIds,
      change: textOrNull(entry.change),
      question: textOrNull(entry.question),
      title: textOrNull(entry.title),
      type: textOrNull(entry.type),
      dimension: textOrNull(entry.dimension),
      evidenceClass: textOrNull(entry.evidence_class),
      rationale: readClaim(entry.rationale),
      doneWhen: typeof entry.done_when === "string" ? entry.done_when.trim() : "",
      measure: typeof entry.measure === "string" ? entry.measure.trim() : "",
      baseline: readBaseline(entry.baseline),
      missingFacts,
    });
  }
  return out;
}

/**
 * The stored review was validated before it was written, so this reads the parts
 * the board needs and falls back to "nothing to show" rather than throwing: a
 * malformed document must not take the whole opportunities board down with it.
 */
function readChecklistScores(value: unknown): Map<string, number> {
  const scores = new Map<string, number>();
  if (!Array.isArray(value)) return scores;
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const page = textOrNull(entry.page);
    if (!page || !page.startsWith("/")) continue;
    const rows = Array.isArray(entry.rows) ? entry.rows : [];
    const passed = rows.filter((row) => isRecord(row) && row.passed === true).length;
    const score = typeof entry.score === "number" && Number.isFinite(entry.score) ? entry.score : passed;
    scores.set(monthlyInterventionPageKey(page), score);
  }
  return scores;
}

function readReviewDocument(value: unknown): {
  diagnosis: MonthlyReview["diagnosis"] | null;
  notNow: MonthlyReview["not_now"];
  lastMonthVerdict: string | null;
  placements: CardPlacement[];
  interventions: RawBoardIntervention[];
  checklistScores: Map<string, number>;
} {
  if (!isRecord(value)) {
    return { diagnosis: null, notNow: [], lastMonthVerdict: null, placements: [], interventions: [], checklistScores: new Map() };
  }
  const diagnosis = isRecord(value.diagnosis) ? (value.diagnosis as unknown as MonthlyReview["diagnosis"]) : null;
  const notNow = Array.isArray(value.not_now)
    ? value.not_now.filter(
        (entry): entry is MonthlyReview["not_now"][number] =>
          isRecord(entry) && typeof entry.idea === "string" && typeof entry.reason === "string"
      )
    : [];
  const lastMonthVerdict = typeof value.last_month_verdict === "string" ? value.last_month_verdict : null;
  const placements = Array.isArray(value.card_placements)
    ? value.card_placements.filter(
        (entry): entry is CardPlacement =>
          isRecord(entry) && typeof entry.card_id === "string" && typeof entry.placement === "string"
      )
    : [];
  return {
    diagnosis,
    notNow,
    lastMonthVerdict,
    placements,
    interventions: readInterventions(value.interventions),
    checklistScores: readChecklistScores(value.money_page_checklist),
  };
}

type StoredMonthlyCard = {
  id: string;
  status: string;
  recommendationDecision: unknown;
};

function decisionTargetKey(decision: Record<string, unknown>): string | null {
  const target = isRecord(decision.target) ? decision.target : null;
  const url = textOrNull(target?.url);
  if (!url) return null;
  return monthlyInterventionPageKey(url) || null;
}

function monthlyCardForIntervention(
  intervention: RawBoardIntervention,
  reviewId: string,
  rows: StoredMonthlyCard[],
  usedCardIds: Set<string>,
): StoredMonthlyCard | null {
  if (intervention.disposition !== "implement" || !intervention.type) return null;
  const targetKey = monthlyInterventionPageKey(intervention.targetPage);
  return (
    rows.find((row) => {
      if (usedCardIds.has(row.id)) return false;
      const decision = isRecord(row.recommendationDecision) ? row.recommendationDecision : null;
      if (!decision) return false;
      if (
        decision.source !== MONTHLY_INTERVENTION_DETECTED_BY &&
        decision.schemaVersion !== MONTHLY_INTERVENTION_SCHEMA_VERSION
      ) {
        return false;
      }
      if (decision.disposition !== "implement") return false;
      if (typeof decision.type === "string" && decision.type !== intervention.type) return false;
      if (typeof decision.reviewId === "string" && decision.reviewId !== reviewId) return false;
      if (
        typeof decision.initiativeKey === "string" &&
        decision.initiativeKey !== intervention.initiativeKey
      ) {
        return false;
      }
      return decisionTargetKey(decision) === targetKey;
    }) ?? null
  );
}

/**
 * The latest valid review for the site, with its initiatives, validated
 * interventions and the cards it closed. A failed review is never shown: it
 * exists so the next prompt can learn from it, and its decisions were never
 * applied.
 *
 * Nothing here is capped. A site with forty initiatives shows forty, and the
 * closed list is read by id from the review's own placements, so a month with a
 * hundred closed cards reads them all.
 */
export async function loadMonthlyReviewBoard(
  client: MonthlyReviewBoardDb,
  input: { siteId: string; projectId: string }
): Promise<MonthlyReviewBoard> {
  const review = await client.monthlySiteReview.findFirst({
    where: { siteId: input.siteId, projectId: input.projectId, status: "valid" },
    orderBy: { cutoff: "desc" },
    select: {
      id: true,
      cutoff: true,
      periodStart: true,
      periodEnd: true,
      review: true,
      initiatives: {
        // A withdrawn initiative is one the review stopped proposing: not on the board.
        where: { decision: { not: "withdrawn" } },
        select: {
          id: true,
          key: true,
          title: true,
          outcome: true,
          pages: true,
          evidence: true,
          priority: true,
          doneWhen: true,
          successMeasure: true,
          reviewDate: true,
          size: true,
          decision: true,
          decidedAt: true,
          decidedBy: true,
          decisionReason: true,
          agentTaskId: true,
        },
      },
    },
  });

  if (!review) {
    return {
      reviewId: null,
      cutoff: null,
      periodStart: null,
      periodEnd: null,
      diagnosis: null,
      notNow: [],
      lastMonthVerdict: null,
      initiatives: [],
      closed: [],
      legacy: false,
    };
  }

  const document = readReviewDocument(review.review);
  const explicitHold = isRecord(review.review) &&
    Array.isArray(review.review.initiatives) && review.review.initiatives.length === 0 &&
    Array.isArray(review.review.interventions) && review.review.interventions.length === 0 &&
    review.initiatives.length === 0;
  const boardLegacy = !explicitHold && document.interventions.length === 0;

  // The review writes its initiatives in priority order; the row's `createdAt`
  // only records when the store wrote it. Sort by the document so the board
  // keeps the order the analysis chose, and keep an unknown key at the end
  // rather than dropping it.
  const order = new Map<string, number>();
  const documentInitiatives =
    isRecord(review.review) && Array.isArray(review.review.initiatives) ? review.review.initiatives : [];
  documentInitiatives.forEach((entry, index) => {
    if (isRecord(entry) && typeof entry.key === "string") order.set(entry.key, index);
  });
  const positionOf = (initiative: { key: string }, index: number) =>
    order.get(initiative.key) ?? Number.MAX_SAFE_INTEGER - 1e6 + index;

  const interventionsByInitiativeKey = new Map<string, RawBoardIntervention[]>();
  for (const intervention of document.interventions) {
    const list = interventionsByInitiativeKey.get(intervention.initiativeKey) ?? [];
    list.push(intervention);
    interventionsByInitiativeKey.set(intervention.initiativeKey, list);
  }

  // Executable interventions are materialised as ordinary opportunity cards by
  // the store. Read those cards back so the board shows one actionable row per
  // intervention instead of duplicating the action as a second record.
  const storedMonthlyCards: StoredMonthlyCard[] =
    !boardLegacy && document.interventions.some((entry) => entry.disposition === "implement")
      ? ((await client.opportunity.findMany({
          where: {
            projectId: input.projectId,
            siteId: input.siteId,
            detectedBy: MONTHLY_INTERVENTION_DETECTED_BY,
            initiativeId: { in: review.initiatives.map((initiative) => initiative.id) },
          },
          select: { id: true, status: true, recommendationDecision: true },
        })) as unknown as StoredMonthlyCard[])
      : [];
  const usedActionableCardIds = new Set<string>();

  // Supporting signals may have been parked by the store as superseded source
  // cards, so they are not in the open cards the page passes to the component.
  // Resolve their titles and status here, by explicit card id only.
  const supportingIds = [
    ...new Set(document.interventions.flatMap((intervention) => intervention.cardIds)),
  ];
  const supportingRows =
    supportingIds.length > 0
      ? ((await client.opportunity.findMany({
          where: { id: { in: supportingIds }, projectId: input.projectId, siteId: input.siteId },
          select: { id: true, title: true, status: true },
        })) as Array<{ id: string; title: string; status: string }>)
      : [];
  const supportingById = new Map(supportingRows.map((row) => [row.id, row]));

  const initiativeAdvice = await readPendingWorkAdvice(client as never, {
    siteId: input.siteId,
    projectId: input.projectId,
    targetType: "initiative",
  });
  const adviceByInitiative = new Map<string, WorkAdviceView[]>();
  for (const entry of initiativeAdvice) {
    const list = adviceByInitiative.get(entry.targetId) ?? [];
    list.push(entry);
    adviceByInitiative.set(entry.targetId, list);
  }
  const reviewInitiativeIds = new Set(review.initiatives.map((initiative) => initiative.id));
  const standaloneAdviceRows = initiativeAdvice.filter((entry) => !reviewInitiativeIds.has(entry.targetId));
  let standaloneAdvice: BoardWorkAdvice[] = [];
  if (standaloneAdviceRows.length > 0) {
    const targetIds = [...new Set(standaloneAdviceRows.map((entry) => entry.targetId))];
    const titles = (await client.monthlyInitiative.findMany({
      where: {
        id: { in: targetIds },
        review: { projectId: input.projectId, siteId: input.siteId },
      },
      select: { id: true, title: true },
    })) as Array<{ id: string; title: string }>;
    const titleById = new Map((titles ?? []).map((row) => [row.id, row.title]));
    standaloneAdvice = standaloneAdviceRows.map((entry) => ({
      ...entry,
      targetTitle: titleById.get(entry.targetId) ?? null,
    }));
  }

  const initiatives: BoardInitiative[] = review.initiatives
    .map((initiative, index) => ({ initiative, position: positionOf(initiative, index) }))
    .sort((a, b) => a.position - b.position)
    .map(({ initiative }) => {
      const rawInterventions = interventionsByInitiativeKey.get(initiative.key) ?? [];
      const interventions: BoardIntervention[] = rawInterventions.map((raw) => {
        const card =
          raw.disposition === "implement"
            ? monthlyCardForIntervention(raw, review.id, storedMonthlyCards, usedActionableCardIds)
            : null;
        if (card) usedActionableCardIds.add(card.id);
        return {
          ...raw,
          checklistScore: document.checklistScores.get(monthlyInterventionPageKey(raw.targetPage)) ?? null,
          opportunityId: card?.id ?? null,
          opportunityStatus: card?.status ?? null,
          supportingSignals: raw.cardIds.map((cardId) => {
            const row = supportingById.get(cardId);
            return {
              id: cardId,
              title: row?.title ?? null,
              status: row?.status ?? null,
            };
          }),
        };
      });
      return {
        id: initiative.id,
        key: initiative.key,
        title: initiative.title,
        outcome: initiative.outcome,
        pages: strings(initiative.pages),
        evidence: Array.isArray(initiative.evidence) ? (initiative.evidence as unknown as ReviewClaim[]) : [],
        priority: initiative.priority,
        doneWhen: initiative.doneWhen,
        successMeasure: initiative.successMeasure,
        reviewDate: initiative.reviewDate,
        size: initiative.size,
        // The query excludes withdrawn rows; the board's type never shows one.
        decision: initiative.decision as BoardInitiative["decision"],
        decidedAt: initiative.decidedAt,
        decidedBy: initiative.decidedBy,
        decisionReason: initiative.decisionReason,
        agentTaskId: initiative.agentTaskId,
        interventions,
        ...(adviceByInitiative.get(initiative.id)?.length
          ? { advice: adviceByInitiative.get(initiative.id) }
          : {}),
        legacy: boardLegacy || interventions.length === 0,
      };
    });

  // A closed card is closed only while it is still parked. A weekly detector can
  // re-open the same work next month; when it does, the card is a live row on the
  // board again and showing it under "Not now" would contradict its own state.
  const closedPlacements = document.placements.filter((placement) => placement.placement === "closed");
  const closedIds = closedPlacements.map((placement) => placement.card_id);
  const closedRows = closedIds.length
    ? await client.opportunity.findMany({
        where: {
          id: { in: closedIds },
          projectId: input.projectId,
          siteId: input.siteId,
          status: "parked",
        },
        select: { id: true, title: true, summary: true, parkReason: true },
      })
    : [];
  const byId = new Map(closedRows.map((row) => [row.id, row]));
  const closed: BoardClosedCard[] = closedPlacements.flatMap((placement) => {
    const row = byId.get(placement.card_id);
    if (!row) return [];
    return [
      {
        id: row.id,
        title: row.title,
        summary: row.summary,
        reason: row.parkReason?.trim() || placement.reason,
      },
    ];
  });

  return {
    reviewId: review.id,
    cutoff: review.cutoff,
    periodStart: review.periodStart,
    periodEnd: review.periodEnd,
    diagnosis: document.diagnosis,
    notNow: document.notNow,
    lastMonthVerdict: document.lastMonthVerdict,
    initiatives,
    closed,
    ...(standaloneAdvice.length > 0 ? { advice: standaloneAdvice } : {}),
    legacy: boardLegacy,
  };
}

/**
 * The board's own loader, for the page. Tests pass a fake client.
 */
export async function loadMonthlyReviewBoardForSite(input: {
  siteId: string;
  projectId: string;
  db?: MonthlyReviewBoardDb;
}): Promise<MonthlyReviewBoard> {
  return loadMonthlyReviewBoard(input.db ?? (defaultDb as unknown as MonthlyReviewBoardDb), input);
}
