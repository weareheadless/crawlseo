/**
 * What a page's visitor is worth, as an estimate with a stated basis.
 *
 * ## Why this exists now, and why the first version was wrong
 *
 * The priority index originally let the AI supply `businessValue` as a 0–1 number. It went
 * wrong in the way these numbers do: `businessValueFromKnowledge` answered 0.9 for every
 * query as soon as one knowledge fact existed, so a rental query on a sales site scored like
 * the site's own service. The repair was to stop trusting the number and fall back to a
 * token-overlap test — which answers "is this query about the business", not "is it worth
 * money", and left the accusation that a model was guessing.
 *
 * The first money model then required the *owner* to declare a value per offer. That was
 * too conservative in the other direction. The system already reads the site's published
 * prices, its business knowledge document and the page a query lands on, so it can form a
 * defensible estimate — it simply was not asked to, and the assessment prompt actively
 * forbade it ("never invent ... revenue, conversions").
 *
 * The rule that makes an estimate trustworthy is not "only a person may state it". It is
 * that the basis is stated, bounded, and impossible to mistake for a measurement. So this
 * is a typed input with a required basis, a declared confidence, the evidence it was formed
 * from, and a hard rule that it can never be presented as measured.
 *
 * ## The three bases, in order of trust
 *
 * 1. `declared` — the owner stated what a conversion is worth. Nothing beats this.
 * 2. `estimated` — the model read a published price, a stated fee or the business
 *    knowledge and formed a figure. Useful, and it must say so.
 * 3. `unknown` — nothing supports a figure. The row is scored on intent alone.
 *
 * An estimate is never silently promoted: `valueSource` travels with the number into the
 * score, and the card prints it. A board where every row says "estimated" is a board a
 * reader can calibrate against; a board that presents estimates as facts is the defect that
 * produced the 0.9-for-everything version.
 */

export type ValueBasis = "declared" | "estimated" | "unknown";

/**
 * How much an estimated figure may move the score.
 *
 * Not 1, because an estimate has not been confirmed by the person who owns the number, and
 * not 0, because the estimate is genuinely informative — a page selling a 4,000-peso course
 * and a page selling a 180,000-peso listing are not the same work, and that is knowable from
 * the site. This is the same shape as `RELEVANCE_BY_SOURCE`: a declared source counts in
 * full, a weaker one is damped rather than discarded.
 */
export const ESTIMATED_VALUE_CONFIDENCE = 0.6;

/**
 * A money figure for one click, with everything needed to argue with it.
 *
 * `perClick` is derived, never guessed: `perConversion × conversionRate`. Both operands are
 * required and both are carried, so a reader can redo the multiplication and see which of
 * the two they disagree with.
 */
export type ClickValueEstimate =
  | {
      basis: "declared";
      /**
       * The owner's figure for one conversion, in their currency.
       */
      perConversion: number;
      currency: string;
      /** Visits per conversion, as declared. Never defaulted. */
      conversionRate: number;
      /** Which offer this belongs to, matching the cluster's `offerKey`. */
      offer: string;
      /**
       * Stated in one line, because a number alone is an assertion.
       *
       * For a declared value this is who declared it and when.
       */
      basisNote: string;
    }
  | {
      basis: "estimated";
      perConversion: number;
      currency: string;
      conversionRate: number;
      offer: string;
      /**
       * What the estimate rests on: the price on the pricing page, the fee stated in the
       * knowledge document, the comparable the model reasoned from.
       */
      basisNote: string;
      /**
       * Packet references the estimate used, so the card can link them and a reviewer can
       * check. A ref that is not in the packet must not be accepted — that is how an
       * estimate becomes an invention.
       */
      evidenceRefs: string[];
      /** `low` means the estimate is a range's midpoint at best; the card says so. */
      confidence: "medium" | "low";
      /**
       * What the estimate does not include. Required: an estimate with no stated gap is a
       * claim, and this is the field that keeps it from becoming one.
       */
      limitations: string[];
    }
  | { basis: "unknown"; basisNote: string };
