/**
 * What a click is worth.
 *
 * The priority index used to divide by effort. That premise died: a page is minutes of
 * assisted drafting, not sixteen hours of an agency's calendar, so `clicks × win ÷ hours`
 * divided a real number by a denominator that no longer describes the work. Measured
 * 2026-12-03, at five minutes per page the effort term put rows between 32 and 288
 * clicks/hour against a ceiling anchored at 200 — most of the board pinned at the top and
 * the ordering that four phases (#234–#258) built collapsed into three values.
 *
 * The index now answers a different question, which is the one a person reviewing a board
 * is actually asking: **which of these pages is worth writing first, given what a visitor
 * to it is worth?** Effort does not appear, because when effort is near-constant across
 * plays, dividing by it only rescales — it cannot reorder.
 *
 * Two terms decide, and both were already available and unused:
 *
 * 1. **Intent** — what the searcher is trying to do. A commercial query is somebody
 *    choosing a supplier; an informational one is somebody reading. The same page, same
 *    demand, same rank: measured, a 220 searches/month neighbourhood page scores 1.6 as
 *    informational and 7.2 as commercial. That is the difference the index was missing.
 * 2. **Money** — what one of those visitors is worth to this business. Declared by the
 *    owner per offer, because nobody else can know it: a realtor's listing enquiry and a
 *    boutique hotel's direct booking are not the same number, and a model guessing at them
 *    would be inventing the most consequential input in the file.
 *
 * ## Why money is declared and not inferred
 *
 * A model can read a site and decide it sells real estate. It cannot know that the average
 * commission is $18,000 MXN and that half the enquiries are tyre-kickers. Attempting it
 * would produce a board that looks quantitative and is wrong in the direction that matters:
 * whichever offer the model guessed high would own the top of the list.
 *
 * So an offer with no declared value scores on intent alone, and the card says so. That is
 * deliberately a weaker number, not a neutral one: it is the index refusing to rank work by
 * money it was never told about.
 */

/**
 * What the searcher is doing, as a multiplier on what a click is worth.
 *
 * Read from the cluster's intent, which the topic map already declares per topic. A topic
 * with no cluster is `unknown`, and unknown must not be treated as commercial — that is the
 * same failure as an unreviewed `businessValue` of 0.9.
 *
 * The ratios are not equal steps because the underlying difference is not equal: a
 * transactional search is somebody with the wallet out, and an informational one is
 * somebody forming an opinion. Cost-per-lead data from every channel people actually buy
 * shows a multiple between them, not a few percent.
 */
export const INTENT_MULTIPLIER: Record<ScoreIntent, number> = {
  transactional: 1,
  commercial: 0.9,
  local: 0.9,
  mixed: 0.55,
  informational: 0.2,
  unknown: 0.15,
};

export type ScoreIntent = "transactional" | "commercial" | "local" | "mixed" | "informational" | "unknown";

export function intentMultiplier(intent: ScoreIntent | null | undefined): { value: number; source: ScoreIntent } {
  const key = (intent ?? "unknown") as ScoreIntent;
  const value = INTENT_MULTIPLIER[key];
  return value == null ? { value: INTENT_MULTIPLIER.unknown, source: "unknown" } : { value, source: key };
}

/**
 * What one click is worth, before intent is applied.
 *
 * `declared` is the owner's number divided into a per-click basis, using the conversion
 * rate they declared for that offer. `unknown` is the absence of both, and it is a state
 * the card has to show rather than a number that quietly ranks.
 */
export type ClickValue =
  | { source: "declared"; perClick: number; currency: string; offer: string; conversion: number; perConversion: number }
  | { source: "unknown" };

/** A declared offer value, as the owner states it. */
export type OfferValue = {
  /** The offer name, matching the cluster's `offerKey` or the page's offer. */
  offer: string;
  /** What one conversion is worth, in the owner's currency. */
  value: number;
  currency: string;
  /**
   * Visits per conversion. Required, because a value without a rate it not a per-click
   * figure and multiplying one by the other would silently assume every visitor buys.
   */
  conversionRate: number;
};

/**
 * Resolve a click value from the declared offers.
 *
 * Returns `unknown` rather than a default when the offer has no declared value, or when
 * its conversion rate is missing. A default here would be the most expensive kind of
 * invented number: it would look like money.
 */
export function resolveClickValue(offers: readonly OfferValue[], offerKey: string | null | undefined): ClickValue {
  const key = (offerKey ?? "").trim().toLowerCase();
  if (!key) return { source: "unknown" };
  const match = offers.find((entry) => entry.offer.trim().toLowerCase() === key);
  if (!match) return { source: "unknown" };
  if (!(match.value > 0) || !(match.conversionRate > 0) || match.conversionRate > 1) return { source: "unknown" };
  return {
    source: "declared",
    perClick: match.value * match.conversionRate,
    currency: match.currency,
    offer: match.offer,
    conversion: match.conversionRate,
    perConversion: match.value,
  };
}

/**
 * The per-click figure the score multiplies, normalised so boards stay comparable.
 *
 * Money is in the owner's currency, and a board cannot compare pesos to dollars. Rather
 * than converting — which needs an exchange rate the system does not have and would make
 * yesterday's score disagree with today's — the declared value is expressed relative to the
 * most valuable offer on the same site. That keeps the ordering exact within a site, which
 * is the only thing the board is for, and it never prints a currency it cannot back.
 */
export function relativeClickValue(click: ClickValue, offers: readonly OfferValue[]): { value: number; relativeTo: string | null } {
  if (click.source !== "declared") return { value: 0, relativeTo: null };
  const declared = offers.filter((entry) => entry.value > 0 && entry.conversionRate > 0 && entry.conversionRate <= 1);
  const perClicks = declared.map((entry) => entry.value * entry.conversionRate);
  const top = Math.max(...perClicks, 0);
  if (!(top > 0)) return { value: 0, relativeTo: null };
  const topOffer = declared[perClicks.indexOf(top)];
  return { value: click.perClick / top, relativeTo: topOffer?.offer ?? null };
}
