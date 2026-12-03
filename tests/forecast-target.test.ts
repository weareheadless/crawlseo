import { describe, expect, it } from "vitest";

import { bandFloor, nextPayingPosition } from "@/lib/funnel/forecast-target";
import { assessImpact, ctrCurve, TARGET_POSITION } from "@/lib/funnel/impact";
import { computeScore } from "@/lib/funnel/scoring";

/**
 * A forecast must aim at the step it claims, not at the play's ambition.
 *
 * The click curve is a staircase, so a target two bands away prices two unseen jumps
 * as if both were known. These tests pin the two numbers apart: `TARGET_POSITION` is
 * what the card says we are going for, `nextPayingPosition` is what the forecast is
 * allowed to multiply.
 */
describe("forecast target", () => {
  it("finds the next position the curve actually pays for", () => {
    // The 6–10 band shares one CTR, so every row in it forecasts the same step: #5.
    for (const position of [6, 7, 8, 9, 10]) {
      expect(nextPayingPosition(position), `position ${position}`).toBe(5);
    }
    // 4–5 share 8%, so both step to #3 at 15%.
    expect(nextPayingPosition(4)).toBe(3);
    expect(nextPayingPosition(5)).toBe(3);
    // 11–20 share 1.5% and step to the 6–10 band.
    expect(nextPayingPosition(14)).toBe(10);
  });

  it("is a real improvement in the declared curve, not a guess", () => {
    for (const position of [4, 5, 6, 7, 8, 9, 10, 11, 14, 20, 21, 40]) {
      const target = nextPayingPosition(position);
      expect(target, `position ${position} has no paying step`).not.toBeNull();
      expect(ctrCurve(target!)!).toBeGreaterThan(ctrCurve(position)!);
      // One band, never two: the whole point of the change.
      expect(target!).toBeLessThan(position);
    }
  });

  it("refuses to invent a step where none exists", () => {
    expect(nextPayingPosition(1)).toBeNull();
    expect(nextPayingPosition(null)).toBeNull();
  });

  it("reads the low end of a forecast from the band floor", () => {
    // Reaching #5 is a band, and the far edge of that band is #4.
    expect(bandFloor(5)).toBe(4);
    expect(bandFloor(3)).toBe(2);
    expect(bandFloor(10)).toBe(6);
  });
});

describe("a winnable-rank forecast", () => {
  /**
   * The row that made the case: rank 6, 620 impressions in 28 days, 20 clicks,
   * 480 searches a month. Before the change it claimed 78.2 clicks a month against
   * the 36 it already earned, because the target was #3 (15% CTR) from the 6–10
   * band (4% CTR).
   */
  const row = (targetPosition: number) =>
    computeScore({
      worth: {
        volume: 480,
        ctrAtPosition: 20 / 620,
        businessValue: 0.9,
        businessValueSource: "knowledge",
        volumeSource: "provider",
        currentPosition: 6,
        targetPosition,
        windowDays: 28,
        observedCtr: 20 / 620,
        observedImpressions: 620,
      },
      winProbability: { rankDistance: 0.75, authorityGap: null, pageStrength: 0.5, serpCompetition: 0.5, playTypeFactor: 0.6 },
      effort: { playTypeBase: 6, sizeFactor: 1 },
      evidenceCompleteness: "how",
      freshness: 1,
      stability: 0.8,
    });

  it("does not price a two-band jump as if it were known", () => {
    const oneStep = row(nextPayingPosition(6)!);
    const ambition = row(TARGET_POSITION.O1_winnable_rank);
    expect(oneStep.impact.incrementalClicksPerMonth).not.toBeNull();
    expect(ambition.impact.incrementalClicksPerMonth).not.toBeNull();
    // The ambition is still larger, which is why it is the ambition and not the forecast.
    expect(oneStep.impact.incrementalClicksPerMonth!).toBeLessThan(ambition.impact.incrementalClicksPerMonth!);
  });

  it("forecasts on the same band the play claims", () => {
    const result = row(nextPayingPosition(6)!);
    expect(result.impact.assumptions.targetPosition).toBe(5);
    expect(result.impact.assumptions.targetCtr).toBe(ctrCurve(5));
    // One band up from an observed 3.2% CTR is 8%, not 15%.
    expect(result.impact.assumptions.targetCtr).toBe(0.08);
  });

  it("keeps a positive forecast for every position O1 can detect", () => {
    for (const position of [4, 5, 6, 7, 8, 9, 10]) {
      const assessment = assessImpact({
        volume: 480,
        volumeSource: "provider",
        observedImpressions: 620,
        observedCtr: 20 / 620,
        currentPosition: position,
        targetPosition: nextPayingPosition(position),
        windowDays: 28,
      });
      expect(assessment.kind, `position ${position}`).toBe("measured");
      expect(assessment.incrementalClicksPerMonth, `position ${position}`).toBeGreaterThan(0);
    }
  });
});
