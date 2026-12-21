import { describe, expect, it, vi } from "vitest";

import {
  decisionReady,
  readReviewDecisionContext,
  reviewDecisionBlocks,
  selectReviewCard,
} from "@/lib/platform/decision-ready";

describe("decision readiness", () => {
  const full = {
    status: "accepted",
    pageUrl: "https://example.com/a",
    newPage: false,
    action: "Rewrite the intro",
    successMeasure: "Position improves by 3 places",
  };

  it("accepts a row that has an actionable status, a page, an action and a measure", () => {
    expect(decisionReady(full)).toBe(true);
    expect(decisionReady({ ...full, status: "detected", pageUrl: null, newPage: true })).toBe(true);
    expect(decisionReady({ ...full, status: "in_progress" })).toBe(true);
  });

  it("refuses a row a prompt would have to invent a field for", () => {
    expect(decisionReady({ ...full, successMeasure: "  " })).toBe(false);
    expect(decisionReady({ ...full, action: null })).toBe(false);
    expect(decisionReady({ ...full, pageUrl: null, newPage: false })).toBe(false);
    expect(decisionReady({ ...full, status: "closed" })).toBe(false);
    expect(decisionReady({ ...full, status: "parked" })).toBe(false);
  });

  it("refuses a row whose decision withholds execution", () => {
    expect(decisionReady({ ...full, recommendationDecision: { critique: { verdict: "drop" } } })).toBe(false);
    expect(decisionReady({ ...full, recommendationDecision: { critique: { verdict: "revise" } } })).toBe(false);
    expect(decisionReady({ ...full, recommendationDecision: { readiness: "needs_investigation" } })).toBe(false);
    expect(
      decisionReady({ ...full, recommendationDecision: { readiness: "actionable", intervention: "investigate" } }),
    ).toBe(false);
    expect(
      decisionReady({ ...full, recommendationDecision: { readiness: "no_action", intervention: "maintain" } }),
    ).toBe(false);
    expect(decisionReady({ ...full, disposition: "monitor" })).toBe(false);
    expect(decisionReady({ ...full, disposition: "investigate" })).toBe(false);
    expect(decisionReady({ ...full, recommendationDecision: { critique: { verdict: "keep" } } })).toBe(true);
    expect(decisionReady({ ...full, status: "in_progress", disposition: "investigate" })).toBe(false);
    expect(
      decisionReady({
        ...full,
        recommendationDecision: null,
        scoreInputs: { worth: { readiness: "needs_investigation" } },
      }),
    ).toBe(false);
    expect(
      decisionReady({
        ...full,
        recommendationDecision: null,
        scoreInputs: { worth: { intervention: "maintain" } },
      }),
    ).toBe(false);
    expect(decisionReady({ ...full, reviewBlocked: true })).toBe(false);
  });

  it("links only explicit investigate/monitor card ids from the review", () => {
    const blocks = reviewDecisionBlocks({
      interventions: [
        { disposition: "implement", card_ids: ["implemented"] },
        { disposition: "investigate", card_ids: ["investigated", "  "] },
        { disposition: "monitor", card_ids: ["monitored"] },
        { disposition: "monitor", card_ids: ["investigated"] },
        { disposition: "monitor" },
        { disposition: "monitor", card_ids: "not-an-array" },
      ],
    });
    expect([...blocks.entries()]).toEqual([
      ["investigated", "investigate"],
      ["monitored", "monitor"],
    ]);
    expect(reviewDecisionBlocks(null).size).toBe(0);
    expect(reviewDecisionBlocks({ interventions: "nope" }).size).toBe(0);
  });

  it("selects one executable policy for structured reviews without heuristics", async () => {
    const context = await readReviewDecisionContext(
      {
        monthlySiteReview: {
          findFirst: vi.fn().mockResolvedValue({
            id: "review-1",
            review: {
              interventions: [
                {
                  initiative_key: "recover",
                  target_page: "/blog/a",
                  type: "O1_winnable_rank",
                  disposition: "implement",
                  card_ids: ["raw-support"],
                },
                {
                  initiative_key: "recover",
                  target_page: "/blog/b",
                  disposition: "investigate",
                  card_ids: ["raw-investigate"],
                },
              ],
            },
          }),
        },
        monthlyInitiative: { findMany: vi.fn().mockResolvedValue([]) },
      },
      { projectId: "p1", siteId: "s1" },
    );
    const monthlyDecision = {
      schemaVersion: "monthly-intervention/1",
      source: "monthly-review",
      reviewId: "review-1",
      initiativeKey: "recover",
      type: "O1_winnable_rank",
      disposition: "implement",
      readiness: "actionable",
      change: "Rewrite the opening",
      success: { measure: "Clicks rise" },
      target: { url: "https://example.test/blog/a", newAsset: false, section: null },
    };
    const current = selectReviewCard(context, {
      id: "monthly-current",
      status: "detected",
      initiativeId: "init-1",
      detectedBy: "monthly-review",
      recommendationDecision: monthlyDecision,
      scoreInputs: {},
    });
    expect(current).toMatchObject({ executable: true, groupedAction: true, excludedReason: null });

    const stale = selectReviewCard(context, {
      id: "monthly-stale",
      status: "detected",
      initiativeId: "init-1",
      detectedBy: "monthly-review",
      recommendationDecision: { ...monthlyDecision, reviewId: "review-old" },
      scoreInputs: {},
    });
    expect(stale).toMatchObject({ executable: false, groupedAction: false, excludedReason: "superseded_monthly_decision" });

    const noExplicitMatch = selectReviewCard(context, {
      id: "monthly-no-match",
      status: "detected",
      initiativeId: "init-1",
      detectedBy: "monthly-review",
      recommendationDecision: { ...monthlyDecision, initiativeKey: undefined },
      scoreInputs: {},
    });
    expect(noExplicitMatch).toMatchObject({ executable: false, groupedAction: false });

    const rawAttached = selectReviewCard(context, {
      id: "raw-attached",
      status: "detected",
      initiativeId: "init-1",
      detectedBy: "crawler-detector",
      recommendationDecision: { action: "Rewrite", successMeasure: "Clicks rise" },
      scoreInputs: {},
    });
    expect(rawAttached).toMatchObject({ executable: false, groupedAction: false, excludedReason: "raw_attached_signal" });

    const independent = selectReviewCard(context, {
      id: "weekly-independent",
      status: "detected",
      initiativeId: null,
      detectedBy: "weekly-refresh",
      recommendationDecision: { action: "Refresh the title", successMeasure: "Clicks rise" },
      scoreInputs: {},
    });
    expect(independent).toMatchObject({ executable: true, groupedAction: false, excludedReason: null });

    const acceptedAttached = selectReviewCard(context, {
      id: "accepted-attached",
      status: "accepted",
      initiativeId: "init-1",
      detectedBy: "crawler-detector",
      recommendationDecision: { action: "Rewrite", successMeasure: "Clicks rise" },
      scoreInputs: {},
    });
    expect(acceptedAttached).toMatchObject({ executable: true, groupedAction: false, excludedReason: null });

    const blocked = selectReviewCard(context, {
      id: "raw-investigate",
      status: "in_progress",
      initiativeId: null,
      detectedBy: "crawler-detector",
      recommendationDecision: { action: "Rewrite", successMeasure: "Clicks rise" },
      scoreInputs: {},
    });
    expect(blocked).toMatchObject({ executable: false, reviewBlocked: true, excludedReason: "review_blocked" });
  });
});
