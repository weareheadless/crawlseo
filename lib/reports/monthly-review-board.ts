/**
 * The monthly review as the opportunities board reads it.
 *
 * The board is a projection of what the review decided, not a second reading of
 * the model's JSON: an initiative is a row with its decision, an attached card
 * is an opportunity carrying `initiativeId`, and a closed card is the row the
 * review parked with its reason. Only the prose that has no table of its own
 * (the diagnosis and the not-now ideas) is read from the stored review document.
 *
 * `FunnelDb` stays as it is: the board already reads its rows through
 * `listOpportunities`, and adding a second responsibility to that contract would
 * make every existing caller and fake answer for a table it never touches.
 */
import type { PrismaClient } from "@prisma/client";

import { db as defaultDb } from "@/lib/db";
import type { CardPlacement, MonthlyReview, ReviewClaim } from "@/lib/reports/monthly-review-analyst";

export type MonthlyReviewBoardDb = Pick<PrismaClient, "monthlySiteReview" | "monthlyInitiative" | "opportunity">;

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
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/**
 * The stored review was validated before it was written, so this reads the parts
 * the board needs and falls back to "nothing to show" rather than throwing: a
 * malformed document must not take the whole opportunities board down with it.
 */
function readReviewDocument(value: unknown): {
  diagnosis: MonthlyReview["diagnosis"] | null;
  notNow: MonthlyReview["not_now"];
  lastMonthVerdict: string | null;
  placements: CardPlacement[];
} {
  if (!isRecord(value)) return { diagnosis: null, notNow: [], lastMonthVerdict: null, placements: [] };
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
  return { diagnosis, notNow, lastMonthVerdict, placements };
}

/**
 * The latest valid review for the site, with its initiatives and the cards it
 * closed. A failed review is never shown: it exists so the next prompt can learn
 * from it, and its decisions were never applied.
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
    };
  }

  const document = readReviewDocument(review.review);
  // The review writes its initiatives in priority order; the row's `createdAt`
  // only records when the store wrote it. Sort by the document so the board
  // keeps the order the analysis chose, and keep an unknown key at the end
  // rather than dropping it.
  const order = new Map<string, number>();
  const documentInitiatives = isRecord(review.review) && Array.isArray(review.review.initiatives) ? review.review.initiatives : [];
  documentInitiatives.forEach((entry, index) => {
    if (isRecord(entry) && typeof entry.key === "string") order.set(entry.key, index);
  });
  const positionOf = (initiative: { key: string }, index: number) =>
    order.get(initiative.key) ?? Number.MAX_SAFE_INTEGER - 1e6 + index;
  const initiatives: BoardInitiative[] = review.initiatives
    .map((initiative, index) => ({ initiative, position: positionOf(initiative, index) }))
    .sort((a, b) => a.position - b.position)
    .map(({ initiative }) => ({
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
      decision: initiative.decision,
      decidedAt: initiative.decidedAt,
      decidedBy: initiative.decidedBy,
      decisionReason: initiative.decisionReason,
      agentTaskId: initiative.agentTaskId,
    }));

  // A closed card is closed only while it is still parked. A weekly detector can
  // re-open the same work next month; when it does, the card is a live row on the
  // board again and showing it under "Not now" would contradict its own state.
  const closedPlacements = document.placements.filter((placement) => placement.placement === "closed");
  const closedIds = closedPlacements.map((placement) => placement.card_id);
  const closedRows = closedIds.length
    ? await client.opportunity.findMany({
        where: { id: { in: closedIds }, status: "parked" },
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
