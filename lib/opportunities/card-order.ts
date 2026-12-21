import { compareOpportunities } from "@/lib/funnel/opportunity-order";

/**
 * The context a card row carries when the monthly review attached it to an
 * initiative, and the comparison that turns the review's initiative order into
 * the board's card order.
 *
 * The review already decided the order of its initiatives; the board's own
 * evidence-then-score order decides the order of cards inside one initiative.
 * Both are facts already stored — nothing here invents a priority.
 */
export type ReviewCardContext = {
  initiativeId: string;
  /** Stable key inside the review document. */
  initiativeKey: string;
  initiativeTitle: string;
  /** The review's "why this one comes first" text. */
  initiativePriority: string;
  /** Zero-based position of the initiative in the review's own order. */
  initiativePosition: number;
  /**
   * Position of the monthly implement intervention this card persists, in the
   * review's own intervention order; null for an attached weekly card.
   */
  interventionPosition?: number | null;
};

export type ReviewCardOrder = {
  reviewId: string | null;
  /** Attached (and still open to the review) card id → its initiative context. */
  cards: Map<string, ReviewCardContext>;
  /** Cards the review closed, or whose initiative it parked/rejected. */
  excludeIds: string[];
};

export function emptyReviewCardOrder(): ReviewCardOrder {
  return { reviewId: null, cards: new Map(), excludeIds: [] };
}

export type ReviewOrderableCard = {
  id: string;
  evidenceClass?: string | null;
  /** Board rows call the existing score `score`; opportunity rows call it `score` too. */
  score?: number | null;
  scoreValue?: number | null;
  firstDetectedAt?: Date | string | null;
};

function existingScore(row: ReviewOrderableCard): number | null {
  if (typeof row.score === "number" && Number.isFinite(row.score)) return row.score;
  if (typeof row.scoreValue === "number" && Number.isFinite(row.scoreValue)) return row.scoreValue;
  return null;
}

/**
 * Review-aware card order:
 *
 * 1. cards attached to an initiative of the latest valid review first, in the
 *    review's own initiative order;
 * 2. inside one initiative the review's own implement interventions first, in
 *    the review's intervention order; then other attached cards by the card's
 *    existing order (evidence class, score, oldest first);
 * 3. cards not attached after all attached cards, in the same existing order.
 */
export function compareCardsInReviewOrder(
  a: ReviewOrderableCard,
  b: ReviewOrderableCard,
  cards: Map<string, ReviewCardContext>,
): number {
  const aContext = cards.get(a.id);
  const bContext = cards.get(b.id);
  if (aContext && !bContext) return -1;
  if (!aContext && bContext) return 1;
  if (aContext && bContext && aContext.initiativePosition !== bContext.initiativePosition) {
    return aContext.initiativePosition - bContext.initiativePosition;
  }
  // Inside one initiative the review's own interventions come first, in the
  // analyst's order (the board's order); attached weekly cards follow.
  const aIntervention = aContext?.interventionPosition ?? null;
  const bIntervention = bContext?.interventionPosition ?? null;
  if (aIntervention !== null && bIntervention === null) return -1;
  if (aIntervention === null && bIntervention !== null) return 1;
  if (aIntervention !== null && bIntervention !== null && aIntervention !== bIntervention) {
    return aIntervention - bIntervention;
  }
  return (
    compareOpportunities(
      { evidenceClass: a.evidenceClass, scoreValue: existingScore(a), firstDetectedAt: a.firstDetectedAt },
      { evidenceClass: b.evidenceClass, scoreValue: existingScore(b), firstDetectedAt: b.firstDetectedAt },
    ) || a.id.localeCompare(b.id)
  );
}

export function sortCardsInReviewOrder<T extends ReviewOrderableCard>(
  rows: readonly T[],
  order: ReviewCardOrder | null | undefined,
): T[] {
  if (!order || order.cards.size === 0) {
    return [...rows].sort((a, b) => compareCardsInReviewOrder(a, b, new Map()));
  }
  return [...rows].sort((a, b) => compareCardsInReviewOrder(a, b, order.cards));
}
