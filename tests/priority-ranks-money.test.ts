import { describe, expect, it } from "vitest";

import { readOfferValues } from "@/lib/funnel/offer-values";
import { computeScore, UNKNOWN_MONEY_FLOOR, VALUE_PER_MONTH_AT_CEILING } from "@/lib/funnel/scoring";
import { intentMultiplier, relativeClickValue, resolveClickValue, type OfferValue } from "@/lib/funnel/value";

/**
 * The priority index ranks money, not hours.
 *
 * Effort was removed because it stopped describing reality: a page is minutes of assisted
 * drafting, not sixteen hours of an agency's calendar. Measured 2026-12-03 at five minutes
 * per page, the old effort term put real rows between 32 and 288 clicks/hour against a
 * 200 ceiling, most of them pinned at the top.
 *
 * What replaces it is the two things the board was always trying to express: what the
 * searcher is doing, and what one of them is worth.
 */

const declaredOffer: OfferValue = { offer: "listing", value: 180_000, currency: "MXN", conversionRate: 0.02 };
const cheapOffer: OfferValue = { offer: "article", value: 0, currency: "MXN", conversionRate: 0 };

const declaredClick = (relative: number) => ({
  relative,
  currency: "MXN",
  offer: "listing",
  perConversion: 180_000,
  conversionRate: 0.02,
  relativeTo: "listing",
  basis: "declared" as const,
  basisNote: "owner, test fixture",
});

/** The same figure, but reasoned to by the assessment rather than declared. */
const estimatedClick = (relative: number) => ({
  relative,
  currency: "MXN",
  offer: "listing",
  perConversion: 180_000,
  conversionRate: 0.02,
  relativeTo: "listing",
  basis: "estimated" as const,
  basisNote: "pricing page states 180,000 MXN",
  limitations: ["excludes repeat business"],
  confidence: "medium" as const,
  evidenceRefs: ["fact:pricing"],
});

function play(
  over: {
    /** Incremental clicks a month, produced by moving impressions through a CTR gap. */
    clicks?: number;
    intent?: "transactional" | "commercial" | "local" | "mixed" | "informational" | "unknown";
    clickValue?: ReturnType<typeof declaredClick> | ReturnType<typeof estimatedClick> | { basis: "unknown"; basisNote: string };
    hours?: number;
    win?: number;
  } = {}
) {
  return computeScore({
    worth: {
      volume: 1_000,
      ctrAtPosition: 0.02,
      businessValue: 0.9,
      businessValueSource: "knowledge",
      volumeSource: "first_party",
      currentPosition: 6,
      targetPosition: 5,
      windowDays: 28,
      // A 2% observed CTR moving to the 4% the target band declares is the gap; the
      // impressions are sized so `clicks` is the monthly upside that gap produces.
      observedCtr: 0.02,
      observedImpressions: (over.clicks ?? 20) / (0.04 - 0.02) / (30 / 28),
      intent: over.intent ?? "commercial",
      clickValue: over.clickValue ?? declaredClick(1),
    },
    winProbability: {
      rankDistance: over.win ?? 0.5,
      authorityGap: 0.5,
      pageStrength: 0.5,
      serpCompetition: 0.5,
      playTypeFactor: 0.8,
    },
    winProbabilitySource: {
      rankDistance: "measured",
      authorityGap: "assumed",
      pageStrength: "assumed",
      serpCompetition: "assumed",
      playTypeFactor: "assumed",
    },
    // Still stored, deliberately ignored by the index.
    effort: { playTypeBase: over.hours ?? 4, sizeFactor: 1 },
    evidenceCompleteness: "both",
    freshness: 1,
    stability: 0.9,
  } as never);
}

describe("effort does not reorder the board", () => {
  it("scores the same work identically whatever it costs in hours", () => {
    // A page, a rewrite and a redesign of the same page: same demand, same fight, same
    // money. The hours are a fact about the week, not about which work is worth doing.
    const minutes = play({ hours: 0.1 });
    const day = play({ hours: 8 });
    const fortnight = play({ hours: 80 });
    expect(minutes.scoreValue).toBe(day.scoreValue);
    expect(day.scoreValue).toBe(fortnight.scoreValue);
  });
});

describe("what the searcher is doing", () => {
  it("ranks a commercial query above an informational one at identical demand", () => {
    const commercial = play({ intent: "commercial" });
    const informational = play({ intent: "informational" });
    expect(commercial.scoreValue).toBeGreaterThan(informational.scoreValue);
  });

  it("ranks the commercial ends of the scale above the reading ends", () => {
    const order = (["transactional", "commercial", "local", "mixed", "informational", "unknown"] as const).map(
      (intent) => ({ intent, multiplier: intentMultiplier(intent).value })
    );
    for (let index = 1; index < order.length; index += 1) {
      expect(order[index - 1].multiplier, `${order[index - 1].intent} vs ${order[index].intent}`).toBeGreaterThanOrEqual(
        order[index].multiplier
      );
    }
    expect(order[0].multiplier).toBeGreaterThan(order[order.length - 1].multiplier * 5);
  });

  it("does not treat an unclassified query as commercial", () => {
    // The failure mode this guards: no cluster must not borrow the multiplier of one that
    // says "somebody is buying".
    expect(intentMultiplier(undefined).source).toBe("unknown");
    expect(intentMultiplier(undefined).value).toBeLessThan(intentMultiplier("commercial").value);
    expect(play({ intent: "unknown" }).scoreValue).toBeLessThan(play({ intent: "commercial" }).scoreValue);
  });
});

describe("what a visitor is worth", () => {
  it("ranks a declared offer above a page nobody has valued", () => {
    expect(play({}).scoreValue).toBeGreaterThan(play({ clickValue: { basis: "unknown", basisNote: "nothing on the site prices a visitor" } }).scoreValue);
  });

  it("ranks the site's best offer above a lesser one", () => {
    expect(play({ clickValue: declaredClick(1) }).scoreValue).toBeGreaterThan(
      play({ clickValue: declaredClick(0.3) }).scoreValue
    );
  });

  it("refuses to turn a value into a per-click figure without a conversion rate", () => {
    // Multiplying a commission by a click count would silently assume every visitor buys.
    expect(resolveClickValue([{ ...declaredOffer, conversionRate: 0 }], "listing")).toEqual({ source: "unknown" });
    expect(resolveClickValue([{ ...declaredOffer, conversionRate: 1.5 }], "listing")).toEqual({ source: "unknown" });
    expect(resolveClickValue([], "listing")).toEqual({ source: "unknown" });
    expect(resolveClickValue([declaredOffer], "something else")).toEqual({ source: "unknown" });
  });

  it("computes a per-click figure from the owner's own arithmetic", () => {
    const resolved = resolveClickValue([declaredOffer], "listing");
    expect(resolved.source).toBe("declared");
    if (resolved.source !== "declared") throw new Error("expected declared");
    // 180,000 × 0.02 = 3,600 per click.
    expect(resolved.perClick).toBe(3_600);
  });

  it("expresses value relative to the site's own best offer, never in a mixed currency", () => {
    const offers: OfferValue[] = [
      declaredOffer,
      { offer: "booking", value: 40_000, currency: "MXN", conversionRate: 0.05 },
    ];
    const listing = resolveClickValue(offers, "listing");
    const booking = resolveClickValue(offers, "booking");
    expect(relativeClickValue(listing, offers).value).toBe(1);
    expect(relativeClickValue(booking, offers).value).toBeCloseTo(2_000 / 3_600, 5);
  });

  it("drops a half-declared offer rather than defaulting it", () => {
    // A malformed entry produces `unknown`, which is honest, while a default produces a
    // ranking built on a number nobody typed.
    expect(readOfferValues({ offers: [{ offer: "listing", value: 180_000, conversionRate: 0.02 }] })).toEqual([]);
    expect(readOfferValues({ offers: [{ offer: "listing", value: 180_000, currency: "MXN" }] })).toEqual([]);
    expect(readOfferValues({ offers: [{ offer: "listing", value: 180_000, currency: "pesos", conversionRate: 0.02 }] })).toEqual([]);
    expect(readOfferValues(undefined)).toEqual([]);
    expect(readOfferValues("not a scope")).toEqual([]);
  });

  it("reads the values out of the same blob the market scope is stored in", () => {
    // Measured while wiring this: reading through `parseMarketScope` returned [] for a
    // tenant that had declared every value, because that parser drops keys it does not know.
    const scope = {
      default: "local",
      offers: [
        { offer: "listing", scope: "local", markets: ["Playa del Carmen"], value: 180_000, currency: "MXN", conversionRate: 0.02 },
      ],
    };
    expect(readOfferValues(scope)).toEqual([declaredOffer]);
  });
});

describe("the scale still says something at both ends", () => {
  it("keeps a declared commercial page with measured winnability clear of an unknown one", () => {
    const strong = play({ clicks: 80, win: 0.8 });
    const weak = play({ clicks: 3, win: 0.2, clickValue: { basis: "unknown", basisNote: "no price" } });
    expect(strong.scoreValue).toBeGreaterThan(weak.scoreValue + 10);
  });

  it("does not pin every row at the ceiling", () => {
    // The defect this replaced: at five minutes per page most rows sat above the old
    // anchor and were indistinguishable. The new anchor has to leave the top reachable
    // and the bottom legible.
    const scores = [3, 9, 40, 80, 200].map((clicks) => play({ clicks }).scoreValue);
    expect(new Set(scores).size).toBe(scores.length);
    expect(Math.max(...scores)).toBeLessThan(100);
  });

  it("states the anchor and the floor it uses", () => {
    // Pinned so a change to either is a deliberate edit with a test attached, not a tweak
    // that silently rescales every board.
    expect(VALUE_PER_MONTH_AT_CEILING).toBe(400);
    expect(UNKNOWN_MONEY_FLOOR).toBe(0.25);
  });
});

describe("an estimate keeps a valued page above an unvalued one", () => {
  /**
   * The owner asked why the AI could not estimate this. It can: the drafting call already
   * reads the target page's text and the business facts, so a price on the page is
   * evidence it can reason from. What it must not do is present that estimate as a
   * measurement, or invent one where the packet shows no price.
   */
  it("ranks an estimated offer above an unknown one at identical demand", () => {
    const valued = play({ clickValue: estimatedClick(1) });
    const unvalued = play({ clickValue: { basis: "unknown" as const, basisNote: "no price on the page" } });
    expect(valued.scoreValue).toBeGreaterThan(unvalued.scoreValue);
  });

  it("ranks a declared figure above an estimate of the same size", () => {
    // A person confirming the number is worth more than a model reading it off a page.
    expect(play({ clickValue: declaredClick(1) }).scoreValue).toBeGreaterThan(
      play({ clickValue: estimatedClick(1) }).scoreValue
    );
  });

  it("still separates two estimated pages by their own prices", () => {
    expect(play({ clickValue: estimatedClick(1) }).scoreValue).toBeGreaterThan(
      play({ clickValue: estimatedClick(0.2) }).scoreValue
    );
  });
});
