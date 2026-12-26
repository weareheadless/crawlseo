import { describe, expect, it } from "vitest";

import {
  alignReviewInterventions,
  type MonthlyReview,
} from "@/lib/reports/monthly-review-analyst";

function initiative(key: string, pages: string[]) {
  return {
    key,
    title: key,
    outcome: "Outcome",
    pages,
    evidence: [{ statement: "Claim", cite: "trends.site.0.clicks", value: 1 }],
    priority: "Because it comes first.",
    done_when: "Done",
    success_measure: "Measure",
    review_date: "2027-01-17",
    size: "medium" as const,
  };
}

function intervention(initiativeKey: string, targetPage: string) {
  return {
    initiative_key: initiativeKey,
    target_page: targetPage,
    segment_key: "segment",
    sb7_element: "hero_clear" as const,
    card_ids: [],
    disposition: "investigate" as const,
    question: "What is the real cause?",
    rationale: { statement: "Claim", cite: "trends.site.0.clicks", value: 1 },
    done_when: "Done",
    measure: "Measure",
    baseline: { cite: "trends.site.0.clicks", value: 1, window: "2026-09-18..2026-12-17" },
    missing_facts: [],
  };
}

function reviewWith(keys: string[]): MonthlyReview {
  const initiatives = keys.map((key) => (key === "lead-loss" ? initiative(key, ["/lead"]) : initiative(key, ["/blog"])));
  const unique = new Map(initiatives.map((entry) => [entry.key, entry]));
  return {
    diagnosis: { happened: "h", year: "y", cause: "c", attribution: "d", claims: [] },
    initiatives,
    interventions: [...unique.values()].map((entry) => intervention(entry.key, entry.pages[0]!)),
    money_page_checklist: [],
    not_now: [],
    last_month_verdict: "None.",
    quality_findings: [],
    card_placements: [],
    work_advice: [],
  };
}

describe("analyst priority", () => {
  it("keeps a new audience ahead of recovery when the analyst chooses it", () => {
    const keys = ["zero-impressions", "lead-loss"];
    const review = reviewWith(keys);
    review.interventions.reverse();
    const ordered = alignReviewInterventions(review);
    expect(ordered.initiatives.map(entry => entry.key)).toEqual(keys);
    expect(ordered.interventions.map(entry => entry.initiative_key)).toEqual(keys);
    expect(review.interventions[0].initiative_key).toBe("lead-loss");
  });
});
