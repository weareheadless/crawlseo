/**
 * The owner's judgement on a finding, as a model prompt sees it.
 *
 * `ResearchFindingRating` stores it; this module only shapes it into a fact. It is
 * never a filter: nothing here drops a finding or decides what a proposal should
 * do. The model reads the rating and decides, exactly as it reads the finding.
 */
export type OwnerFindingRating = {
  rating: "relevant" | "ignored";
  reason: string | null;
};

/**
 * Read the rating relation off a finding row.
 *
 * Returns null when the owner has not judged the finding, or when a stored value
 * is not one of the two known judgements — an unknown value is not a judgement.
 */
export function ownerRatingOf(
  row: { rating: string; reason: string | null } | null | undefined,
): OwnerFindingRating | null {
  if (!row) return null;
  if (row.rating !== "relevant" && row.rating !== "ignored") return null;
  return { rating: row.rating, reason: row.reason };
}
