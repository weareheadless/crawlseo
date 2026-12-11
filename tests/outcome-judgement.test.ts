import { describe, expect, it, vi } from "vitest";

import {
  OUTCOME_MIN_IMPRESSIONS,
  arithmeticVerdict,
  judgeOutcome,
  meetsEvidenceBar,
  type OutcomeEvidence,
} from "@/lib/funnel/outcome-judgement";

/**
 * The judgement's contract.
 *
 * These pin what the model may and may not decide, and what code refuses regardless of
 * what it says. They deliberately do not test the model's SEO taste: that is reviewed by
 * reading real verdicts, not by asserting a preferred answer.
 */

const evidence = (over: Partial<OutcomeEvidence> = {}): OutcomeEvidence => ({
  siteDomain: "oursite.com",
  title: "Rewrite the Puerto Morelos condos page",
  action: "Point the page at the queries it already ranks for",
  successMeasure: "More clicks from the local under-$200K searches",
  lane: "content_business",
  query: "puerto morelos condos",
  url: "https://oursite.com/puerto-morelos-condos",
  daysSinceDelivery: 30,
  baseline: { position: 13.24, impressions: 434, clicks: 3, observedAt: new Date("2026-11-18T00:00:00Z") },
  after: { position: 15.36, impressions: 437, clicks: 1, observedAt: new Date("2026-12-01T00:00:00Z") },
  positionDelta: -2.12,
  competitor: { domain: "rival.com", positionBefore: 9, positionAfter: 8, delta: 1 },
  retrospectiveBaseline: false,
  measuredOn: "query",
  ...over,
});

describe("the evidence bar is arithmetic", () => {
  it("refuses a directional verdict when both windows are below the bar", () => {
    const result = meetsEvidenceBar({ baselineImpressions: 4, afterImpressions: 3 });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain(String(OUTCOME_MIN_IMPRESSIONS));
  });

  it("accepts when either window clears the bar", () => {
    expect(meetsEvidenceBar({ baselineImpressions: 434, afterImpressions: 3 }).ok).toBe(true);
  });

  it("treats missing impressions as zero rather than as sufficient", () => {
    expect(meetsEvidenceBar({ baselineImpressions: null, afterImpressions: null }).ok).toBe(false);
  });
});

describe("the arithmetic classification is an input, not the answer", () => {
  it("names the direction at the declared threshold", () => {
    expect(arithmeticVerdict(3, 3)).toBe("improved");
    expect(arithmeticVerdict(-3, 3)).toBe("declined");
    expect(arithmeticVerdict(2.9, 3)).toBe("unchanged");
  });

  it("cannot classify a missing delta", () => {
    expect(arithmeticVerdict(null, 3)).toBe("inconclusive");
  });
});

describe("the model decides the verdict", () => {
  it("accepts a verdict that contradicts the arithmetic but is well argued", async () => {
    // A 2-place improvement on 900 impressions, judged a win while the arithmetic band
    // would call it unchanged. The model saw the traffic and the competitor's fall.
    const judged = await judgeOutcome(
      evidence({
        positionDelta: 2,
        baseline: { position: 9, impressions: 900, clicks: 12, observedAt: new Date("2026-11-18T00:00:00Z") },
        after: { position: 7, impressions: 950, clicks: 20, observedAt: new Date("2026-12-01T00:00:00Z") },
        competitor: { domain: "rival.com", positionBefore: 6, positionAfter: 11, delta: -5 },
      }),
      {
        minMove: 3,
        judge: async () => ({
          verdict: "improved",
          confidence: "medium",
          reasoning: "Gained two places while the competitor ahead fell five, on stable traffic.",
          whatWouldSettleIt: null,
        }),
      }
    );
    expect(judged.verdict).toBe("improved");
    expect(judged.arithmeticVerdict).toBe("unchanged");
    expect(judged.unjudged).toBe(false);
  });

  it("accepts inconclusive as a real answer for thin evidence", async () => {
    const judged = await judgeOutcome(
      evidence({
        baseline: { position: 100, impressions: 1, clicks: 0, observedAt: new Date("2026-11-18T00:00:00Z") },
        after: { position: 59, impressions: 3, clicks: 0, observedAt: new Date("2026-12-01T00:00:00Z") },
        positionDelta: 41,
      }),
      {
        minMove: 3,
        judge: async () => ({
          verdict: "inconclusive",
          confidence: "low",
          reasoning: "A 41-place jump on one and three impressions is the average moving, not a result.",
          whatWouldSettleIt: "At least a hundred impressions before and after.",
        }),
      }
    );
    expect(judged.verdict).toBe("inconclusive");
    expect(judged.whatWouldSettleIt).toContain("hundred impressions");
  });
});

describe("code refuses what the model may not decide", () => {
  it("refuses verified_win, which is a person's confirmation", async () => {
    const judged = await judgeOutcome(evidence(), {
      minMove: 3,
      judge: async () => ({
        verdict: "verified_win",
        confidence: "high",
        reasoning: "It clearly worked.",
        whatWouldSettleIt: null,
      }),
    });
    expect(judged.unjudged).toBe(true);
    expect(judged.verdict).toBe("inconclusive");
    expect(judged.reasoning).toContain("person's confirmation");
  });

  it("refuses a win below the evidence bar, and asks once more with the reason", async () => {
    const seen: Array<string | undefined> = [];
    const judged = await judgeOutcome(
      evidence({
        baseline: { position: 100, impressions: 2, clicks: 0, observedAt: new Date("2026-11-18T00:00:00Z") },
        after: { position: 60, impressions: 1, clicks: 0, observedAt: new Date("2026-12-01T00:00:00Z") },
        positionDelta: 40,
      }),
      {
        minMove: 3,
        judge: async (input) => {
          seen.push(input.retryReason);
          if (!input.retryReason) {
            return { verdict: "improved", confidence: "high", reasoning: "Up 40 places.", whatWouldSettleIt: null };
          }
          return {
            verdict: "inconclusive",
            confidence: "low",
            reasoning: "Two impressions cannot support a win.",
            whatWouldSettleIt: "A later window with real traffic.",
          };
        },
      }
    );
    expect(seen).toHaveLength(2);
    expect(seen[1]).toContain("Too little traffic");
    expect(judged.verdict).toBe("inconclusive");
  });

  it("refuses an invented verdict word", async () => {
    const judged = await judgeOutcome(evidence(), {
      minMove: 3,
      judge: async () => ({ verdict: "probably_fine", confidence: "high", reasoning: "Sure.", whatWouldSettleIt: null }),
    });
    expect(judged.unjudged).toBe(true);
    expect(judged.verdict).toBe("inconclusive");
  });

  it("requires a reason", async () => {
    const judged = await judgeOutcome(evidence(), {
      minMove: 3,
      judge: async () => ({ verdict: "unchanged", confidence: "high", reasoning: "", whatWouldSettleIt: null }),
    });
    expect(judged.unjudged).toBe(true);
    expect(judged.reasoning).toContain("reasoning is required");
  });

  it("downgrades an unknown confidence rather than trusting it", async () => {
    const judged = await judgeOutcome(evidence(), {
      minMove: 3,
      judge: async () => ({
        verdict: "unchanged",
        confidence: "absolute-certainty",
        reasoning: "Held position on steady traffic.",
        whatWouldSettleIt: null,
      }),
    });
    expect(judged.confidence).toBe("low");
    expect(judged.verdict).toBe("unchanged");
  });

  it("reports a provider failure as unjudged, never as a verdict", async () => {
    const judged = await judgeOutcome(evidence(), {
      minMove: 3,
      judge: async () => {
        throw new Error("The model is rate-limited (HTTP 429)");
      },
    });
    expect(judged.unjudged).toBe(true);
    expect(judged.verdict).toBe("inconclusive");
    expect(judged.reasoning).toContain("429");
  });
});

describe("no model is reported, not defaulted", () => {
  it("returns unjudged when no judge is supplied and no model is configured", async () => {
    const saved = process.env.CONTENT_LLM_API_KEY;
    delete process.env.CONTENT_LLM_API_KEY;
    delete process.env.OPENAI_API_KEY;
    // Without a host chain either, so the test proves the unconfigured path and
    // not the balance of whichever account happens to answer today.
    vi.stubEnv("LLM_ENV_FILE", "/nonexistent/llm.env");
    try {
      const judged = await judgeOutcome(evidence(), { minMove: 3 });
      expect(judged.unjudged).toBe(true);
      expect(judged.verdict).toBe("inconclusive");
      expect(judged.model).toBeNull();
      expect(judged.reasoning).toContain("No judgement model is configured");
    } finally {
      vi.unstubAllEnvs();
      if (saved != null) process.env.CONTENT_LLM_API_KEY = saved;
    }
  });
});
