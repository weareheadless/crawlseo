import { describe, expect, it } from "vitest";

import { ASSESSMENT_VERSION, computeScore, type ScoreInputs } from "@/lib/funnel/scoring";

function contentGap(volume: number | null): ScoreInputs {
  const measured = volume != null;
  return {
    worth: {
      volume,
      ctrAtPosition: null,
      businessValue: 0.6,
      ...(measured ? { volumeSource: "provider" as const } : {}),
      targetPosition: 10,
      intervention: "create_asset",
      measurement: measured ? "observed_baseline" : "unquantified",
      unmeasured: !measured,
    },
    winProbability: {
      rankDistance: 0.45,
      authorityGap: null,
      pageStrength: null,
      serpCompetition: 0.4,
      playTypeFactor: 0.6,
    },
    effort: { playTypeBase: 16, sizeFactor: 1 },
    evidenceCompleteness: "both",
    freshness: 1,
    stability: 0.8,
  };
}

describe("shared priority precision", () => {
  it("preserves ordered, distinct scores for measured O3 demand while leaving missing demand a hypothesis", () => {
    const scores = [10, 200, 900, 2_400].map((volume) => computeScore(contentGap(volume)).scoreValue);
    expect(new Set(scores).size).toBe(4);
    expect(scores).toEqual([...scores].sort((a, b) => a - b));
    for (const score of scores) {
      expect(score).toBeCloseTo(Math.round(score * 100) / 100, 10);
    }

    const unmeasured = computeScore(contentGap(null));
    expect(unmeasured.evidenceClass).toBe("hypothesis");
    expect(unmeasured.scoreValue).toBeLessThanOrEqual(3);
  });

  it("bumps the assessment version for the changed persisted score precision", () => {
    expect(ASSESSMENT_VERSION).toBe(5);
  });
});
