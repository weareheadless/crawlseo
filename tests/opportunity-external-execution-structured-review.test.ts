import { describe, expect, it } from "vitest";

import {
  isExecutableMonthlyIntervention,
  reportOpportunityWork,
} from "@/lib/opportunities/external-execution";
import { buildMonthlyInterventionDecision } from "@/lib/reports/monthly-intervention-store";
import type { MonthlyIntervention } from "@/lib/reports/monthly-interventions";

const PROJECT = "project-1";
const SITE = "site-1";
const INITIATIVE = "init-1";

type Row = Record<string, unknown>;


/** Build a decision exactly as the intervention store persists one. */
function persistedDecision(page: string, change: string, reviewId = "review-1"): Row {
  const intervention: MonthlyIntervention = {
    initiative_key: "recover",
    target_page: page,
    card_ids: [],
    disposition: "implement",
    change,
    title: "Rewrite the opening answer",
    type: "O1_winnable_rank",
    dimension: "seo",
    evidence_class: "measured",
    rationale: {
      statement: "Measured loss on the page.",
      cite: "movers.losers[0].current_clicks",
      value: 5,
    },
    done_when: `The opening answers the question for ${page}.`,
    measure: `Clicks to ${page} rise over 90 days.`,
    baseline: {
      cite: "movers.losers[0].current_clicks",
      value: 5,
      window: "2026-09-18..2026-12-17",
    },
    missing_facts: [],
  };
  return buildMonthlyInterventionDecision({
    intervention,
    targetUrl: `https://example.test${page}`,
    reviewId,
    reviewCutoff: "2026-12-17T23:59:59.999Z",
    initiativeKey: "recover",
  });
}

/** Mirrors the persisted `monthly-intervention/1` decision shape from the store. */
function monthlyDecision(page: string, change: string, overrides: Row = {}): Row {
  const url = `https://example.test${page}`;
  const done = `The opening answers the question for ${page}.`;
  const measure = `Clicks to ${page} rise over 90 days.`;
  return {
    schemaVersion: "monthly-intervention/1",
    source: "monthly-review",
    reviewId: "review-1",
    reviewCutoff: "2026-12-17T23:59:59.999Z",
    initiativeKey: "recover",
    disposition: "implement",
    readiness: "actionable",
    lane: "content_business",
    type: "O1_winnable_rank",
    dimension: "seo",
    evidenceClass: "measured",
    change,
    action: change,
    doneWhen: done,
    done_when: done,
    rationale: "Measured loss on the page.",
    rationaleClaim: { statement: "Measured loss on the page.", cite: "movers.losers[0].current_clicks", value: 5 },
    success: { measure },
    measure,
    baseline: { cite: "movers.losers[0].current_clicks", value: 5, window: "2026-09-18..2026-12-17" },
    citations: {
      rationale: { statement: "Measured loss on the page.", cite: "movers.losers[0].current_clicks", value: 5 },
      baseline: { cite: "movers.losers[0].current_clicks", value: 5, window: "2026-09-18..2026-12-17" },
    },
    target: { url, newAsset: false, section: null },
    targets: [{ pageId: null, pageUrl: url, sectionId: null, role: "update", rationale: "Measured loss." }],
    supportingCardIds: [],
    card_ids: [],
    missing_facts: [],
    missingFacts: [],
    ...overrides,
  };
}

function rawSignal(overrides: Row = {}): Row {
  return {
    id: "signal-raw",
    status: "detected",
    title: "Raw detector signal",
    summary: "A detector found a technical defect.",
    dedupKey: "O7:https://example.test/blog/a:DUPLICATE_TITLE",
    type: "O7_technical_defect",
    detectedBy: "crawler-detector",
    initiativeId: INITIATIVE,
    scoreInputs: {},
    recommendationDecision: {
      action: "Rewrite the page",
      successMeasure: "Clicks rise",
    },
    ...overrides,
  };
}

function interventionCard(id: string, page: string, overrides: Row = {}): Row {
  return {
    id,
    status: "detected",
    title: `Intervention for ${page}`,
    summary: "A validated monthly implement intervention.",
    dedupKey: `monthly:${PROJECT}:${SITE}:${page}:O1_winnable_rank`,
    type: "O1_winnable_rank",
    detectedBy: "monthly-review",
    initiativeId: INITIATIVE,
    scoreInputs: {
      worth: {
        targetPages: [`https://example.test${page}`],
        change: "Rewrite the opening answer.",
        successMeasure: `Clicks to ${page} rise over 90 days.`,
        readiness: "actionable",
        disposition: "implement",
      },
    },
    recommendationDecision: monthlyDecision(page, "Rewrite the opening answer."),
    ...overrides,
  };
}

function initiativeDb(options: {
  review?: unknown;
  reviewId?: string;
  cards?: Row[];
  opportunityRow?: Row | null;
  decision?: string;
} = {}) {
  const cards = new Map((options.cards ?? []).map((row) => [String(row.id), { ...row }]));
  const initiative: Row = {
    id: INITIATIVE,
    key: "recover",
    decision: options.decision ?? "pending",
    review: { id: options.reviewId ?? "review-1", review: options.review },
    opportunities: [...cards.values()].map((row) => ({ ...row })),
  };
  const initiativeUpdates: Row[] = [];
  const cardUpdates: Row[] = [];
  const executions: Row[] = [];
  const taskCreates: Row[] = [];
  const taskUpdates: Row[] = [];
  const baselines: Row[] = [];
  const opportunityLookups: Row[] = [];

  const db = {
    $transaction(fn: (tx: unknown) => unknown) { return fn(this); },
    opportunity: {
      findFirst: async (args: Row) => {
        opportunityLookups.push(args);
        if (options.opportunityRow !== undefined) return options.opportunityRow;
        return null;
      },
      update: async ({ where, data }: { where: { id: string }; data: Row }) => {
        cardUpdates.push({ id: where.id, ...data });
        return { id: where.id };
      },
    },
    monthlyInitiative: {
      findFirst: async ({ where }: { where: { id: string } }) => {
        if (where.id !== INITIATIVE) return null;
        return initiative;
      },
      update: async ({ data }: { data: Row }) => {
        initiativeUpdates.push(data);
        Object.assign(initiative, data);
        return { id: INITIATIVE };
      },
    },
    opportunityExecution: {
      create: async ({ data }: { data: Row }) => {
        const id = typeof data.id === "string" && data.id ? data.id : `exec-${executions.length + 1}`;
        executions.push({ ...data, id });
        return { id };
      },
      findUnique: async ({ where }: { where: { id: string } }) =>
        executions.find((execution) => execution.id === where.id) ?? null,
    },
    task: {
      findFirst: async () => null,
      create: async ({ data }: { data: Row }) => {
        taskCreates.push(data);
        return { id: `task-${taskCreates.length}` };
      },
      update: async ({ where, data }: { where: { id: string }; data: Row }) => {
        taskUpdates.push({ id: where.id, ...data });
        return { id: where.id };
      },
    },
    baseline: {
      create: async ({ data }: { data: Row }) => {
        baselines.push(data);
        return { id: `baseline-${baselines.length}` };
      },
    },
    evidenceRecord: { findMany: async () => [] },
    site: { findFirst: async () => ({ domain: "example.test" }) },
  };
  return {
    db: db as never,
    cards,
    initiative,
    initiativeUpdates,
    cardUpdates,
    executions,
    taskCreates,
    taskUpdates,
    baselines,
    opportunityLookups,
  };
}

const base = {
  siteId: SITE,
  opportunityId: INITIATIVE,
  executorId: "mcp:claude-code",
  workKind: "content" as const,
  note: "Delivered the validated intervention on the page.",
  commitSha: "abc1234",
};

describe("structured monthly review reporting", () => {
  const structuredReview = {
    interventions: [
      { initiative_key: "recover", target_page: "/blog/a", type: "O1_winnable_rank", disposition: "implement", card_ids: ["signal-raw"] },
      { initiative_key: "recover", target_page: "/blog/b", type: "O1_winnable_rank", disposition: "investigate", card_ids: ["signal-investigate"] },
      { initiative_key: "recover", target_page: "/blog/c", type: "O1_winnable_rank", disposition: "monitor", card_ids: ["signal-monitor"] },
    ],
  };

  it("moves only executable monthly intervention cards and leaves signals and investigate/monitor source cards untouched", async () => {
    const store = initiativeDb({
      review: structuredReview,
      cards: [
        interventionCard("card-impl", "/blog/a"),
        rawSignal({ id: "signal-raw", status: "detected" }),
        rawSignal({ id: "signal-investigate", status: "detected" }),
        rawSignal({ id: "signal-monitor", status: "detected" }),
        interventionCard("card-monthly-monitor", "/blog/b", {
          recommendationDecision: monthlyDecision("/blog/b", "Watch the page.", {
            disposition: "monitor",
          }),
        }),
      ],
    });

    const result = await reportOpportunityWork(store.db, PROJECT, base);

    expect(result).toMatchObject({
      opportunityId: INITIATIVE,
      initiativeId: INITIATIVE,
      status: "delivered",
      cardsReported: 1,
      executionIds: ["exec-1"],
    });
    expect(store.initiativeUpdates).toHaveLength(1);
    expect(store.initiativeUpdates[0]).toMatchObject({
      decision: "accepted",
      decidedBy: "mcp:claude-code",
      decisionReason: null,
    });
    expect(store.cardUpdates).toEqual([{ id: "card-impl", status: "delivered" }]);
    expect(store.executions).toHaveLength(1);
    expect(store.executions[0]).toMatchObject({
      opportunityId: "card-impl",
      executorKind: "external_agent",
      executorId: "mcp:claude-code",
      resultingStatus: "delivered",
    });
    expect(String(store.executions[0]?.note)).toContain("as part of initiative recover");
    expect(store.taskCreates.map((task) => task.opportunityId)).toEqual(["card-impl"]);
    // Signals were never read for mutation: they remain attached to the initiative.
    expect(store.cards.get("signal-raw")?.status).toBe("detected");
    expect(store.cards.get("signal-investigate")?.status).toBe("detected");
    expect(store.cards.get("signal-monitor")?.status).toBe("detected");
  });

  it("refuses a structured group with no executable implement card instead of accepting it or moving signals", async () => {
    const store = initiativeDb({
      review: {
        interventions: [
          { initiative_key: "recover", target_page: "/blog/a", type: "O1_winnable_rank", disposition: "investigate", card_ids: ["signal-investigate"] },
          { initiative_key: "recover", target_page: "/blog/b", type: "O1_winnable_rank", disposition: "monitor", card_ids: ["signal-monitor"] },
        ],
      },
      cards: [
        rawSignal({ id: "signal-investigate", status: "detected" }),
        rawSignal({ id: "signal-monitor", status: "detected" }),
        interventionCard("card-monthly-monitor", "/blog/b", {
          recommendationDecision: monthlyDecision("/blog/b", "Watch the page.", {
            disposition: "monitor",
          }),
        }),
      ],
    });

    await expect(reportOpportunityWork(store.db, PROJECT, base)).rejects.toThrow(
      /no executable monthly intervention/,
    );
    expect(store.initiativeUpdates).toHaveLength(0);
    expect(store.cardUpdates).toHaveLength(0);
    expect(store.executions).toHaveLength(0);
    expect(store.taskCreates).toHaveLength(0);
  });

  it("refuses direct delivery of a raw signal attached to a structured review", async () => {
    const store = initiativeDb({
      review: structuredReview,
      cards: [rawSignal({ id: "signal-raw", status: "accepted" })],
      opportunityRow: rawSignal({ id: "signal-raw", status: "accepted", projectId: PROJECT }),
    });

    await expect(
      reportOpportunityWork(store.db, PROJECT, { ...base, opportunityId: "signal-raw" }),
    ).rejects.toThrow(/not an executable monthly intervention/);
    expect(store.cardUpdates).toHaveLength(0);
    expect(store.executions).toHaveLength(0);
    expect(store.initiativeUpdates).toHaveLength(0);
  });

  it("allows direct delivery of an executable monthly intervention opportunity", async () => {
    const card = interventionCard("card-impl", "/blog/a", { status: "accepted", projectId: PROJECT });
    const store = initiativeDb({
      review: structuredReview,
      cards: [card],
      opportunityRow: card,
    });

    const result = await reportOpportunityWork(store.db, PROJECT, {
      ...base,
      opportunityId: "card-impl",
    });
    expect(result.status).toBe("delivered");
    expect(store.cardUpdates).toEqual([{ id: "card-impl", status: "delivered" }]);
    expect(store.executions).toHaveLength(1);
  });

  it("excludes a previous review's intervention card reattached as a review-only source in a later review", async () => {
    const oldCard = interventionCard("old-monthly-card", "/blog/b", {
      status: "accepted",
      recommendationDecision: persistedDecision("/blog/b", "Old change from review 1.", "review-1"),
    });
    const currentCard = interventionCard("current-impl", "/blog/a", {
      status: "detected",
      recommendationDecision: persistedDecision("/blog/a", "Current review change.", "review-2"),
    });
    const store = initiativeDb({
      reviewId: "review-2",
      review: {
        interventions: [
          { initiative_key: "recover", target_page: "/blog/a", type: "O1_winnable_rank", disposition: "implement", card_ids: [] },
          { initiative_key: "recover", target_page: "/blog/b", type: "O1_winnable_rank", disposition: "monitor", card_ids: ["old-monthly-card"] },
        ],
      },
      cards: [oldCard, currentCard],
    });

    const result = await reportOpportunityWork(store.db, PROJECT, base);

    expect(result).toMatchObject({ cardsReported: 1, executionIds: ["exec-1"], status: "delivered" });
    expect(store.cardUpdates).toEqual([{ id: "current-impl", status: "delivered" }]);
    expect(store.executions.map((execution) => execution.opportunityId)).toEqual(["current-impl"]);
    // Accepted historical work used as a review-only source is preserved, not progressed.
    expect(store.cards.get("old-monthly-card")).toMatchObject({ status: "accepted" });
    expect(store.initiativeUpdates[0]).toMatchObject({ decision: "accepted" });
  });

  it("refuses direct delivery of a previous review's intervention card reattached as a review-only source", async () => {
    const oldCard = interventionCard("old-monthly-card", "/blog/b", {
      status: "accepted",
      projectId: PROJECT,
      recommendationDecision: persistedDecision("/blog/b", "Old change from review 1.", "review-1"),
    });
    const store = initiativeDb({
      reviewId: "review-2",
      review: {
        interventions: [
          { initiative_key: "recover", target_page: "/blog/b", type: "O1_winnable_rank", disposition: "monitor", card_ids: ["old-monthly-card"] },
        ],
      },
      cards: [oldCard],
      opportunityRow: oldCard,
    });

    await expect(
      reportOpportunityWork(store.db, PROJECT, { ...base, opportunityId: "old-monthly-card" }),
    ).rejects.toThrow(/not an executable monthly intervention/);
    expect(store.cardUpdates).toHaveLength(0);
    expect(store.executions).toHaveLength(0);
  });

  it("returns recorded initiative executions on an idempotent retry after the review drops the card from implement work", async () => {
    const oldCard = interventionCard("old-monthly-card", "/blog/a", {
      status: "delivered",
      projectId: PROJECT,
      recommendationDecision: persistedDecision("/blog/a", "Old change from review 1.", "review-1"),
    });
    const store = initiativeDb({
      review: {
        interventions: [
          { initiative_key: "recover", target_page: "/blog/a", type: "O1_winnable_rank", disposition: "monitor", card_ids: ["old-monthly-card"] },
        ],
      },
      cards: [oldCard],
      decision: "accepted",
    });
    store.executions.push({
      id: "run-old:old-monthly-card",
      opportunityId: "old-monthly-card",
      projectId: PROJECT,
      siteId: SITE,
      executorKind: "external_agent",
      executorId: "mcp:claude-code",
      workKind: "content",
      commitSha: "abc1234",
      pullRequestUrl: null,
      deployedUrl: null,
      note: "Delivered earlier.",
      resultingStatus: "delivered",
    });

    const result = await reportOpportunityWork(store.db, PROJECT, {
      ...base,
      opportunityId: INITIATIVE,
      idempotencyKey: "run-old",
      note: "Delivered earlier.",
    });
    expect(result).toMatchObject({
      opportunityId: INITIATIVE,
      executionId: "run-old:old-monthly-card",
      executionIds: ["run-old:old-monthly-card"],
      cardsReported: 1,
      status: "delivered",
    });
    expect(store.cardUpdates).toHaveLength(0);
    expect(store.initiativeUpdates).toHaveLength(0);
  });

  it("returns a historical recorded execution on retry even after a later review reattaches the card as a source", async () => {
    const oldCard = interventionCard("old-monthly-card", "/blog/b", {
      status: "delivered",
      projectId: PROJECT,
      recommendationDecision: persistedDecision("/blog/b", "Old change from review 1.", "review-1"),
    });
    const store = initiativeDb({
      reviewId: "review-2",
      review: {
        interventions: [
          { initiative_key: "recover", target_page: "/blog/b", type: "O1_winnable_rank", disposition: "monitor", card_ids: ["old-monthly-card"] },
        ],
      },
      cards: [oldCard],
      opportunityRow: oldCard,
    });
    store.executions.push({
      id: "run-old",
      opportunityId: "old-monthly-card",
      projectId: PROJECT,
      siteId: SITE,
      executorKind: "external_agent",
      executorId: "mcp:claude-code",
      workKind: "content",
      commitSha: "abc1234",
      pullRequestUrl: null,
      deployedUrl: null,
      note: "Delivered under review 1.",
      resultingStatus: "delivered",
    });

    const result = await reportOpportunityWork(store.db, PROJECT, {
      ...base,
      opportunityId: "old-monthly-card",
      idempotencyKey: "run-old",
      note: "Delivered under review 1.",
    });
    expect(result).toMatchObject({
      opportunityId: "old-monthly-card",
      executionId: "run-old",
      status: "delivered",
    });
    expect(store.cardUpdates).toHaveLength(0);
    expect(store.executions).toHaveLength(1);
  });

  it("preserves idempotent retries for an accepted executable intervention card in the current review", async () => {
    const card = interventionCard("card-impl", "/blog/a", { status: "accepted", projectId: PROJECT });
    const store = initiativeDb({
      review: structuredReview,
      cards: [card],
      opportunityRow: card,
    });
    const input = { ...base, opportunityId: "card-impl", idempotencyKey: "run-1" };

    const first = await reportOpportunityWork(store.db, PROJECT, input);
    const second = await reportOpportunityWork(store.db, PROJECT, input);
    expect(second.executionId).toBe(first.executionId);
    expect(store.executions).toHaveLength(1);
    expect(store.cardUpdates).toEqual([{ id: "card-impl", status: "delivered" }]);
  });

  it("keeps historical bulk reporting for a legacy review without interventions", async () => {
    const store = initiativeDb({
      review: { card_placements: [] },
      cards: [
        rawSignal({ id: "signal-raw", status: "detected" }),
        rawSignal({ id: "signal-monitor", status: "detected" }),
      ],
    });

    const result = await reportOpportunityWork(store.db, PROJECT, base);

    expect(result).toMatchObject({
      initiativeId: INITIATIVE,
      status: "delivered",
      cardsReported: 2,
      executionIds: ["exec-1", "exec-2"],
    });
    expect(store.cardUpdates.map((update) => update.id).sort()).toEqual([
      "signal-monitor",
      "signal-raw",
    ]);
    expect(store.executions.map((execution) => execution.opportunityId).sort()).toEqual([
      "signal-monitor",
      "signal-raw",
    ]);
    expect(store.initiativeUpdates[0]).toMatchObject({ decision: "accepted" });
  });
});

describe("monthly intervention marker detection", () => {
  it("accepts the stored monthly implement shape and rejects signals or non-executable decisions", () => {
    expect(isExecutableMonthlyIntervention(interventionCard("a", "/blog/a"))).toBe(true);
    // The store may persist the canonical assessment shape alongside the monthly markers.
    expect(
      isExecutableMonthlyIntervention(
        interventionCard("canonical", "/blog/a", {
          recommendationDecision: {
            schemaVersion: "recommendation-decision/2",
            source: "monthly-review",
            disposition: "implement",
            readiness: "actionable",
            intervention: "update_page",
            change: "Rewrite the opening answer.",
            success: { measure: "Clicks to /blog/a rise over 90 days." },
            targets: [{ pageUrl: "https://example.test/blog/a", role: "update" }],
          },
        }),
      ),
    ).toBe(true);
    expect(isExecutableMonthlyIntervention(rawSignal())).toBe(false);
    expect(
      isExecutableMonthlyIntervention(
        interventionCard("b", "/blog/b", {
          recommendationDecision: monthlyDecision("/blog/b", "Watch.", { disposition: "monitor" }),
        }),
      ),
    ).toBe(false);
    expect(
      isExecutableMonthlyIntervention(
        interventionCard("c", "/blog/c", {
          recommendationDecision: monthlyDecision("/blog/c", "Check.", { readiness: "needs_investigation" }),
        }),
      ),
    ).toBe(false);
    expect(
      isExecutableMonthlyIntervention(
        interventionCard("d", "/blog/d", {
          recommendationDecision: monthlyDecision("/blog/d", "Revise.", {
            critique: { verdict: "revise", reason: "Thin evidence." },
          }),
        }),
      ),
    ).toBe(false);
    expect(
      isExecutableMonthlyIntervention(
        interventionCard("e", "/blog/e", {
          recommendationDecision: monthlyDecision("/blog/e", "   "),
        }),
      ),
    ).toBe(false);
  });
});

describe("direct delivery baseline capture", () => {
  it("captures the recorded target page, clicks/impressions and remains idempotent", async () => {
    const executions: Row[] = [];
    const tasks: Row[] = [];
    const baselines: Row[] = [];
    const opportunityUpdates: Row[] = [];
    const siteLookups: unknown[] = [];
    const opportunityRow: Row = {
      id: "op-page",
      projectId: PROJECT,
      status: "accepted",
      type: "O3_content_gap",
      title: "Fix the buying page",
      summary: "The page does not answer the buyer question.",
      dedupKey: "phase3:content_business:abc123",
      scoreInputs: {
        worth: {
          targetPages: ["/blog/a"],
          change: "Answer the buyer question in the opening.",
          successMeasure: "Clicks to the page rise over 90 days.",
        },
      },
      recommendationDecision: null,
    };
    const db = {
      $transaction(fn: (tx: unknown) => unknown) { return fn(this); },
      opportunity: {
        findFirst: async (args: { where: { id: string; projectId: string } }) =>
          args.where.id === opportunityRow.id && args.where.projectId === PROJECT
            ? { ...opportunityRow }
            : null,
        update: async ({ where, data }: { where: { id: string }; data: Row }) => {
          opportunityUpdates.push({ id: where.id, ...data });
          Object.assign(opportunityRow, data);
          return { id: where.id };
        },
      },
      opportunityExecution: {
        findUnique: async ({ where }: { where: { id: string } }) =>
          executions.find((execution) => execution.id === where.id) ?? null,
        create: async ({ data }: { data: Row }) => {
          const row = { ...data, id: typeof data.id === "string" ? data.id : `exec-${executions.length + 1}` };
          executions.push(row);
          return { id: row.id };
        },
      },
      task: {
        findFirst: async ({ where }: { where: { opportunityId: string } }) =>
          tasks.find((task) => task.opportunityId === where.opportunityId) ?? null,
        create: async ({ data }: { data: Row }) => {
          const row = { ...data, id: `task-${tasks.length + 1}` };
          tasks.push(row);
          return { id: row.id };
        },
        update: async ({ where, data }: { where: { id: string }; data: Row }) => {
          const task = tasks.find((entry) => entry.id === where.id);
          if (task) Object.assign(task, data);
          return { id: where.id };
        },
      },
      baseline: {
        create: async ({ data }: { data: Row }) => {
          baselines.push(data);
          return { id: `baseline-${baselines.length}` };
        },
      },
      site: {
        findFirst: async (args: unknown) => {
          siteLookups.push(args);
          return { domain: "example.test" };
        },
      },
      evidenceRecord: {
        findMany: async (args: { where: { kind: string } }) => {
          if (args.where.kind !== "gsc_page") return [];
          return [
            {
              dimensions: { url: "https://example.test/blog/a" },
              metrics: {
                "first_party:position": { value: 8 },
                "first_party:impressions": { value: 120 },
                "first_party:clicks": { value: 4 },
              },
              observedAt: new Date("2026-12-01T00:00:00Z"),
            },
          ];
        },
      },
    } as never;
    const input = {
      siteId: SITE,
      opportunityId: "op-page",
      executorId: "mcp:claude-code",
      workKind: "content" as const,
      note: "Answered the buyer question on the page.",
      deployedUrl: "https://example.test/blog/a",
      idempotencyKey: "baseline-run-1",
    };

    const first = await reportOpportunityWork(db, PROJECT, input);
    expect(first.executionId).toBe("baseline-run-1");
    expect(opportunityUpdates).toEqual([{ id: "op-page", status: "delivered" }]);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      opportunityId: "op-page",
      assignedTo: "mcp:claude-code",
      status: "delivered",
    });
    expect(baselines).toHaveLength(1);
    expect(baselines[0]).toMatchObject({
      taskId: "task-1",
      observedAt: new Date("2026-12-01T00:00:00Z"),
      metrics: {
        unobserved: false,
        reason: null,
        query: null,
        position: 8,
        competitorDomain: null,
        competitorPosition: null,
        url: "https://example.test/blog/a",
        impressions: 120,
        clicks: 4,
        scope: "page",
      },
    });
    // Domain resolved by the actual site id within the project, not the project's first site.
    expect(siteLookups).toEqual([
      { where: { id: SITE, projectId: PROJECT, retiredAt: null }, select: { domain: true } },
    ]);

    const second = await reportOpportunityWork(db, PROJECT, input);
    expect(second.executionId).toBe(first.executionId);
    expect(opportunityUpdates).toHaveLength(1);
    expect(executions).toHaveLength(1);
    expect(tasks).toHaveLength(1);
    expect(baselines).toHaveLength(1);
  });
});
