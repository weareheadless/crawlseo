import { describe, expect, it } from "vitest";

import {
  decideMonthlyWorkAdvice,
  readPendingWorkAdvice,
  workAdviceHeadline,
} from "@/lib/reports/monthly-work-advice";
import { validateMonthlyReview } from "@/lib/reports/monthly-review-analyst";
import { saveMonthlyReview } from "@/lib/reports/monthly-review-store";
import { loadMonthlyReviewBoard } from "@/lib/reports/monthly-review-board";

// Stored payloads are built dynamically in this fixture.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

const CITATIONS = { "trends.site.14.clicks": 21 };

function claim() {
  return { statement: "The month earned 21 clicks.", cite: "trends.site.14.clicks", value: 21 };
}

function draft(overrides: Row = {}): Row {
  return {
    diagnosis: {
      happened: "Clicks stayed flat across the month.",
      year: "The year earned 21 clicks.",
      cause: "No listed update explains a change.",
      attribution: "demand, because no listed update coincides with the change.",
      claims: [claim()],
    },
    initiatives: [
      {
        key: "recover",
        title: "Recover the page",
        outcome: "The page answers its query.",
        pages: ["/a"],
        evidence: [claim()],
        priority: "Highest measured loss.",
        done_when: "The page answers the query.",
        success_measure: "Clicks recover.",
        review_date: "2027-01-15",
        size: "medium",
      },
      {
        key: "expand",
        title: "Expand the guide",
        outcome: "The guide covers the question.",
        pages: ["/b"],
        evidence: [claim()],
        priority: "Second measured loss.",
        done_when: "The guide covers it.",
        success_measure: "Impressions rise.",
        review_date: "2027-01-15",
        size: "small",
      },
      {
        key: "prune",
        title: "Prune the archive",
        outcome: "Archive pages have a decision.",
        pages: ["/c"],
        evidence: [claim()],
        priority: "Maintenance.",
        done_when: "Each archive page is decided.",
        success_measure: "Archive count falls.",
        review_date: "2027-01-15",
        size: "small",
      },
    ],
    not_now: [{ idea: "Rebuild the site", reason: "The loss is on one page." }],
    last_month_verdict: "The earlier initiative was accepted and is in flight.",
    quality_findings: [],
    card_placements: [
      { card_id: "card-acc", placement: "kept", reason: "In flight, not part of this month's pages." },
      { card_id: "card-prog", placement: "kept", reason: "In progress, keep separate." },
      { card_id: "card-det", placement: "closed", reason: "Already satisfied." },
    ],
    work_advice: [],
    ...overrides,
  };
}

function validate(review: Row, overrides: Row = {}) {
  return validateMonthlyReview({
    review,
    citations: CITATIONS,
    openCardIds: ["card-acc", "card-prog", "card-det"],
    storedText: () => null,
    qualityFindingsRequired: false,
    interventionsRequired: false,
    storyRequired: false,
    cardStatuses: {
      "card-acc": "accepted",
      "card-prog": "in_progress",
      "card-det": "detected",
    },
    acceptedInitiativeIds: ["init-acc"],
    ...overrides,
  });
}

describe("validating advice on owner-accepted / in-progress work", () => {
  it("accepts stop/close/change advice for accepted or in-progress cards and accepted initiatives", () => {
    const result = validate(
      draft({
        work_advice: [
          { target_type: "card", target_id: "card-acc", action: "stop", reason: "The season has ended." },
          { target_type: "card", target_id: "card-prog", action: "close", reason: "The work is superseded." },
          {
            target_type: "card",
            target_id: "card-acc",
            action: "change",
            reason: "The angle is wrong.",
            recommended_change: "Reframe around the buyer's budget.",
          },
          {
            target_type: "initiative",
            target_id: "init-acc",
            action: "stop",
            reason: "The outcome is no longer wanted.",
          },
        ],
      }),
    );
    expect(result.issues).toEqual([]);
    expect(result.review?.work_advice).toHaveLength(4);
    expect(result.review?.work_advice[2]).toMatchObject({
      action: "change",
      recommended_change: "Reframe around the buyer's budget.",
    });
  });

  it("rejects advice on detected cards, unknown initiatives, change without a change, and duplicates", () => {
    const result = validate(
      draft({
        work_advice: [
          { target_type: "card", target_id: "card-det", action: "stop", reason: "Stop this." },
          { target_type: "initiative", target_id: "not-accepted", action: "stop", reason: "Stop this." },
          { target_type: "card", target_id: "card-acc", action: "change", reason: "Change this." },
          { target_type: "card", target_id: "card-acc", action: "stop", reason: "Stop this." },
          { target_type: "card", target_id: "card-acc", action: "stop", reason: "Stop it again." },
        ],
      }),
    );
    expect(result.ok).toBe(false);
    const messages = result.issues.map((issue) => `${issue.path}: ${issue.message}`);
    expect(messages.some((line) => line.includes("work_advice.0.target_id") && line.includes("accepted or in-progress"))).toBe(true);
    expect(messages.some((line) => line.includes("work_advice.1.target_id") && line.includes("accepted initiative"))).toBe(true);
    expect(messages.some((line) => line.includes("work_advice.2.recommended_change"))).toBe(true);
    expect(messages.some((line) => line.includes("work_advice.4") && line.includes("duplicate"))).toBe(true);
  });

  it("formats the proposal wording the board shows", () => {
    expect(workAdviceHeadline("stop", "The season has ended.")).toBe("Analyst suggests stopping: The season has ended.");
    expect(workAdviceHeadline("close", "It is superseded.")).toBe("Analyst suggests stopping: It is superseded.");
    expect(workAdviceHeadline("change", "The angle is wrong.")).toBe("Analyst suggests changing: The angle is wrong.");
  });
});

function makeFakeDb() {
  const state: {
    reviews: Row[];
    initiatives: Row[];
    opportunities: Row[];
    advice: Row[];
    sequence: number;
  } = {
    reviews: [],
    initiatives: [],
    opportunities: [],
    advice: [],
    sequence: 0,
  };
  const db: Row = {
    $transaction: async (fn: (tx: Row) => Promise<unknown>) => fn(db),
    monthlySiteReview: {
      findUnique: async (args: Row) => {
        const { siteId, cutoff } = args.where.siteId_cutoff;
        const row = state.reviews.find(
          (entry) => entry.siteId === siteId && entry.cutoff.getTime() === cutoff.getTime(),
        );
        return row ? structuredClone(row) : null;
      },
      upsert: async (args: Row) => {
        const existing = state.reviews.find(
          (row) => row.siteId === args.where.siteId_cutoff.siteId && row.cutoff.getTime() === args.where.siteId_cutoff.cutoff.getTime(),
        );
        if (existing) {
          Object.assign(existing, structuredClone(args.update));
          return structuredClone(existing);
        }
        state.sequence += 1;
        const row = {
          id: `review-${state.sequence}`,
          createdAt: new Date("2026-12-22T00:00:00Z"),
          ...structuredClone(args.create),
        };
        delete row.initiatives;
        state.reviews.push(row);
        for (const initiative of args.create.initiatives?.create ?? []) {
          state.sequence += 1;
          state.initiatives.push({
            id: `init-${state.sequence}`,
            reviewId: row.id,
            decision: "pending",
            decidedAt: null,
            decidedBy: null,
            decisionReason: null,
            agentTaskId: null,
            createdAt: new Date("2026-12-22T00:00:00Z"),
            ...structuredClone(initiative),
          });
        }
        return structuredClone(row);
      },
      findFirst: async (args: Row) => {
        const rows = state.reviews
          .filter((row) => Object.entries(args.where).every(([key, value]) => row[key] === value))
          .sort((a, b) => b.cutoff.getTime() - a.cutoff.getTime());
        const row = rows[0];
        if (!row) return null;
        return {
          ...structuredClone(row),
          initiatives: state.initiatives.filter((entry) => entry.reviewId === row.id).map((entry) => structuredClone(entry)),
        };
      },
    },
    monthlyInitiative: {
      findMany: async (args: Row) =>
        state.initiatives
          .filter((row) => row.reviewId === args.where.reviewId)
          .map((row) => ({ id: row.id, key: row.key })),
      update: async (args: Row) => {
        const row = state.initiatives.find((entry) => entry.id === args.where.id)!;
        Object.assign(row, structuredClone(args.data));
        return structuredClone(row);
      },
      updateMany: async (args: Row) => {
        let count = 0;
        for (const row of state.initiatives) {
          if (row.id !== args.where.id) continue;
          if (args.where.decision && row.decision !== args.where.decision) continue;
          Object.assign(row, structuredClone(args.data));
          count += 1;
        }
        return { count };
      },
      create: async (args: Row) => {
        state.sequence += 1;
        const row = {
          id: `init-${state.sequence}`,
          decision: "pending",
          decidedAt: null,
          decidedBy: null,
          decisionReason: null,
          agentTaskId: null,
          createdAt: new Date("2026-12-22T00:00:00Z"),
          ...structuredClone(args.data),
        };
        state.initiatives.push(row);
        return { id: row.id };
      },
      deleteMany: async () => ({ count: 0 }),
    },
    opportunity: {
      findMany: async (args: Row) => {
        const ids: string[] | undefined = args.where?.id?.in;
        const statuses: string[] | undefined = args.where?.status?.in;
        return state.opportunities
          .filter((row) => !ids || ids.includes(row.id))
          .filter((row) => !statuses || statuses.includes(row.status))
          .map((row) => structuredClone(row));
      },
      updateMany: async (args: Row) => {
        const rawStatus = args.where?.status;
        const statuses: string[] | undefined = rawStatus?.in ?? (typeof rawStatus === "string" ? [rawStatus] : undefined);
        let count = 0;
        for (const row of state.opportunities) {
          if (row.id !== args.where.id ||
              (args.where.projectId && row.projectId !== args.where.projectId) ||
              (args.where.siteId && row.siteId !== args.where.siteId)) continue;
          if (statuses && !statuses.includes(row.status)) continue;
          Object.assign(row, structuredClone(args.data));
          count += 1;
        }
        return { count };
      },
    },
    monthlyWorkAdvice: {
      upsert: async (args: Row) => {
        const key = args.where.reviewId_targetType_targetId_action;
        const existing = state.advice.find(
          (row) =>
            row.reviewId === key.reviewId &&
            row.targetType === key.targetType &&
            row.targetId === key.targetId &&
            row.action === key.action,
        );
        if (existing) {
          Object.assign(existing, structuredClone(args.update));
          return { id: existing.id };
        }
        state.sequence += 1;
        const row = {
          id: `advice-${state.sequence}`,
          status: "pending",
          decidedBy: null,
          decidedAt: null,
          createdAt: new Date("2026-12-22T00:00:00Z"),
          updatedAt: new Date("2026-12-22T00:00:00Z"),
          ...structuredClone(args.create),
        };
        state.advice.push(row);
        return { id: row.id };
      },
      deleteMany: async (args: Row) => {
        const before = state.advice.length;
        const keepIds: string[] = args.where?.id?.notIn ?? [];
        state.advice = state.advice.filter((row) => {
          if (args.where.reviewId && row.reviewId !== args.where.reviewId) return true;
          if (args.where.status && row.status !== args.where.status) return true;
          if (keepIds.length > 0) return keepIds.includes(row.id);
          return false;
        });
        return { count: before - state.advice.length };
      },
      findMany: async (args: Row) => {
        const ids: string[] | undefined = args.where?.targetId?.in;
        return state.advice
          .filter((row) => !args.where?.status || row.status === args.where.status)
          .filter((row) => !args.where?.targetType || row.targetType === args.where.targetType)
          .filter((row) => !ids || ids.includes(row.targetId))
          .map((row) => structuredClone(row));
      },
      findUnique: async (args: Row) => {
        const row = state.advice.find((entry) => entry.id === args.where.id);
        return row ? structuredClone(row) : null;
      },
      findFirst: async (args: Row) => {
        const row = state.advice.find((entry) =>
          Object.entries(args.where).every(([key, value]) => entry[key] === value),
        );
        return row ? structuredClone(row) : null;
      },
      update: async (args: Row) => {
        const row = state.advice.find((entry) => entry.id === args.where.id)!;
        Object.assign(row, structuredClone(args.data));
        return structuredClone(row);
      },
      updateMany: async (args: Row) => {
        let count = 0;
        for (const row of state.advice) {
          if (!Object.entries(args.where).every(([key, value]) => row[key] === value)) continue;
          Object.assign(row, structuredClone(args.data));
          count += 1;
        }
        return { count };
      },
    },
    site: {
      findUnique: async (args: Row) =>
        args.where.id === "site-1" ? { id: "site-1", projectId: "proj-1" } : null,
    },
  };
  return { db, state };
}

function reviewRowFor(cardPlacement: Row): Row {
  const doc = draft({
    initiatives: [
      {
        key: "recover",
        title: "Recover the page",
        outcome: "The page answers its query.",
        pages: ["/a"],
        evidence: [claim()],
        priority: "Highest measured loss.",
        done_when: "The page answers the query.",
        success_measure: "Clicks recover.",
        review_date: "2027-01-15",
        size: "medium",
      },
      {
        key: "expand",
        title: "Expand the guide",
        outcome: "The guide covers the question.",
        pages: ["/b"],
        evidence: [claim()],
        priority: "Second measured loss.",
        done_when: "The guide covers the question.",
        success_measure: "Impressions rise.",
        review_date: "2027-01-15",
        size: "small",
      },
      {
        key: "prune",
        title: "Prune the archive",
        outcome: "Archive pages have a decision.",
        pages: ["/c"],
        evidence: [claim()],
        priority: "Maintenance.",
        done_when: "Each archive page is decided.",
        success_measure: "Archive count falls.",
        review_date: "2027-01-15",
        size: "small",
      },
    ],
    card_placements: [cardPlacement],
    work_advice: [
      {
        target_type: "initiative",
        target_id: "init-acc",
        action: "stop",
        reason: "The outcome is no longer wanted.",
      },
    ],
  });
  return {
    status: "valid",
    review: doc,
    issues: [],
    model: "fixture",
    spend: { toolCalls: 0, paidCalls: 0, costMicros: 0 },
    usage: { promptTokens: 0, completionTokens: 0, costMicros: 0 },
    promptChars: 0,
    turns: 0,
  } as never;
}

describe("storing advice without rewinding accepted work", () => {
  it("turns a closed placement on an accepted card into a stop proposal and leaves the card accepted", async () => {
    const { db, state } = makeFakeDb();
    state.opportunities.push({
      id: "card-acc",
      projectId: "proj-1",
      status: "accepted",
      title: "Accepted card",
      summary: "In flight.",
      decidedBy: "owner",
      decidedAt: new Date("2026-11-24T00:00:00Z"),
    });
    const result = await saveMonthlyReview({
      db: db as never,
      projectId: "proj-1",
      siteId: "site-1",
      cutoff: new Date("2026-12-17T23:59:59.999Z"),
      periodStart: new Date("2025-09-01T00:00:00.000Z"),
      pack: {},
      run: {
        status: "failed",
        review: null,
        raw: null,
        issues: [{ path: "run", message: "unused" }],
        spend: { toolCalls: 0, paidCalls: 0, costMicros: 0 },
        usage: { promptTokens: 0, completionTokens: 0, costMicros: 0 },
        promptChars: 0,
        turns: 0,
        model: "fixture",
        provider: null,
      },
    });
    expect(result).toBeTruthy();
    // No valid review means no advice write; use the valid run below.
    expect(state.advice).toHaveLength(0);

    state.initiatives.push({
      id: "init-acc",
      reviewId: "previous-review",
      key: "accepted-work",
      title: "Accepted work",
      outcome: "Outcome",
      pages: ["/a"],
      evidence: [],
      priority: "",
      doneWhen: "",
      successMeasure: "Measure",
      reviewDate: new Date("2027-01-15T00:00:00Z"),
      size: "medium",
      decision: "accepted",
      decidedAt: null,
      decidedBy: "owner",
      decisionReason: null,
      agentTaskId: null,
    });
    await saveMonthlyReview({
      db: db as never,
      projectId: "proj-1",
      siteId: "site-1",
      cutoff: new Date("2026-12-17T23:59:59.999Z"),
      periodStart: new Date("2025-09-01T00:00:00.000Z"),
      pack: {},
      run: reviewRowFor({ card_id: "card-acc", placement: "closed", reason: "The season has ended." }) as never,
    });
    const opportunity = state.opportunities.find((row) => row.id === "card-acc")!;
    expect(opportunity.status).toBe("accepted");
    expect(state.advice.map((row) => `${row.targetType}:${row.targetId}:${row.action}`).sort()).toEqual([
      "card:card-acc:stop",
      "initiative:init-acc:stop",
    ]);
    const cardAdvice = state.advice.find((row) => row.targetType === "card")!;
    expect(cardAdvice.reason).toBe("The season has ended.");
  });

  it("shows initiative advice on the board and accepts/dismisses without automatic mutation", async () => {
    const { db, state } = makeFakeDb();
    state.reviews.push({
      id: "review-1",
      projectId: "proj-1",
      siteId: "site-1",
      cutoff: new Date("2026-12-17T23:59:59.999Z"),
      periodStart: new Date("2025-09-01T00:00:00Z"),
      periodEnd: new Date("2026-12-17T23:59:59.999Z"),
      status: "valid",
      pack: {},
      packHash: "hash",
      review: { diagnosis: null, not_now: [], last_month_verdict: null, card_placements: [], initiatives: [], interventions: [] },
    });
    state.initiatives.push({
      id: "init-acc",
      reviewId: "review-1",
      key: "accepted-work",
      title: "Accepted work",
      outcome: "Outcome",
      pages: ["/a"],
      evidence: [],
      priority: "",
      doneWhen: "",
      successMeasure: "Measure",
      reviewDate: new Date("2027-01-15T00:00:00Z"),
      size: "medium",
      decision: "accepted",
      decidedAt: null,
      decidedBy: "owner",
      decisionReason: null,
      agentTaskId: null,
    });
    state.opportunities.push({
      id: "card-acc",
      projectId: "proj-1",
      siteId: "site-1",
      status: "accepted",
      title: "Accepted card",
      summary: "In flight.",
    });
    state.advice.push(
      {
        id: "advice-card",
        projectId: "proj-1",
        siteId: "site-1",
        reviewId: "review-1",
        targetType: "card",
        targetId: "card-acc",
        action: "stop",
        reason: "The season has ended.",
        recommendedChange: null,
        status: "pending",
        decidedBy: null,
        decidedAt: null,
        createdAt: new Date(),
      },
      {
        id: "advice-init",
        projectId: "proj-1",
        siteId: "site-1",
        reviewId: "review-1",
        targetType: "initiative",
        targetId: "init-acc",
        action: "stop",
        reason: "The outcome is no longer wanted.",
        recommendedChange: null,
        status: "pending",
        decidedBy: null,
        decidedAt: null,
        createdAt: new Date(),
      },
    );
    const board = await loadMonthlyReviewBoard(db as never, { siteId: "site-1", projectId: "proj-1" });
    expect(board.initiatives[0]?.advice).toHaveLength(1);
    expect(board.initiatives[0]?.advice?.[0]).toMatchObject({ targetId: "init-acc", action: "stop" });

    const pending = await readPendingWorkAdvice(db as never, {
      siteId: "site-1",
      projectId: "proj-1",
      targetType: "card",
      targetIds: ["card-acc"],
    });
    expect(pending).toHaveLength(1);

    const accepted = await decideMonthlyWorkAdvice(db as never, {
      siteId: "site-1",
      adviceId: "advice-card",
      decision: "accepted",
      decidedBy: "owner",
    });
    expect(accepted.status).toBe("accepted");
    expect(state.opportunities[0]).toMatchObject({ status: "parked" });
    expect(state.opportunities[0]?.parkReason).toContain("Analyst advice accepted: The season has ended.");

    const dismissed = await decideMonthlyWorkAdvice(db as never, {
      siteId: "site-1",
      adviceId: "advice-init",
      decision: "dismissed",
      decidedBy: "owner",
    });
    expect(dismissed.status).toBe("dismissed");
    expect(state.initiatives[0]?.decision).toBe("accepted");
  });
});
