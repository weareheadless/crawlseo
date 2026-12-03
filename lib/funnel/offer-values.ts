/**
 * The owner-declared value of an offer.
 *
 * This is the one number in the priority index that cannot be measured from outside. A
 * model can read a site and see that it sells property; it cannot know that the average
 * commission is 180,000 pesos and that one enquiry in fifty becomes a sale. Guessing it
 * would produce a board that looks quantitative and is wrong in the direction that matters,
 * because whichever offer the guess favoured would own the top of the list.
 *
 * So it is declared, per offer, in the same tenant setting that already holds the market
 * scope: `SiteProfile.constraints.marketScope`. One place an owner edits their offers, and
 * the scope and the value sit together because they answer the same question — who this
 * offer is for, and what winning them is worth.
 *
 * ## Why the conversion rate is required
 *
 * A declared value is per *conversion*, and the index ranks per *click*. Multiplying a
 * commission by a click count would silently assume every visitor buys. The rate is
 * required for the same reason the value is: it is an input only the owner has, and a
 * default would be a fabricated multiplier sitting inside a number people trust.
 *
 * ## What an absent value means
 *
 * Nothing is filled in. An offer with no declared value produces `unknown`, which scores
 * on intent alone and says so on the card. That is deliberately weaker than a declared
 * offer, and the difference is visible rather than averaged away.
 */

import { relativeClickValue, resolveClickValue, type OfferValue } from "@/lib/funnel/value";
import type { MarketScopeConfig } from "@/lib/site/market-scope";

/**
 * Declared values keyed by the offer's own name.
 *
 * Parsed defensively: a stored blob written by an older version, a hand-edited JSON field
 * or a partial save must not throw inside a scoring run. A malformed entry is dropped, not
 * defaulted — dropping it produces `unknown`, which is honest, while defaulting produces a
 * ranking built on a number nobody typed.
 */
export function readOfferValues(scope: MarketScopeConfig | unknown): OfferValue[] {
  /**
   * Read the raw offers, not `parseMarketScope(scope).offers`.
   *
   * `parseMarketScope` deliberately drops keys it does not know, and the value fields are
   * not part of the market-geography shape. Reading through it returned an empty list for
   * a tenant that had declared every value — measured while wiring this: a blob with three
   * priced offers produced `[]`. The raw list is validated here instead.
   */
  const parsed = Array.isArray(scope)
    ? scope
    : scope && typeof scope === "object" && Array.isArray((scope as { offers?: unknown }).offers)
      ? ((scope as { offers: unknown[] }).offers)
      : [];
  const out: OfferValue[] = [];
  for (const entry of parsed) {
    const row = entry as { offer?: unknown; value?: unknown; currency?: unknown; conversionRate?: unknown };
    const offer = typeof row.offer === "string" ? row.offer.trim() : "";
    if (!offer) continue;
    const value = typeof row.value === "number" && Number.isFinite(row.value) && row.value > 0 ? row.value : null;
    const currency = typeof row.currency === "string" && /^[A-Z]{3}$/.test(row.currency.trim()) ? row.currency.trim() : null;
    const conversionRate =
      typeof row.conversionRate === "number" && row.conversionRate > 0 && row.conversionRate <= 1 ? row.conversionRate : null;
    // All three or none: a value without its rate or its currency is not a per-click figure.
    if (value == null || currency == null || conversionRate == null) continue;
    out.push({ offer, value, currency, conversionRate });
  }
  return out;
}

/**
 * Normalise what the owner typed into the market scope so the value survives a save.
 *
 * `parseMarketScope` bounds and validates the offer list, and it deliberately ignores keys
 * it does not know about. The value fields have to be read back out here rather than added
 * to that parser, because the scope is a market-geography concept and its parser should
 * keep its own shape. This function is the one bridge.
 */
export function readOfferValueInput(raw: unknown): Array<{ offer: string; value: unknown; currency: unknown; conversionRate: unknown }> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const row = raw as { offers?: unknown };
  if (!Array.isArray(row.offers)) return [];
  return row.offers.slice(0, 24).flatMap((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const typed = entry as Record<string, unknown>;
    const offer = typeof typed.offer === "string" ? typed.offer.trim() : "";
    if (!offer) return [];
    return [{ offer, value: typed.value, currency: typed.currency, conversionRate: typed.conversionRate }];
  });
}

/**
 * Build the `clickValue` score input from whatever the site has.
 *
 * One function, because two producers read it — the detectors and the topic-map proposal
 * pipeline — and two copies of this arithmetic would eventually disagree about what a row
 * is worth. The order is fixed and deliberate: a declared value always wins; an estimate is
 * only used when nothing was declared for that offer; and nothing is invented when neither
 * exists.
 *
 * The estimate parameter is the shape `lib/funnel/click-value.ts` validates. Passing it here
 * rather than computing it means the producer that has packet evidence is the one that
 * forms the estimate, and this function only decides which basis wins.
 */
export function buildClickValue(
  offers: readonly OfferValue[],
  offerKey: string | null | undefined,
  estimate?: {
    perConversion: number;
    currency: string;
    conversionRate: number;
    offer: string;
    basisNote: string;
    evidenceRefs: string[];
    confidence: "medium" | "low";
    limitations: string[];
  } | null
) {
  const declared = readOfferValues(offers);
  const resolved = resolveClickValue(declared, offerKey);
  if (resolved.source === "declared") {
    const relative = relativeClickValue(resolved, declared);
    return {
      relative: relative.value,
      currency: resolved.currency,
      offer: resolved.offer,
      perConversion: resolved.perConversion,
      conversionRate: resolved.conversion,
      relativeTo: relative.relativeTo,
      basis: "declared" as const,
      basisNote: "declared by the owner for this offer",
    };
  }
  /**
   * Nothing declared. An estimate for the same offer is better than a floor, and is marked
   * as an estimate everywhere it travels.
   */
  if (estimate && estimate.offer.trim().toLowerCase() === (offerKey ?? "").trim().toLowerCase()) {
    // Relative to the best *declared* offer when one exists, otherwise to itself: without any
    // declared figure there is no site-wide scale, so the estimate is its own reference and
    // every estimated row on such a site is comparable to the others by construction.
    const best = declared.length > 0
      ? Math.max(...declared.map((entry) => entry.value * entry.conversionRate))
      : estimate.perConversion * estimate.conversionRate;
    const perClick = estimate.perConversion * estimate.conversionRate;
    return {
      relative: best > 0 ? perClick / best : 0,
      currency: estimate.currency,
      offer: estimate.offer,
      perConversion: estimate.perConversion,
      conversionRate: estimate.conversionRate,
      relativeTo: declared.length > 0 ? declared[0].offer : estimate.offer,
      basis: "estimated" as const,
      basisNote: estimate.basisNote,
      limitations: estimate.limitations,
      confidence: estimate.confidence,
      evidenceRefs: estimate.evidenceRefs,
    };
  }
  return {
    basis: "unknown" as const,
    basisNote: offerKey
      ? `no declared or estimated value for the offer "${offerKey}"`
      : "this query belongs to no offer, so nothing states what a visitor is worth",
  };
}
