import { describe, expect, it, vi } from "vitest";

import {
  EVIDENCE_CLASSES,
  OPPORTUNITY_DIMENSIONS,
  OPPORTUNITY_TYPES,
  staleEvidenceFromPack,
  validateMonthlyInterventions,
  type InterventionValidationInput,
} from "@/lib/reports/monthly-interventions";
import { runMonthlyReview, validateMonthlyReview } from "@/lib/reports/monthly-review-analyst";

const mocks = vi.hoisted(() => ({
  chatJson: vi.fn(),
  fetchGoogleSerp: vi.fn(),
}));

vi.mock("@/lib/ai/chat", () => ({ chatJson: mocks.chatJson }));
vi.mock("@/lib/dataforseo/serp", () => ({ fetchGoogleSerp: mocks.fetchGoogleSerp }));

const CITATIONS: Record<string, number | string | boolean> = {
  "trends.site.14.clicks": 21,
  "trends.site.14.impressions": 270,
  "movers.losers[url=https://example.com/blog/a].current_clicks": 5,
  "movers.losers[url=https://example.com/blog/a].delta_clicks": -16,
  "page_text.crawl_finished_at": "2026-12-16T00:00:00.000Z",
  "page_text.pages.0.path": "/blog/a",
  "site_changes.covers_period_start": false,
};

const INITIATIVES = [
  { key: "recover-a", pages: ["/blog/a", "/blog/b"] },
  { key: "prune-archive", pages: ["/old"] },
];

const OPEN_CARDS = ["card-1", "card-2", "card-3"];

const PLACEMENTS = [
  { card_id: "card-1", placement: "attached", initiative_key: "recover-a" },
  { card_id: "card-2", placement: "attached", initiative_key: "recover-a" },
  { card_id: "card-3", placement: "closed" },
];

type DraftIntervention = {
  target_check?: { operation: string; owner: string; quote: string; gap: string };
  initiative_key: string;
  target_page: string;
  card_ids: string[];
  disposition: string;
  change?: string;
  question?: string;
  title?: string;
  type?: string;
  dimension?: string;
  evidence_class?: string;
  rationale: { statement: string; cite: string; value: number | string | boolean };
  done_when: string;
  measure: string;
  baseline: { cite: string; value: number | string | boolean; window: string };
  missing_facts: string[];
};

function intervention(overrides: Partial<DraftIntervention> = {}): DraftIntervention {
  return {
    initiative_key: "recover-a",
    target_page: "/blog/a",
    card_ids: ["card-1"],
    disposition: "implement",
    change: "Rewrite the opening to answer the safety question with a dated source.",
    title: "Rewrite the safety guide opening",
    type: "O1_winnable_rank",
    dimension: "content",
    evidence_class: "measured",
    rationale: {
      statement: "The page earned 5 clicks in the current window.",
      cite: "movers.losers[url=https://example.com/blog/a].current_clicks",
      value: 5,
    },
    done_when: "The first screen answers the question and cites a dated source.",
    measure: "Clicks to /blog/a from non-brand queries over 90 days.",
    baseline: {
      cite: "movers.losers[url=https://example.com/blog/a].current_clicks",
      value: 5,
      window: "2026-09-18..2026-12-17",
    },
    missing_facts: [],
    ...overrides,
  };
}

function validInterventions(): DraftIntervention[] {
  return [
    intervention(),
    intervention({
      target_page: "/blog/b",
      card_ids: [],
      disposition: "investigate",
      change: undefined,
      title: undefined,
      type: undefined,
      dimension: undefined,
      evidence_class: undefined,
      question: "Does /blog/b still contain the old year in its opening paragraph?",
      rationale: {
        statement: "The site earned 270 impressions in the last month.",
        cite: "trends.site.14.impressions",
        value: 270,
      },
      done_when: "The current stored copy is checked for the stale year.",
      measure: "Days until the verification answer is recorded.",
      baseline: {
        cite: "trends.site.14.impressions",
        value: 270,
        window: "2026-11-01..2026-12-17",
      },
      missing_facts: ["current stored copy of /blog/b"],
    }),
    intervention({
      initiative_key: "prune-archive",
      target_page: "/old",
      card_ids: [],
      disposition: "monitor",
      change: undefined,
      title: undefined,
      type: undefined,
      dimension: undefined,
      evidence_class: undefined,
      question: "Does /old regain any clicks next month?",
      rationale: {
        statement: "The month had 21 clicks.",
        cite: "trends.site.14.clicks",
        value: 21,
      },
      done_when: "A second measurement window is available.",
      measure: "Clicks to /old in the next window.",
      baseline: {
        cite: "trends.site.14.clicks",
        value: 21,
        window: "2026-11-01..2026-11-30",
      },
      missing_facts: [],
    }),
  ];
}

function validate(
  interventions: unknown,
  overrides: Partial<InterventionValidationInput> = {}
) {
  return validateMonthlyInterventions({
    interventions,
    initiatives: INITIATIVES,
    openCardIds: OPEN_CARDS,
    placements: PLACEMENTS,
    citations: CITATIONS,
    ...overrides,
  });
}

function messages(result: ReturnType<typeof validate>): string[] {
  return result.issues.map((issue) => issue.message);
}

describe("validateMonthlyInterventions", () => {
  it("accepts interventions covering every initiative page, including missing work with no card", () => {
    const result = validate(validInterventions());
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.interventions).toHaveLength(3);
    expect(result.interventions[0]).toMatchObject({
      initiative_key: "recover-a",
      target_page: "/blog/a",
      card_ids: ["card-1"],
      disposition: "implement",
      title: "Rewrite the safety guide opening",
      type: "O1_winnable_rank",
      dimension: "content",
      evidence_class: "measured",
    });
    expect(result.interventions[1]).toMatchObject({
      target_page: "/blog/b",
      card_ids: [],
      disposition: "investigate",
      missing_facts: ["current stored copy of /blog/b"],
    });
  });

  it("requires interventions on new runs and still accepts legacy reviews without them", () => {
    expect(validate(undefined, { required: true }).ok).toBe(false);
    expect(messages(validate(undefined, { required: true }))[0]).toContain("structured interventions are required");
    expect(validate(undefined, { required: false })).toEqual({ ok: true, issues: [], interventions: [] });
    expect(validate(undefined)).toEqual({ ok: true, issues: [], interventions: [] });
  });

  it("requires every page of every initiative to be covered", () => {
    const missingPage = validInterventions().filter((entry) => entry.target_page !== "/blog/b");
    const result = validate(missingPage);
    expect(result.ok).toBe(false);
    expect(messages(result)).toContain('initiative "recover-a" page "/blog/b" is not covered by an intervention');
  });

  it("rejects unknown initiative keys and target pages outside the initiative's pages", () => {
    const unknownKey = validInterventions();
    unknownKey[0]!.initiative_key = "no-such-initiative";
    expect(messages(validate(unknownKey))).toContain('"no-such-initiative" is not an initiative key');

    const unknownTarget = validInterventions();
    unknownTarget[0]!.target_page = "/blog/not-listed";
    const result = validate(unknownTarget);
    expect(result.ok).toBe(false);
    expect(messages(result)).toContain('"/blog/not-listed" is not one of the pages of initiative "recover-a"');

    // Locale and query parameters stay distinct; no semantic joining happens.
    const locale = validInterventions();
    locale[0]!.target_page = "/es/blog/a";
    expect(messages(validate(locale)).some((message) => message.includes("is not one of the pages"))).toBe(true);
  });

  it("rejects unknown, unplaced, closed or wrong-initiative supporting cards", () => {
    const unknown = validInterventions();
    unknown[0]!.card_ids = ["card-9"];
    expect(messages(validate(unknown))).toContain('"card-9" is not an open card');

    const closed = validInterventions();
    closed[0]!.card_ids = ["card-3"];
    expect(messages(validate(closed)).some((message) => message.includes('placed "closed"'))).toBe(true);

    const wrongInitiative = validInterventions();
    wrongInitiative[2]!.card_ids = ["card-2"];
    expect(messages(validate(wrongInitiative)).some((message) => message.includes('attached to "recover-a", not "prune-archive"'))).toBe(true);

    const unplaced = validInterventions();
    unplaced[0]!.card_ids = ["card-2"];
    const result = validate(unplaced, {
      placements: [{ card_id: "card-1", placement: "attached", initiative_key: "recover-a" }],
    });
    expect(messages(result).some((message) => message.includes("has no attached placement"))).toBe(true);
  });

  it("does not allow one card to be executed by two interventions", () => {
    const repeated = validInterventions();
    repeated[1]!.card_ids = ["card-1"];
    const result = validate(repeated);
    expect(result.ok).toBe(false);
    expect(messages(result).some((message) => message.includes('card "card-1" is already executed by'))).toBe(true);

    const duplicateInOne = validInterventions();
    duplicateInOne[0]!.card_ids = ["card-1", "card-1"];
    expect(messages(validate(duplicateInOne)).some((message) => message.includes("listed more than once"))).toBe(true);
  });

  it("rejects conflicting dispositions for the same explicit target page", () => {
    const conflicting = [
      ...validInterventions(),
      intervention({
        target_page: "/blog/a",
        card_ids: [],
        disposition: "monitor",
        change: undefined,
        title: undefined,
        type: undefined,
        dimension: undefined,
        evidence_class: undefined,
        question: "Is /blog/a still losing clicks?",
      }),
    ];
    const result = validate(conflicting);
    expect(result.ok).toBe(false);
    expect(messages(result).some((message) => message.includes('target page "/blog/a" has conflicting dispositions'))).toBe(true);
  });

  it("requires a precise change for implement and a precise question for investigate/monitor", () => {
    const noChange = validInterventions();
    delete noChange[0]!.change;
    expect(messages(validate(noChange))).toContain("a precise change is required for an implement intervention");

    const noQuestion = validInterventions();
    delete noQuestion[1]!.question;
    expect(messages(validate(noQuestion))).toContain("a precise question is required for an investigate intervention");

    const badMonitor = validInterventions();
    delete badMonitor[2]!.question;
    expect(messages(validate(badMonitor))).toContain("a precise question is required for a monitor intervention");

    const badDisposition = validInterventions();
    badDisposition[0]!.disposition = "execute";
    expect(messages(validate(badDisposition))).toContain("disposition must be implement, investigate or monitor");
  });

  it("requires explicit ordinary-opportunity fields for implement and rejects invented enum values", () => {
    for (const field of ["title", "type", "dimension", "evidence_class"] as const) {
      const missing = validInterventions();
      delete missing[0]![field];
      const result = validate(missing);
      expect(result.ok).toBe(false);
      expect(result.issues.some((issue) => issue.path === `interventions.0.${field}`)).toBe(true);
    }

    const invented = validInterventions();
    invented[0]!.type = "O99_made_up";
    invented[0]!.dimension = "social";
    invented[0]!.evidence_class = "proven";
    const result = validate(invented);
    expect(result.issues.map((issue) => issue.path)).toEqual(
      expect.arrayContaining([
        "interventions.0.type",
        "interventions.0.dimension",
        "interventions.0.evidence_class",
      ])
    );
  });

  it("verifies rationale and baseline citations against the pack", () => {
    const badRationalePath = validInterventions();
    badRationalePath[0]!.rationale.cite = "trends.site.14.clickss";
    expect(messages(validate(badRationalePath)).some((message) => message.includes("is not a path in the pack"))).toBe(true);

    const badRationaleValue = validInterventions();
    badRationaleValue[0]!.rationale.value = 99;
    expect(messages(validate(badRationaleValue)).some((message) => message.includes("the pack has 5 at"))).toBe(true);

    const badBaseline = validInterventions();
    badBaseline[0]!.baseline.value = 16;
    badBaseline[0]!.baseline.window = "";
    const result = validate(badBaseline);
    expect(messages(result).some((message) => message.includes("the pack has 5 at"))).toBe(true);
    expect(result.issues.some((issue) => issue.path === "interventions.0.baseline.window")).toBe(true);
  });

  it("verifies boolean rationale and baseline values against the pack", () => {
    const booleanCited = validInterventions();
    booleanCited[0]!.disposition = "investigate";
    booleanCited[0]!.question = "Does the stored crawl record reach the period start?";
    delete booleanCited[0]!.title;
    delete booleanCited[0]!.type;
    delete booleanCited[0]!.dimension;
    delete booleanCited[0]!.evidence_class;
    booleanCited[0]!.rationale = {
      statement: "The stored crawl record does not reach the period start.",
      cite: "site_changes.covers_period_start",
      value: false,
    };
    booleanCited[0]!.baseline = {
      cite: "site_changes.covers_period_start",
      value: false,
      window: "2026-11-01..2026-12-17",
    };
    const result = validate(booleanCited);
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);

    const invented = validInterventions();
    invented[0]!.rationale = {
      statement: "The stored crawl record reaches the period start.",
      cite: "site_changes.covers_period_start",
      value: true,
    };
    const rejected = validate(invented);
    expect(rejected.ok).toBe(false);
    expect(messages(rejected)).toContain("the pack has false at site_changes.covers_period_start, not true");
  });

  it("requires missing_facts as an array and accepts an empty one", () => {
    const missing = validInterventions();
    delete (missing[0] as Partial<DraftIntervention>).missing_facts;
    expect(validate(missing).issues.some((issue) => issue.path === "interventions.0.missing_facts")).toBe(true);

    const blank = validInterventions();
    blank[0]!.missing_facts = ["  "];
    expect(validate(blank).issues.some((issue) => issue.path === "interventions.0.missing_facts.0")).toBe(true);

    expect(validate(validInterventions()).ok).toBe(true);
  });

  it("rejects an implement intervention that carries missing facts", () => {
    const result = validate(
      validInterventions().map((entry, index) =>
        index === 0 ? { ...entry, missing_facts: ["current price list"] } : entry
      )
    );
    expect(result.ok).toBe(false);
    expect(messages(result)).toContain("an implement intervention cannot carry missing_facts; investigate the missing facts first");

    const investigate = validInterventions();
    investigate[0]!.disposition = "investigate";
    investigate[0]!.question = "What is the current price list?";
    investigate[0]!.missing_facts = ["current price list"];
    expect(validate(investigate).issues.some((issue) => issue.message.includes("cannot carry missing_facts"))).toBe(false);
  });

  it("rejects duplicate implement decisions for the same initiative and target page", () => {
    const duplicate = [
      ...validInterventions(),
      intervention({
        target_page: "/blog/a",
        card_ids: [],
      }),
    ];
    const result = validate(duplicate);
    expect(result.ok).toBe(false);
    expect(messages(result)).toContain('duplicate implement intervention for initiative "recover-a" target page "/blog/a"');
  });

  it("protects accepted and in-progress cards from being reissued as implement", () => {
    for (const status of ["accepted", "in_progress"]) {
      const result = validate(validInterventions(), { cardStatuses: { "card-1": status } });
      expect(result.ok).toBe(false);
      expect(messages(result).some((message) => message.includes(`already ${status}; it must not be reissued as implement`))).toBe(true);
    }

    const investigate = validInterventions();
    investigate[0]!.disposition = "investigate";
    investigate[0]!.question = "Did the accepted change ship as described?";
    delete investigate[0]!.title;
    delete investigate[0]!.type;
    delete investigate[0]!.dimension;
    delete investigate[0]!.evidence_class;
    const allowed = validate(investigate, { cardStatuses: { "card-1": "accepted" } });
    expect(allowed.issues.some((issue) => issue.message.includes("reissued as implement"))).toBe(false);

    // A detected card is still executable.
    expect(validate(validInterventions(), { cardStatuses: { "card-1": "detected" } }).ok).toBe(true);
  });

  it("does not allow a card with an unresolved critique drop/revise to be implemented", () => {
    for (const verdict of ["revise", "drop"]) {
      const result = validate(validInterventions(), { cardCritiques: { "card-1": verdict } });
      expect(result.ok).toBe(false);
      expect(messages(result).some((message) => message.includes(`unresolved critique verdict "${verdict}"`))).toBe(true);
    }

    expect(validate(validInterventions(), { cardCritiques: { "card-1": "keep" } }).ok).toBe(true);

    // An investigation of the same card is not executable work and stays allowed.
    const investigate = validInterventions();
    investigate[0]!.disposition = "investigate";
    investigate[0]!.question = "Did the critique reason still hold after the latest crawl?";
    const allowed = validate(investigate, { cardCritiques: { "card-1": "revise" } });
    expect(allowed.issues.some((issue) => issue.message.includes("unresolved critique"))).toBe(false);
  });

  it("requires stale rationale evidence to be verified with investigate", () => {
    const stale = (cite: string) => cite === "movers.losers[url=https://example.com/blog/a].current_clicks";
    const result = validate(validInterventions(), { staleEvidence: stale });
    expect(result.ok).toBe(false);
    expect(messages(result).some((message) => message.includes('is stale relative to the latest known change or delivery; verify the current state first'))).toBe(true);

    const verified = validInterventions();
    verified[0]!.disposition = "investigate";
    verified[0]!.question = "Does /blog/a still rank for the safety query after the latest crawl?";
    const allowed = validate(verified, { staleEvidence: stale });
    expect(allowed.issues.some((issue) => issue.message.includes("is stale"))).toBe(false);
  });
});

describe("staleEvidenceFromPack", () => {
  it("treats stored page text as stale when there was no crawl inside the review period", () => {
    const noCrawlInPeriod = {
      period: { start: "2026-11-01", end: "2026-12-17" },
      page_text: { crawl_finished_at: "2026-10-20T00:00:00.000Z" },
    };
    const stale = staleEvidenceFromPack(noCrawlInPeriod);
    expect(stale("page_text.pages.0.text", "old copy")).toBe(true);
    expect(stale("trends.site.14.clicks", 21)).toBe(false);

    const crawledInPeriod = {
      period: { start: "2026-11-01", end: "2026-12-17" },
      page_text: { crawl_finished_at: "2026-12-16T00:00:00.000Z" },
    };
    expect(staleEvidenceFromPack(crawledInPeriod)("page_text.pages.0.text", "copy")).toBe(false);
  });

  it("compares evidence freshness with the latest known page change and delivery, not only the period start", () => {
    const months = Array.from({ length: 16 }, (_, index) =>
      new Date(Date.UTC(2025, 8 + index, 1)).toISOString().slice(0, 7)
    );
    const pack = {
      cutoff: "2026-12-17",
      period: { start: "2025-09-01", end: "2026-12-17" },
      trends: {
        months,
        site: months.map((month) => ({
          month,
          clicks: month === "2026-11" ? 21 : 0,
          impressions: month === "2026-12" ? 270 : 0,
          top10_queries: 0,
        })),
      },
      movers: {
        losers: [
          {
            url: "https://example.com/blog/a",
            path: "/blog/a",
            baseline_clicks: 21,
            baseline_window: { start: "2026-06-19", end: "2026-09-16" },
            current_clicks: 5,
            current_window: { start: "2026-09-19", end: "2026-12-17" },
          },
        ],
        winners: [],
      },
      page_text: { crawl_finished_at: "2026-12-10T00:00:00.000Z" },
      site_changes: {
        pairs: [
          {
            from: { date: "2026-12-08" },
            to: { date: "2026-12-15" },
            content_changed_sample: ["/blog/a"],
            added_sample: [],
            removed_sample: [],
            status_changed_sample: [],
            redirect_sample: [],
          },
        ],
      },
      last_month: {
        review_cutoff: "2026-11-20",
        initiatives: [{ key: "recover-a", decision: "accepted", decided_at: "2026-12-12" }],
      },
    };
    const stale = staleEvidenceFromPack(pack, {
      cards: [
        {
          id: "card-1",
          priorExecution: { latestExecution: { createdAt: "2026-12-14T00:00:00.000Z" } },
        },
      ],
    });
    const context = { initiative_key: "recover-a", target_page: "/blog/a", card_ids: ["card-1"] };

    // Stored page text (Dec 10) predates the page change (Dec 15) and card delivery (Dec 14).
    expect(stale("page_text.pages.0.text", "copy", context)).toBe(true);
    // A baseline month ending in September is stale after the December change.
    expect(stale("movers.losers[path=/blog/a].baseline_clicks", 21, context)).toBe(true);
    // The current window ends at the cutoff, after the change and delivery.
    expect(stale("movers.losers[path=/blog/a].current_clicks", 5, context)).toBe(false);

    // A prior accepted initiative with the same key also makes older evidence stale.
    const withoutCard = { initiative_key: "recover-a", target_page: "/blog/other", card_ids: [] };
    expect(stale("page_text.pages.0.text", "copy", withoutCard)).toBe(true); // crawl Dec 10 < accepted Dec 12
    // A trend value for an older month is stale relative to that delivery.
    expect(stale("trends.site[month=2026-08].clicks", 10, withoutCard)).toBe(true);
  });
});

describe("monthly analyst integration", () => {
  const OPEN = ["card-1"];
  const STORED: Record<string, string> = {
    "/blog/a": "Arriving in Puerto Aventuras the water is calm and the beach is wide.",
    "/old": "This archive page is kept for history.",
    "/keep": "This page is healthy and earns clicks.",
  };
  const REVIEW_CITATIONS: Record<string, number | string | boolean> = {
    ...CITATIONS,
  };

  function integrationInterventions(): DraftIntervention[] {
    const base = validInterventions();
    return [
      { ...base[0]!, target_check: { operation: "update", owner: "/blog/a", quote: STORED["/blog/a"]!, gap: "The opening omits safety information." } },
      base[1]!,
      base[2]!,
      intervention({
        initiative_key: "keep-healthy",
        target_page: "/keep",
        card_ids: [],
        disposition: "monitor",
        change: undefined,
        title: undefined,
        type: undefined,
        dimension: undefined,
        evidence_class: undefined,
        question: "Do clicks to /keep remain stable next month?",
        rationale: {
          statement: "The month had 21 clicks.",
          cite: "trends.site.14.clicks",
          value: 21,
        },
      }),
    ];
  }

  function review(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      diagnosis: {
        happened: "Clicks fell from 21 to 5 between the two months.",
        year: "The window holds 21 clicks across twelve months.",
        cause: "The November core update rolled out while the fall happened.",
        attribution: "Google's November core update, not a change of ours.",
        claims: [{ statement: "November earned 21 clicks.", cite: "trends.site.14.clicks", value: 21 }],
      },
      initiatives: [
        {
          key: "recover-a",
          title: "Recover the safety pages",
          outcome: "Recover the safety post to position 1-3.",
          pages: ["/blog/a", "/blog/b"],
          evidence: [{ statement: "The month had 21 clicks.", cite: "trends.site.14.clicks", value: 21 }],
          priority: "It earns the most of any page and lost the most.",
          done_when: "The post answers the safety question in the first screen.",
          success_measure: "Position 1-3 for the safety query for 28 days.",
          review_date: "2027-01-15",
          size: "medium",
        },
        {
          key: "prune-archive",
          title: "Prune the archive",
          outcome: "Decide each archive page.",
          pages: ["/old"],
          evidence: [{ statement: "The month had 21 clicks.", cite: "trends.site.14.clicks", value: 21 }],
          priority: "Archive pages consume crawl budget.",
          done_when: "Every archive page has a decision.",
          success_measure: "Archive page count falls.",
          review_date: "2027-01-15",
          size: "small",
        },
        {
          key: "keep-healthy",
          title: "Keep the healthy page",
          outcome: "Do not disturb the healthy page.",
          pages: ["/keep"],
          evidence: [{ statement: "The month had 21 clicks.", cite: "trends.site.14.clicks", value: 21 }],
          priority: "Maintenance only.",
          done_when: "The page keeps its position.",
          success_measure: "Clicks hold.",
          review_date: "2027-01-15",
          size: "small",
        },
      ],
      interventions: integrationInterventions(),
      not_now: [{ idea: "Rebuild the whole site", reason: "The fall is concentrated in earned posts, not the shell." }],
      last_month_verdict: "There is no earlier review, so there is nothing to measure.",
      quality_findings: [],
      card_placements: [
        { card_id: "card-1", placement: "attached", initiative_key: "recover-a", reason: "Same construction." },
      ],
      ...overrides,
    };
  }

  function validateReview(value: unknown, overrides: Record<string, unknown> = {}) {
    return validateMonthlyReview({
      review: value,
      citations: REVIEW_CITATIONS,
      openCardIds: OPEN,
      storedText: (path) => STORED[path] ?? null,
      qualityFindingsRequired: false,
      interventionsRequired: true,
      ...overrides,
    });
  }

  it("accepts a new review whose interventions cover every initiative page", () => {
    const result = validateReview(review());
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.review?.interventions).toHaveLength(4);
  });

  it("requires a verified edit on the intent owner, independent of the proposal language", () => {
    for (const patch of [
      { operation: "create" }, { owner: "/keep" }, { quote: STORED["/old"]! }, { gap: "" },
    ]) {
      const interventions = integrationInterventions();
      Object.assign(interventions[0]!.target_check!, patch);
      expect(validateReview(review({ interventions })).issues.map(i => i.path)).toContain("interventions.0.target_check");
    }
    expect(validateReview(review(), { createCardIds: new Set(["card-1"]) }).ok).toBe(false);
    expect(validateReview(review(), { staleEvidence: (cite: string) => cite === "page_text" }).ok).toBe(false);
    expect(validateReview(review(), { storedText: () => null }).ok).toBe(false);
  });

  it("requires interventions on a new review, but an old stored review without them still validates", () => {
    const legacy = review();
    delete legacy.interventions;
    expect(validateReview(legacy, { interventionsRequired: false }).issues).toEqual([]);
    expect(validateReview(legacy).ok).toBe(false);
    expect(validateReview(review()).ok).toBe(true);
  });

  it("carries critique and stale-evidence inputs through the analyst validator", () => {
    const critique = validateReview(review(), { cardCritiques: { "card-1": "revise" } });
    expect(critique.ok).toBe(false);
    expect(critique.issues.some((issue) => issue.message.includes("unresolved critique verdict"))).toBe(true);

    const stale = validateReview(review(), {
      staleEvidence: (cite: string) => cite.includes("current_clicks"),
    });
    expect(stale.ok).toBe(false);
    expect(stale.issues.some((issue) => issue.message.includes("is stale"))).toBe(true);
  });

  const OMITTED_CITATIONS: Record<string, number | string> = {
    ...REVIEW_CITATIONS,
    "movers.losers.0.current_clicks": 5,
    "movers.losers[path=/blog/a].current_clicks": 5,
    "movers.losers.1.path": "/blog/omitted",
    "movers.losers[path=/blog/omitted].path": "/blog/omitted",
    "movers.losers.1.current_clicks": 0,
    "movers.losers[path=/blog/omitted].current_clicks": 0,
  };

  it("accepts a deferred biggest loser whose validated not_now citation names the row by its canonical URL", () => {
    const urlCitations = {
      ...REVIEW_CITATIONS,
      "movers.losers[url=https://example.com/blog/a?utm_source=google&amp;utm_medium=wix].path": "/blog/a",
      "movers.losers[url=https://example.com/blog/omitted?utm_source=google&amp;utm_medium=wix].path": "/blog/omitted",
      "movers.losers[url=https://example.com/blog/omitted?utm_source=google&amp;utm_medium=wix].current_clicks": 0,
    };
    const deferred = review();
    deferred.not_now = [
      ...(deferred.not_now as Array<Record<string, unknown>>),
      {
        idea: "Defer the omitted page this month",
        reason: "No capacity this month; monitor the loss instead.",
        cite: {
          statement: "The omitted page had no clicks in its current window.",
          cite: "movers.losers[url=https://example.com/blog/omitted].current_clicks",
          value: 0,
        },
      },
    ];
    const result = validateMonthlyReview({
      review: deferred,
      citations: urlCitations,
      openCardIds: OPEN,
      storedText: (path) => STORED[path] ?? null,
      qualityFindingsRequired: false,
      interventionsRequired: true,
    });
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("rejects a new run that omits a biggest loser page from both interventions and not_now", () => {
    const result = validateReview(review(), { citations: OMITTED_CITATIONS });
    expect(result.ok).toBe(false);
    const issue = result.issues.find((entry) =>
      entry.message.includes('biggest loser page "/blog/omitted" is not addressed')
    );
    expect(issue).toBeTruthy();
    // The repair message names the exact row address this pack indexed, so the
    // model fixes the citation instead of guessing `[path=…]` or `[url=…]`.
    expect(issue?.message).toContain("movers.losers[path=/blog/omitted].current_clicks");
  });

  it("accepts a deferred biggest loser whose validated not_now citation names that exact row numerically or by name", () => {
    for (const cite of [
      "movers.losers.1.current_clicks",
      "movers.losers[path=/blog/omitted].current_clicks",
    ]) {
      const deferred = review();
      deferred.not_now = [
        ...(deferred.not_now as Array<Record<string, unknown>>),
        {
          idea: "Defer the omitted page this month",
          reason: "No capacity this month; monitor the loss instead.",
          cite: {
            statement: "The omitted page had no clicks in its current window.",
            cite,
            value: 0,
          },
        },
      ];
      const result = validateReview(deferred, { citations: OMITTED_CITATIONS });
      expect(result.issues).toEqual([]);
      expect(result.ok).toBe(true);
    }
  });

  it("does not accept a not_now citation pointing to a different loser row", () => {
    const wrongRow = review();
    wrongRow.not_now = [
      ...(wrongRow.not_now as Array<Record<string, unknown>>),
      {
        idea: "Defer the omitted page this month",
        reason: "No capacity this month; monitor the loss instead.",
        cite: {
          statement: "The other page earned 5 clicks in its current window.",
          cite: "movers.losers.0.current_clicks",
          value: 5,
        },
      },
    ];
    const result = validateReview(wrongRow, { citations: OMITTED_CITATIONS });
    expect(result.ok).toBe(false);
    expect(
      result.issues.some((issue) => issue.message.includes('biggest loser page "/blog/omitted" is not addressed'))
    ).toBe(true);
  });

  it("leaves legacy stored reviews without the new-run loser coverage requirement unaffected", () => {
    const legacy = review();
    delete legacy.interventions;
    const result = validateReview(legacy, {
      citations: OMITTED_CITATIONS,
      interventionsRequired: false,
    });
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
  });
});

describe("first-pass mocked monthly analyst run", () => {
  function months(): string[] {
    return Array.from({ length: 16 }, (_, index) =>
      new Date(Date.UTC(2025, 8 + index, 1)).toISOString().slice(0, 7)
    );
  }

  function realisticPack() {
    const monthList = months();
    return {
      schema_version: 1,
      generated_at: "2026-12-18T00:00:00.000Z",
      site: { id: "site-1", project_id: "project-1", domain: "example.com", gsc_property: "sc-domain:example.com" },
      cutoff: "2026-12-17",
      period: {
        start: "2025-09-01",
        end: "2026-12-17",
        months: monthList,
        months_requested: 16,
        first_month_partial: false,
        last_month_partial: true,
      },
      coverage: {
        gsc_source: "stored",
        gsc_source_note: "Stored rows.",
        gsc_error: null,
        gsc_page_rows: 120,
        gsc_query_rows: 80,
        gsc_first_day: "2025-09-01",
        gsc_last_day: "2026-12-17",
        gsc_days: 473,
        months_with_data: 16,
        crawl: { id: "crawl-1", finished_at: "2026-12-16T00:00:00.000Z", pages: 40 },
        taxonomy: null,
        note: null,
      },
      trends: {
        basis: "Monthly Search Console totals.",
        months: monthList,
        site: monthList.map((month) => ({
          month,
          clicks: month === "2026-11" ? 21 : 0,
          impressions: month === "2026-12" ? 270 : 0,
          top10_queries: 0,
        })),
        totals: { clicks: 21, impressions: 270 },
        segments: [],
        path_groups: [],
        path_groups_note: "Leading path segment sums.",
        unassigned: { pages: 2, pages_with_clicks: 1, share_of_pages: 1, rules_stored: 0, note: "No rules." },
        google_updates: [],
      },
      movers: {
        basis: "Current 90 days against the best prior 90 days.",
        losers: [
          {
            url: "https://example.com/blog/a",
            path: "/blog/a",
            segment: "blog",
            baseline_clicks: 21,
            baseline_window: { start: "2026-06-19", end: "2026-09-16" },
            current_clicks: 5,
            current_window: { start: "2026-09-19", end: "2026-12-17" },
            delta_clicks: -16,
            baseline_impressions: 200,
            current_impressions: 80,
            position_then: 4,
            position_now: 9,
            top_queries_then: [],
            top_queries_now: [],
          },
        ],
        winners: [],
        losers_total: 1,
        winners_total: 0,
      },
      concentration: {
        window: { start: "2025-12-17", end: "2026-12-17" },
        top10_share_of_clicks: 1,
        pages_with_clicks: 1,
        pages_without_clicks: 0,
        zero_click_pages: [],
      },
      pages: { inventory: [], inventory_basis: "Top pages by clicks." },
      ga4: {
        status: "ready",
        window: { start: "2026-11-01", end: "2026-12-17" },
        lead_pages: [],
        key_events_total: 0,
        ai_referrers: [],
        channels: [],
      },
      aeo: {
        window: { start: "2026-12-01", end: "2026-12-17" },
        observations: 0,
        questions: 0,
        brand_named_count: 0,
        cited_count: 0,
        items: [],
        note: "No observations named the site.",
      },
      page_text: {
        crawl_id: "crawl-1",
        crawl_finished_at: "2026-12-16T00:00:00.000Z",
        text_limit_chars: 3500,
        pages: [
          {
            url: "https://example.com/blog/a",
            path: "/blog/a",
            segment: "blog",
            crawl_id: "crawl-1",
            status: "stored",
            title: "A",
            h1s: ["A"],
            word_count: 12,
            content_hash: "hash-a",
            text: "Arriving in Puerto Aventuras the water is calm and the beach is wide.",
          },
        ],
        note: "Stored copy from the crawl.",
      },
      site_changes: {
        status: "ready",
        basis: "Consecutive stored crawls.",
        available_attributes: ["content_hash"],
        unavailable: [],
        crawls_in_window: 2,
        crawls_compared: 2,
        crawl_selection_note: "Every completed crawl of the period is compared.",
        covers_period_start: false,
        first_crawl: { crawl_id: "crawl-1", date: "2026-12-08", pages: 40 },
        last_crawl: { crawl_id: "crawl-1", date: "2026-12-16", pages: 40 },
        pairs: [
          {
            from: { crawl_id: "crawl-1", date: "2026-12-08", pages: 40, capped: false },
            to: { crawl_id: "crawl-1", date: "2026-12-16", pages: 40, capped: false },
            days_apart: 8,
            added: 0,
            removed: 0,
            status_changed: 0,
            now_redirecting: 0,
            content_changed: 1,
            url_set_comparable: true,
            url_set_note: null,
            fingerprint_changes: [],
            sample_limit: 15,
            added_sample: [],
            removed_sample: [],
            status_changed_sample: [],
            redirect_sample: [],
            content_changed_sample: ["/blog/a"],
          },
        ],
        note: "Timing evidence only.",
      },
      last_month: { status: "empty", note: "No earlier monthly review exists.", initiatives: [] },
      truncations: [],
      citation_labels: { "movers.losers": "path", "trends.site": "month" },
      citations: {
        "trends.site.14.clicks": 21,
        "trends.site.14.impressions": 270,
        "movers.losers[path=/blog/a].path": "/blog/a",
        "movers.losers[path=/blog/a].current_clicks": 5,
        "page_text.pages.0.path": "/blog/a",
      },
    };
  }

  function enrichedCards() {
    return [
      {
        id: "card-1",
        title: "Rewrite the safety guide opening",
        summary: "The page lost its answer and its dated source.",
        type: "O1_winnable_rank",
        dimension: "content",
        status: "detected",
        scoreValue: 42,
        detectedBy: "phase3:topic-map",
        firstDetectedAt: "2026-11-04",
        canonicalTarget: { pageUrl: "https://example.com/blog/a", newPage: false },
        pageUrl: "https://example.com/blog/a",
        newPage: false,
        action: "Replace the old opening with a dated answer.",
        successMeasure: "Clicks to /blog/a from non-brand queries.",
        rationale: "The page still ranks for the safety query.",
        queries: ["is puerto aventuras safe"],
        queriesTotal: 1,
        critique: { verdict: "keep", reason: "The target and evidence match." },
        evidenceClass: "measured",
        evidenceCompleteness: "both",
        measurements: {
          demand: { volume: 1200, volumeSource: "provider", windowDays: 90, observedImpressions: 80, currentPosition: 9 },
          impact: { kind: "measured", incrementalClicksPerMonth: 4, assumptions: null, limitations: [] },
          clickValue: null,
          provenance: { recommendationModel: "mock-model" },
          dates: { firstDetectedAt: "2026-11-04T09:30:00.000Z", lastScoredAt: "2026-12-02T10:15:00.000Z" },
        },
        priorExecution: {
          status: "detected",
          decidedBy: null,
          decidedAt: null,
          parkReason: null,
          updatedAt: "2026-12-02T10:15:00.000Z",
          latestTask: null,
          executions: [],
          executionsTotal: 0,
          latestExecution: null,
          latestExecutionStatus: null,
        },
        truncations: [],
      },
      {
        id: "card-2",
        title: "Decide the archive page",
        summary: "The archive page needs a keep or remove decision.",
        type: "O11_freshness_decay",
        dimension: "seo",
        status: "accepted",
        scoreValue: 30,
        detectedBy: "phase3:topic-map",
        firstDetectedAt: "2026-11-10",
        canonicalTarget: { pageUrl: "https://example.com/old", newPage: false },
        pageUrl: "https://example.com/old",
        newPage: false,
        action: "Keep or redirect the archive page.",
        successMeasure: "Archive page has a recorded decision.",
        rationale: "No clicks in the last year.",
        queries: [],
        queriesTotal: 0,
        critique: null,
        evidenceClass: "measured",
        evidenceCompleteness: "why",
        measurements: {
          demand: { volume: null, volumeSource: null, windowDays: 365, observedImpressions: 20, currentPosition: 30 },
          impact: null,
          clickValue: null,
          provenance: {},
          dates: { firstDetectedAt: "2026-11-10T00:00:00.000Z" },
        },
        priorExecution: {
          status: "accepted",
          decidedBy: "owner",
          decidedAt: "2026-11-20T00:00:00.000Z",
          parkReason: null,
          updatedAt: "2026-11-20T00:00:00.000Z",
          latestTask: null,
          executions: [],
          executionsTotal: 0,
          latestExecution: null,
          latestExecutionStatus: null,
        },
        truncations: [],
      },
    ];
  }

  function mockedReview() {
    const claim = (statement: string, cite: string, value: number | string) => ({ statement, cite, value });
    return {
      diagnosis: {
        happened: "Clicks fell from 21 to 5 between the two months.",
        year: "The window holds 21 clicks across twelve months.",
        cause: "The November core update rolled out while the fall happened.",
        attribution: "Google's November core update, not a change of ours.",
        claims: [claim("November earned 21 clicks.", "trends.site.14.clicks", 21)],
      },
      initiatives: [
        {
          key: "recover-a",
          title: "Recover the safety pages",
          outcome: "Recover the safety post to position 1-3.",
          pages: ["/blog/a", "/blog/b"],
          evidence: [claim("The month had 21 clicks.", "trends.site.14.clicks", 21)],
          priority: "It earns the most of any page and lost the most.",
          done_when: "The post answers the safety question in the first screen.",
          success_measure: "Position 1-3 for the safety query for 28 days.",
          review_date: "2027-01-15",
          size: "medium",
        },
        {
          key: "prune-archive",
          title: "Prune the archive",
          outcome: "Decide each archive page.",
          pages: ["/old"],
          evidence: [claim("The month had 21 clicks.", "trends.site.14.clicks", 21)],
          priority: "Archive pages consume crawl budget.",
          done_when: "Every archive page has a decision.",
          success_measure: "Archive page count falls.",
          review_date: "2027-01-15",
          size: "small",
        },
        {
          key: "keep-healthy",
          title: "Keep the healthy page",
          outcome: "Do not disturb the healthy page.",
          pages: ["/keep"],
          evidence: [claim("The month had 21 clicks.", "trends.site.14.clicks", 21)],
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
          segment_key: "safety-minded-families",
          sb7_element: "hero_clear",
          card_ids: ["card-1"],
          disposition: "implement",
          target_check: { operation: "update", owner: "/blog/a", quote: "Arriving in Puerto Aventuras the water is calm", gap: "The opening omits safety information." },
          change: "Rewrite the opening to answer the safety question with a dated source.",
          title: "Rewrite the safety guide opening",
          type: "O1_winnable_rank",
          dimension: "content",
          evidence_class: "measured",
          rationale: claim("The page earned 5 clicks in the current window.", "movers.losers[path=/blog/a].current_clicks", 5),
          done_when: "The first screen answers the question and cites a dated source.",
          measure: "Clicks to /blog/a from non-brand queries over 90 days.",
          baseline: { cite: "movers.losers[path=/blog/a].current_clicks", value: 5, window: "2026-09-19..2026-12-17" },
          missing_facts: [],
        },
        {
          initiative_key: "recover-a",
          target_page: "/blog/b",
          segment_key: "safety-minded-families",
          sb7_element: "empathy_and_proof",
          card_ids: [],
          disposition: "investigate",
          question: "Does /blog/b still contain the old year in its opening paragraph?",
          rationale: claim("The site earned 270 impressions in the last month.", "trends.site.14.impressions", 270),
          done_when: "The current stored copy is checked for the stale year.",
          measure: "Days until the verification answer is recorded.",
          baseline: { cite: "trends.site.14.impressions", value: 270, window: "2026-12-01..2026-12-17" },
          missing_facts: ["current stored copy of /blog/b"],
        },
        {
          initiative_key: "prune-archive",
          target_page: "/old",
          segment_key: "safety-minded-families",
          sb7_element: "stakes",
          card_ids: ["card-2"],
          disposition: "monitor",
          question: "Does the accepted archive decision ship next month?",
          rationale: claim("The month had 21 clicks.", "trends.site.14.clicks", 21),
          done_when: "The accepted archive decision is recorded as delivered.",
          measure: "Clicks to /old in the next window.",
          baseline: { cite: "trends.site.14.clicks", value: 21, window: "2026-12-01..2026-12-17" },
          missing_facts: [],
        },
        {
          initiative_key: "keep-healthy",
          target_page: "/keep",
          segment_key: "safety-minded-families",
          sb7_element: "success",
          card_ids: [],
          disposition: "monitor",
          question: "Do clicks to /keep remain stable next month?",
          rationale: claim("The month had 21 clicks.", "trends.site.14.clicks", 21),
          done_when: "A second measurement window is available.",
          measure: "Clicks to /keep over 90 days.",
          baseline: { cite: "trends.site.14.clicks", value: 21, window: "2026-12-01..2026-12-17" },
          missing_facts: [],
        },
      ],
      money_page_checklist: ["/blog/a", "/blog/b", "/old", "/keep"].map((page) => ({
        page,
        rows: [
          { element: "hero_clear", passed: true, note: "The first screen names the reader." },
          { element: "internal_problem_named", passed: false, note: "Only the external problem is named." },
          { element: "empathy_and_proof", passed: true, note: "A dated source supports the claim." },
          { element: "three_step_plan", passed: false, note: "No plan is present." },
          { element: "one_direct_cta", passed: true, note: "One booking link." },
          { element: "stakes", passed: false, note: "No stakes named." },
          { element: "success", passed: false, note: "No success shown." },
        ],
        score: 3,
      })),
      not_now: [{ idea: "Rebuild the whole site", reason: "The fall is concentrated in earned posts, not the shell." }],
      last_month_verdict: "There is no earlier review, so there is nothing to measure.",
      quality_findings: [
        {
          page: "/blog/a",
          quote: "Arriving in Puerto Aventuras the water is calm and the beach is wide",
          kind: "missing answer",
          note: "The opening describes the beach without answering the safety question.",
        },
      ],
      card_placements: [
        { card_id: "card-1", placement: "attached", initiative_key: "recover-a", reason: "Same page and change." },
        { card_id: "card-2", placement: "attached", initiative_key: "prune-archive", reason: "Same archive decision." },
      ],
    };
  }

  it("validates a realistic first-pass mocked run with zero tool or paid calls", async () => {
    mocks.chatJson.mockReset();
    mocks.fetchGoogleSerp.mockReset();
    mocks.chatJson.mockResolvedValueOnce({ review: mockedReview() });

    const cutoff = new Date("2026-12-17T23:59:59.999Z");
    const result = await runMonthlyReview({
      projectId: "project-1",
      siteId: "site-1",
      cutoff,
      pack: realisticPack() as never,
      openCards: enrichedCards() as never,
      brief: { language: "en", audienceCountry: "US", facts: [] },
      chain: [{ apiKey: "fixture", baseUrl: "https://example.invalid", model: "mock-analyst", provider: "mock" }],
      deps: {
        db: {
          keyword: { findMany: async () => [] },
          crawl: { findFirst: async () => null },
          auditPage: { findMany: async () => [] },
          opportunity: { findMany: async () => [] },
        },
        projectId: "project-1",
        siteId: "site-1",
        cutoff,
        languageCode: "en",
        locationCode: 2840,
      },
    });

    expect(result.issues).toEqual([]);
    expect(result.status).toBe("valid");
    expect(result.review?.interventions).toHaveLength(4);
    expect(result.review?.card_placements).toHaveLength(2);
    expect(result.spend).toEqual({ toolCalls: 0, paidCalls: 0, costMicros: 0 });
    expect(mocks.fetchGoogleSerp).not.toHaveBeenCalled();
    expect(mocks.chatJson).toHaveBeenCalledTimes(1);

    const request = mocks.chatJson.mock.calls[0]?.[0] as {
      temperature?: number;
      messages: Array<{ role: string; content: string }>;
    };
    expect(request.temperature).toBe(0);
    expect(request.messages[0]?.content).toContain("work_advice");
    expect(request.messages[0]?.content).toContain("Decision thresholds");
    expect(request.messages[0]?.content).toContain("Open cards carry enriched evidence");
    expect(request.messages[0]?.content).toContain("latest known page change");
    expect(request.messages[0]?.content).toContain("must not be reissued as `implement`");
    expect(request.messages[0]?.content).toContain("Every path in `movers.losers` must be addressed");
    for (const value of [...OPPORTUNITY_TYPES, ...OPPORTUNITY_DIMENSIONS, ...EVIDENCE_CLASSES]) {
      expect(request.messages[0]?.content).toContain(value);
    }
    expect(request.messages[1]?.content).toContain('"priorExecution"');
    expect(request.messages[1]?.content).toContain('"critique"');
  });

  function fixtureRun(onRepair?: (issues: Array<{ path: string; message: string }>) => void) {
    const cutoff = new Date("2026-12-17T23:59:59.999Z");
    return runMonthlyReview({
      projectId: "project-1",
      siteId: "site-1",
      cutoff,
      pack: realisticPack() as never,
      openCards: enrichedCards() as never,
      brief: { language: "en", audienceCountry: "US", facts: [] },
      chain: [{ apiKey: "fixture", baseUrl: "https://example.invalid", model: "mock-analyst", provider: "mock" }],
      ...(onRepair ? { onRepair } : {}),
      deps: {
        db: {
          keyword: { findMany: async () => [] },
          crawl: { findFirst: async () => null },
          auditPage: { findMany: async () => [] },
          opportunity: { findMany: async () => [] },
        },
        projectId: "project-1",
        siteId: "site-1",
        cutoff,
        languageCode: "en",
        locationCode: 2840,
      },
    });
  }

  it("uses a second repair when the first repair introduces a fresh failure", async () => {
    // One arm's single repair fixed five fields and broke a statement it had
    // quoted exactly, which no issue named. A whole-document rewrite gets a
    // second attempt rather than failing the month.
    mocks.chatJson.mockReset();
    mocks.fetchGoogleSerp.mockReset();
    const unresolvable = mockedReview();
    unresolvable.initiatives[0].evidence[0] = {
      statement: "The month had 21 clicks.",
      cite: "trends.site.99.clicks",
      value: 21,
    };
    const wrongValue = mockedReview();
    wrongValue.diagnosis.claims[0] = {
      statement: "November earned 21 clicks.",
      cite: "trends.site.14.clicks",
      value: 999,
    };
    mocks.chatJson
      .mockResolvedValueOnce({ review: unresolvable })
      .mockResolvedValueOnce({ review: wrongValue })
      .mockResolvedValueOnce({ review: mockedReview() });
    const repairs: string[] = [];
    const result = await fixtureRun((issues) => repairs.push(issues[0]?.message ?? ""));

    expect(result.status).toBe("valid");
    expect(mocks.chatJson).toHaveBeenCalledTimes(3);
    // Each repair names the failure it answers; the second one answers the
    // value the first repair broke.
    expect(repairs).toHaveLength(2);
    expect(repairs[0]).toContain("trends.site.99.clicks");
    expect(repairs[1]).toContain("the pack has 21 at trends.site.14.clicks, not 999");
    // The repair says what to carry, not only what to fix: re-typing a stored
    // statement is how an exact quote gets shortened.
    const messages = (mocks.chatJson.mock.calls[0]?.[0] as { messages: Array<{ role: string; content: string }> }).messages;
    expect(messages.some((message) => message.content.includes("Copy every value and every quote that no issue names exactly"))).toBe(
      true,
    );
    expect(result.turns).toBe(3);
  });

  it("stops after the repair budget and stores the issues it last found", async () => {
    mocks.chatJson.mockReset();
    mocks.fetchGoogleSerp.mockReset();
    const malformed = mockedReview();
    malformed.initiatives[0].evidence[0] = {
      statement: "The month had 21 clicks.",
      cite: "trends.site.99.clicks",
      value: 21,
    };
    mocks.chatJson.mockResolvedValue({ review: malformed });
    const result = await fixtureRun();

    expect(result.status).toBe("failed");
    expect(mocks.chatJson).toHaveBeenCalledTimes(3);
    expect(result.issues.some((issue) => issue.path === "initiatives.0.evidence.0.cite")).toBe(true);
    expect(result.turns).toBe(3);
  });
});
