import { describe, expect, it } from "vitest";

import {
  orderMonthlyReviewDeterministically,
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

describe("deterministic review ordering", () => {
  const pack = {
    ga4: { lead_pages: [{ page: "/lead" }] },
    movers: {
      losers: [
        { url: "https://example.com/lead", path: "/lead", segment: "service", delta_clicks: -25, baseline_impressions: 500, current_impressions: 300 },
        { url: "https://example.com/blog", path: "/blog", segment: "blog", delta_clicks: -90, baseline_impressions: 900, current_impressions: 200 },
      ],
      winners: [],
    },
    pages: { inventory: [] },
  };

  it("orders initiatives by lead/money loss, then click loss, impression loss and key", () => {
    const forward = orderMonthlyReviewDeterministically(reviewWith(["lead-loss", "blog-loss"]), pack);
    const reversed = orderMonthlyReviewDeterministically(reviewWith(["blog-loss", "lead-loss"]), pack);
    // Both initiative keys use the same /blog or /lead pages by key in the fixture.
    const sortedKeys = (review: MonthlyReview) => review.initiatives.map((entry) => entry.key);
    expect(sortedKeys(forward)[0]).toBe("lead-loss");
    expect(sortedKeys(reversed)[0]).toBe("lead-loss");
    expect(sortedKeys(forward)).toEqual(sortedKeys(reversed));
    expect(forward.interventions.map((entry) => entry.initiative_key)).toEqual(
      sortedKeys(forward),
    );
  });

  it("ties on equal measured loss by initiative key", () => {
    const review = reviewWith(["z-initiative", "a-initiative"]);
    const ordered = orderMonthlyReviewDeterministically(review, { movers: { losers: [], winners: [] }, pages: { inventory: [] } });
    expect(ordered.initiatives.map((entry) => entry.key)).toEqual(["a-initiative", "z-initiative"]);
  });
});
