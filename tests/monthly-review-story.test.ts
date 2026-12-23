import { describe, expect, it } from "vitest";

import { validateMonthlyReview } from "@/lib/reports/monthly-review-analyst";

const CITATIONS: Record<string, number | string> = {
  "trends.site.14.clicks": 21,
  "movers.losers.0.path": "/blog/a",
  "movers.losers.0.current_clicks": 5,
  "movers.losers[path=/blog/a].path": "/blog/a",
  "movers.losers[path=/blog/a].current_clicks": 5,
};

const STORED: Record<string, string> = {
  "/blog/a": "Arriving in Puerto Aventuras the water is calm and the beach is wide open to everyone.",
};

function claim(statement: string, cite: string, value: number | string) {
  return { statement, cite, value };
}

function checklistRows() {
  return [
    { element: "hero_clear", passed: true, note: "The opening names the beach." },
    { element: "internal_problem_named", passed: false, note: "No internal problem is named." },
    { element: "empathy_and_proof", passed: true, note: "A dated source is quoted." },
    { element: "three_step_plan", passed: false, note: "No plan is present." },
    { element: "one_direct_cta", passed: true, note: "One booking link is present." },
    { element: "stakes", passed: false, note: "No stakes are named." },
    { element: "success", passed: false, note: "Success is not shown." },
  ];
}

function review(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    diagnosis: {
      happened: "Clicks fell from 21 to 5 between the two months.",
      year: "The window holds 21 clicks across twelve months.",
      cause: "The page lost its answer and its dated source.",
      attribution: "Us: the opening was rewritten without the answer.",
      claims: [claim("November earned 21 clicks.", "trends.site.14.clicks", 21)],
    },
    initiatives: [
      {
        key: "recover-a",
        title: "Recover the safety page",
        outcome: "The safety post answers its own query.",
        pages: ["/blog/a"],
        evidence: [claim("November earned 21 clicks.", "trends.site.14.clicks", 21)],
        priority: "It lost the most clicks.",
        done_when: "The first screen answers the safety question.",
        success_measure: "Position 1-3 for 28 days.",
        review_date: "2027-01-15",
        size: "medium",
      },
      {
        key: "prune-b",
        title: "Prune the archive",
        outcome: "Decide the archive page.",
        pages: ["/old"],
        evidence: [claim("November earned 21 clicks.", "trends.site.14.clicks", 21)],
        priority: "Archive pages consume crawl budget.",
        done_when: "The archive page has a decision.",
        success_measure: "Archive page count falls.",
        review_date: "2027-01-15",
        size: "small",
      },
      {
        key: "keep-c",
        title: "Keep the healthy page",
        outcome: "Do not disturb the healthy page.",
        pages: ["/keep"],
        evidence: [claim("November earned 21 clicks.", "trends.site.14.clicks", 21)],
        priority: "Maintenance only.",
        done_when: "The page keeps its position.",
        success_measure: "Clicks hold.",
        review_date: "2027-01-15",
        size: "small",
      },
    ],
    interventions: [
      {
        initiative_key: "recover-a",
        target_page: "/blog/a",
        segment_key: "families",
        sb7_element: "internal_problem_named",
        card_ids: [],
        disposition: "implement",
        target_check: {
          operation: "update",
          owner: "/blog/a",
          quote: "Arriving in Puerto Aventuras the water is calm",
          gap: "The opening omits the internal problem and the answer.",
        },
        change: "Rewrite the opening to name the internal problem and answer the safety question.",
        title: "Rewrite the safety opening",
        type: "O1_winnable_rank",
        dimension: "content",
        evidence_class: "measured",
        rationale: claim("The page earned 5 clicks in the current window.", "movers.losers[path=/blog/a].current_clicks", 5),
        done_when: "The first screen names the internal problem and answers the query.",
        measure: "Clicks to /blog/a from non-brand queries.",
        baseline: { cite: "movers.losers[path=/blog/a].current_clicks", value: 5, window: "2026-09-19..2026-12-17" },
        missing_facts: [],
      },
      {
        initiative_key: "prune-b",
        target_page: "/old",
        segment_key: "families",
        sb7_element: "stakes",
        card_ids: [],
        disposition: "monitor",
        question: "Does the archive decision ship next month?",
        rationale: claim("November earned 21 clicks.", "trends.site.14.clicks", 21),
        done_when: "The archive decision is recorded as delivered.",
        measure: "Clicks to /old in the next window.",
        baseline: { cite: "trends.site.14.clicks", value: 21, window: "2026-12-01..2026-12-17" },
        missing_facts: [],
      },
      {
        initiative_key: "keep-c",
        target_page: "/keep",
        segment_key: "families",
        sb7_element: "success",
        card_ids: [],
        disposition: "monitor",
        question: "Do clicks to /keep remain stable?",
        rationale: claim("November earned 21 clicks.", "trends.site.14.clicks", 21),
        done_when: "A second measurement window is available.",
        measure: "Clicks to /keep over 90 days.",
        baseline: { cite: "trends.site.14.clicks", value: 21, window: "2026-12-01..2026-12-17" },
        missing_facts: [],
      },
    ],
    money_page_checklist: [
      { page: "/blog/a", rows: checklistRows() },
      { page: "/old", rows: checklistRows() },
      { page: "/keep", rows: checklistRows() },
    ],
    not_now: [{ idea: "Rebuild the site", reason: "The loss is concentrated on one page." }],
    last_month_verdict: "There is no earlier review, so there is nothing to measure.",
    quality_findings: [],
    card_placements: [],
    ...overrides,
  };
}

function validate(value: unknown, overrides: Record<string, unknown> = {}) {
  return validateMonthlyReview({
    review: value,
    citations: CITATIONS,
    openCardIds: [],
    storedText: (path) => STORED[path] ?? null,
    qualityFindingsRequired: false,
    interventionsRequired: true,
    storyRequired: true,
    segmentKeys: ["families", "investors"],
    ...overrides,
  });
}

describe("monthly review brandscript story contract", () => {
  it("accepts story fields, a 7-row checklist and computes the score from passed rows", () => {
    const result = validate(review());
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.review?.interventions[0]).toMatchObject({
      segment_key: "families",
      sb7_element: "internal_problem_named",
    });
    const entry = result.review?.money_page_checklist.find((row) => row.page === "/blog/a");
    expect(entry?.score).toBe(3);
    expect(entry?.rows).toHaveLength(7);
  });

  it("requires segment_key, sb7_element and a checklist row on every discussed page for new runs", () => {
    const missing = review({
      interventions: (review().interventions as Array<Record<string, unknown>>).map((entry) => {
        const copy = { ...entry };
        delete copy.segment_key;
        delete copy.sb7_element;
        return copy;
      }),
      money_page_checklist: undefined,
    });
    const result = validate(missing);
    expect(result.ok).toBe(false);
    const messages = result.issues.map((issue) => `${issue.path}: ${issue.message}`);
    expect(messages.some((message) => message.startsWith("interventions.0.segment_key:"))).toBe(true);
    expect(messages.some((message) => message.startsWith("interventions.0.sb7_element:"))).toBe(true);
    expect(messages.some((message) => message.startsWith("money_page_checklist:"))).toBe(true);
  });

  it("rejects an unknown segment key, a missing checklist page and a mismatched score", () => {
    const interventions = review().interventions as Array<Record<string, unknown>>;
    interventions[0]!.segment_key = "unknown-segment";
    const unknown = validate(review({ interventions }));
    expect(unknown.ok).toBe(false);
    expect(unknown.issues.some((issue) => issue.path === "interventions.0.segment_key")).toBe(true);

    const missingPage = validate(review({
      money_page_checklist: (review().money_page_checklist as Array<Record<string, unknown>>).filter(
        (entry) => entry.page !== "/old",
      ),
    }));
    expect(missingPage.ok).toBe(false);
    expect(missingPage.issues.some((issue) => issue.message.includes('discussed money page "/old"'))).toBe(true);

    const score = validate(review({
      money_page_checklist: (review().money_page_checklist as Array<Record<string, unknown>>).map((entry, index) =>
        index === 0 ? { ...entry, score: 7 } : entry,
      ),
    }));
    expect(score.ok).toBe(false);
    expect(score.issues.some((issue) => issue.path === "money_page_checklist.0.score")).toBe(true);
  });

  it("rejects a checklist missing one of the seven SB7 elements", () => {
    const rows = checklistRows().filter((row) => row.element !== "success");
    const result = validate(review({
      money_page_checklist: [{ page: "/blog/a", rows }, { page: "/old", rows: checklistRows() }, { page: "/keep", rows: checklistRows() }],
    }));
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.message.includes('missing SB7 element "success"'))).toBe(true);
  });

  it("still validates a legacy review without story fields when story is not required", () => {
    const legacyInterventions = (review().interventions as Array<Record<string, unknown>>).map((entry) => {
      const copy = { ...entry };
      delete copy.segment_key;
      delete copy.sb7_element;
      return copy;
    });
    const legacy = review({ interventions: legacyInterventions, money_page_checklist: undefined });
    expect(validate(legacy, { storyRequired: false, segmentKeys: undefined }).issues).toEqual([]);
  });
});
