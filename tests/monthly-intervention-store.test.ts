import { describe, expect, it } from "vitest";

import { decisionView } from "@/lib/opportunities/decision-view";
import { readOpportunityBoard, readWorkBrief } from "@/lib/opportunities/board";
import { readOutcomeRecord } from "@/lib/opportunities/outcomes";
import {
  buildMonthlyInterventionDecision,
  monthlyInterventionDedupKey,
  monthlyInterventionPageKey,
  monthlyInterventionTargetUrl,
  persistMonthlyInterventions,
} from "@/lib/reports/monthly-intervention-store";
import type { MonthlyIntervention } from "@/lib/reports/monthly-interventions";
import { saveMonthlyReview } from "@/lib/reports/monthly-review-store";
import type { MonthlyReviewRunResult } from "@/lib/reports/monthly-review-analyst";

// Stored payloads are read loosely in these fixtures: the shapes are built
// dynamically, and every field the test depends on is asserted by name.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

type State = {
  sites: Row[];
  reviews: Row[];
  initiatives: Row[];
  opportunities: Row[];
  executions: Row[];
  outcomeTasks: Row[];
  sequence: number;
};

function initialState(): State {
  return {
    sites: [{ id: "site-1", domain: "example.test", projectId: "proj-1" }],
    reviews: [],
    initiatives: [],
    opportunities: [],
    executions: [],
    outcomeTasks: [],
    sequence: 0,
  };
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function whereMatches(row: Row, where: Row = {}): boolean {
  for (const [key, expected] of Object.entries(where)) {
    if (expected === undefined) continue;
    if (expected === null) {
      if (row[key] != null) return false;
      continue;
    }
    if (expected && typeof expected === "object" && !(expected instanceof Date)) {
      if (Array.isArray(expected.in) && !expected.in.includes(row[key])) return false;
      if (Array.isArray(expected.notIn) && expected.notIn.includes(row[key])) return false;
      if ("not" in expected) {
        if (expected.not === null) {
          if (row[key] == null) return false;
        } else if (row[key] === expected.not) return false;
      }
      if (expected.none && row[key] != null) return false;
      continue;
    }
    if (key === "cutoff" && row.cutoff instanceof Date && expected instanceof Date) {
      if (row.cutoff.getTime() !== expected.getTime()) return false;
      continue;
    }
    if (row[key] !== expected) return false;
  }
  return true;
}

function makeFakeDb(options: { transaction?: boolean; failCreate?: boolean } = {}) {
  let state = initialState();
  const db: Row = {
    site: {
      findUnique: async (args: Row) => {
        const row = state.sites.find((site) => site.id === args.where.id);
        return row ? clone(row) : null;
      },
      findFirst: async (args: Row) => {
        const row = state.sites.find((site) => whereMatches(site, args.where));
        return row ? clone(row) : null;
      },
    },
    monthlySiteReview: {
      findUnique: async (args: Row) => {
        const { siteId, cutoff } = args.where.siteId_cutoff;
        const row = state.reviews.find(
          (entry) => entry.siteId === siteId && entry.cutoff instanceof Date && entry.cutoff.getTime() === cutoff.getTime()
        );
        return row ? clone(row) : null;
      },
      upsert: async (args: Row) => {
        const siteId = args.where.siteId_cutoff.siteId;
        const cutoff = args.where.siteId_cutoff.cutoff;
        let row = state.reviews.find(
          (entry) => entry.siteId === siteId && entry.cutoff instanceof Date && entry.cutoff.getTime() === cutoff.getTime()
        );
        if (row) {
          Object.assign(row, clone(args.update));
        } else {
          state.sequence += 1;
          const created: Row = { id: `review-${state.sequence}`, ...clone(args.create) };
          delete created.initiatives;
          state.reviews.push(created);
          row = created;
          for (const initiative of args.create.initiatives?.create ?? []) {
            state.sequence += 1;
            state.initiatives.push({
              id: `init-${state.sequence}`,
              reviewId: created.id,
              decision: "pending",
              decidedAt: null,
              decidedBy: null,
              decisionReason: null,
              agentTaskId: null,
              createdAt: new Date("2026-12-21T12:00:00Z"),
              ...initiative,
            });
          }
        }
        return clone(row);
      },
    },
    monthlyInitiative: {
      findMany: async (args: Row) =>
        state.initiatives.filter((row) => whereMatches(row, args.where)).map(clone),
      create: async (args: Row) => {
        state.sequence += 1;
        const row = {
          id: `init-${state.sequence}`,
          decision: "pending",
          decidedAt: null,
          decidedBy: null,
          decisionReason: null,
          agentTaskId: null,
          createdAt: new Date("2026-12-21T12:00:00Z"),
          ...clone(args.data),
        };
        state.initiatives.push(row);
        return { id: row.id };
      },
      update: async (args: Row) => {
        const row = state.initiatives.find((entry) => entry.id === args.where.id);
        if (!row) throw new Error("initiative not found");
        Object.assign(row, clone(args.data));
        return clone(row);
      },
      updateMany: async (args: Row) => {
        let count = 0;
        for (const row of state.initiatives) {
          if (!whereMatches(row, args.where)) continue;
          Object.assign(row, clone(args.data));
          count += 1;
        }
        return { count };
      },
      deleteMany: async (args: Row) => {
        const before = state.initiatives.length;
        state.initiatives = state.initiatives.filter((row) => {
          if (!whereMatches(row, args.where)) return true;
          if (row.decision !== "pending") return true;
          if (state.opportunities.some((opportunity) => opportunity.initiativeId === row.id)) return true;
          return false;
        });
        return { count: before - state.initiatives.length };
      },
    },
    opportunity: {
      findMany: async (args: Row) => {
        const rows = state.opportunities.filter((row) => whereMatches(row, args.where));
        return rows.map((row) => {
          const copy = clone(row);
          if (args.select?.tasks) {
            copy.tasks = Array.isArray(row.tasks) ? clone(row.tasks) : [];
          }
          if (args.select?.opportunityExecutions) {
            copy.opportunityExecutions = Array.isArray(row.executions) ? clone(row.executions) : [];
          }
          return copy;
        });
      },
      findFirst: async (args: Row) => {
        const row = state.opportunities.find((entry) => whereMatches(entry, args.where));
        return row ? clone(row) : null;
      },
      create: async (args: Row) => {
        if (options.failCreate) throw new Error("injected opportunity write failure");
        state.sequence += 1;
        const now = new Date("2026-12-21T12:00:00Z");
        const row = {
          id: `opp-${state.sequence}`,
          status: "detected",
          scoreValue: null,
          decidedBy: null,
          decidedAt: null,
          parkReason: null,
          initiativeId: null,
          createdAt: now,
          firstDetectedAt: now,
          updatedAt: now,
          tasks: [],
          executions: [],
          ...clone(args.data),
        };
        state.opportunities.push(row);
        return clone(row);
      },
      updateMany: async (args: Row) => {
        let count = 0;
        for (const row of state.opportunities) {
          if (!whereMatches(row, args.where)) continue;
          Object.assign(row, clone(args.data), { updatedAt: new Date("2026-12-21T12:10:00Z") });
          count += 1;
        }
        return { count };
      },
    },
    opportunityExecution: {
      findMany: async (args: Row) =>
        state.executions
          .filter((row) => whereMatches(row, args.where))
          .map(clone),
    },
    keyword: {
      groupBy: async () => [],
      findMany: async () => [],
    },
    task: {
      findMany: async () => clone(state.outcomeTasks),
    },
  };
  if (options.transaction !== false) {
    db.$transaction = async (fn: (tx: Row) => Promise<unknown>, txOptions?: unknown) => {
      transactionOptions.push(txOptions);
      const snapshot = clone(state);
      try {
        return await fn(db);
      } catch (error) {
        state = snapshot;
        throw error;
      }
    };
  }
  return {
    db: db as never,
    get state() {
      return state;
    },
    setState(next: Partial<State>) {
      state = { ...state, ...next };
    },
  };
}

function implementIntervention(overrides: Partial<MonthlyIntervention> = {}): MonthlyIntervention {
  return {
    initiative_key: "recover",
    target_page: "/blog/a",
    card_ids: ["source-1"],
    disposition: "implement",
    change: "Rewrite the opening to answer the safety question with a dated source.",
    title: "Rewrite the safety guide opening",
    type: "O1_winnable_rank",
    dimension: "seo",
    evidence_class: "measured",
    rationale: {
      statement: "The page earned 5 clicks in the current window.",
      cite: "movers.losers[url=https://example.test/blog/a].current_clicks",
      value: 5,
    },
    done_when: "The first screen answers the question and cites a dated source.",
    measure: "Non-brand clicks to /blog/a over 90 days.",
    baseline: {
      cite: "movers.losers[url=https://example.test/blog/a].current_clicks",
      value: 5,
      window: "2026-09-18..2026-12-17",
    },
    missing_facts: [],
    ...overrides,
  };
}

function reviewOnlyInterventions(): MonthlyIntervention[] {
  return [
    {
      initiative_key: "recover",
      target_page: "/blog/b",
      card_ids: [],
      disposition: "investigate",
      question: "Does /blog/b still contain the old year?",
      rationale: {
        statement: "The site earned 270 impressions in the last month.",
        cite: "trends.site.14.impressions",
        value: 270,
      },
      done_when: "The stored copy is checked for the stale year.",
      measure: "Days until the verification answer is recorded.",
      baseline: { cite: "trends.site.14.impressions", value: 270, window: "2026-11-01..2026-12-17" },
      missing_facts: ["current stored copy of /blog/b"],
    },
    {
      initiative_key: "recover",
      target_page: "/blog/c",
      card_ids: [],
      disposition: "monitor",
      question: "Does /blog/c regain clicks next month?",
      rationale: {
        statement: "The month had 21 clicks.",
        cite: "trends.site.14.clicks",
        value: 21,
      },
      done_when: "A second measurement window is available.",
      measure: "Clicks to /blog/c in the next window.",
      baseline: { cite: "trends.site.14.clicks", value: 21, window: "2026-11-01..2026-11-30" },
      missing_facts: [],
    },
  ];
}

function makeReview(options: { interventions?: MonthlyIntervention[] | null } = {}): Row {
  const interventions =
    options.interventions === null ? undefined : options.interventions ?? [implementIntervention(), ...reviewOnlyInterventions()];
  return {
    diagnosis: { happened: "Clicks fell.", year: "Twelve months.", cause: "Unclear.", attribution: "Unknown.", claims: [] },
    initiatives: [
      {
        key: "recover",
        title: "Recover the buying pages",
        outcome: "Every buying page answers its own query.",
        pages: ["/blog/a", "/blog/b", "/blog/c"],
        evidence: [{ statement: "The month had 21 clicks.", cite: "trends.site.14.clicks", value: 21 }],
        priority: "It lost the most clicks.",
        done_when: "Each page answers its question.",
        success_measure: "Non-brand clicks rise over 90 days.",
        review_date: "2027-01-15",
        size: "medium",
      },
    ],
    ...(interventions === undefined ? {} : { interventions }),
    not_now: [],
    last_month_verdict: "No earlier review exists.",
    quality_findings: [],
    card_placements: [
      { card_id: "source-1", placement: "attached", initiative_key: "recover", reason: "Same page work." },
    ],
  };
}

function runResult(review: Row | null): MonthlyReviewRunResult {
  return {
    status: "valid",
    review,
    raw: null,
    issues: [],
    spend: { toolCalls: 0, paidCalls: 0, costMicros: 0 },
    usage: { promptTokens: 0, completionTokens: 0, costMicros: 0 },
    promptChars: 0,
    turns: 1,
    model: "test-model",
    provider: null,
  } as unknown as MonthlyReviewRunResult;
}

function seedSourceCard(state: State, overrides: Row = {}): void {
  state.opportunities.push({
    id: "source-1",
    projectId: "proj-1",
    siteId: "site-1",
    type: "O7_technical_defect",
    status: "detected",
    dimension: "technical",
    title: "Old duplicate title signal",
    summary: "A detector card for the same page.",
    dedupKey: "O7:https://example.test/blog/a:DUPLICATE_TITLE",
    scoreValue: 10,
    scoreInputs: {},
    recommendationDecision: null,
    evidenceClass: "technical",
    detectedBy: "crawl-detector",
    firstDetectedAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-01T00:00:00Z"),
    initiativeId: null,
    decidedBy: null,
    decidedAt: null,
    tasks: [],
    executions: [],
    ...overrides,
  });
}

function saveInput(review: Row) {
  return {
    projectId: "proj-1",
    siteId: "site-1",
    cutoff: new Date("2026-12-17T23:59:59.999Z"),
    periodStart: new Date("2026-12-01T00:00:00.000Z"),
    pack: { site: { domain: "example.test" }, period: { start: "2026-12-01" } },
    run: runResult(review),
  };
}

const transactionOptions: unknown[] = [];

describe("monthly intervention persistence", () => {
  it("requires both identifiers before resolving or writing interventions", async () => {
    const input = {
      db: makeFakeDb().db, reviewId: "review", interventions: [], initiativeIdByKey: new Map(),
    };
    for (const scope of [{ projectId: "", siteId: "s" }, { projectId: "p", siteId: "" }]) {
      await expect(persistMonthlyInterventions({ ...input, ...scope } as never)).rejects.toThrow("require a project and site");
    }
  });

  it("gives the save transaction a ceiling a real remote write fits in", async () => {
    transactionOptions.length = 0;
    const fake = makeFakeDb({ transaction: true });
    seedSourceCard(fake.state);
    await saveMonthlyReview({ db: fake.db, ...saveInput(makeReview()) } as never);
    // Prisma's 5s default expired on a real save; the monthly write needs far more room.
    expect(transactionOptions).toEqual([{ maxWait: 10_000, timeout: 120_000 }]);
  });

  it("saves a hold without creating work or changing accepted decisions", async () => {
    const fake = makeFakeDb({ transaction: true });
    seedSourceCard(fake.state);
    await saveMonthlyReview({ db: fake.db, ...saveInput(makeReview()) } as never);
    const prior = fake.state.initiatives[0]!;
    prior.decision = "accepted";
    const count = fake.state.opportunities.length;
    const hold = { ...makeReview(), initiatives: [], interventions: [], card_placements: [] };
    await saveMonthlyReview({ db: fake.db, ...saveInput(hold) } as never);
    expect(fake.state.initiatives).toMatchObject([{ id: prior.id, decision: "accepted" }]);
    expect(fake.state.opportunities).toHaveLength(count);
  });

  it("records a first failed run but preserves the prior review and initiatives on refusal", async () => {
    const fake = makeFakeDb();
    const cutoff = new Date("2026-12-17T23:59:59.999Z");
    const first = saveInput(makeReview());
    await saveMonthlyReview({ db: fake.db, ...first } as never);
    const reviewBefore = clone(fake.state.reviews);
    const initiativesBefore = clone(fake.state.initiatives);
    const failed = {
      ...first,
      run: {
        ...runResult(null),
        status: "failed",
        review: null,
        issues: [{ path: "run", message: "Every AI account refused: insufficient credits" }],
      },
    };

    await saveMonthlyReview({ db: fake.db, ...failed } as never);
    expect(fake.state.reviews).toEqual(reviewBefore);
    expect(fake.state.initiatives).toEqual(initiativesBefore);

    const fresh = makeFakeDb();
    await saveMonthlyReview({ db: fresh.db, ...failed } as never);
    expect(fresh.state.reviews).toMatchObject([
      { status: "failed", validationErrors: [{ message: "Every AI account refused: insufficient credits" }] },
    ]);
    expect(fresh.state.initiatives).toHaveLength(0);
  });

  it("takes an initiative a re-run no longer proposes out of the plan, and restores it when proposed again", async () => {
    const fake = makeFakeDb({ transaction: true });
    seedSourceCard(fake.state);
    const full = makeReview();
    const hold = { ...makeReview(), initiatives: [], interventions: [], card_placements: [] };

    await saveMonthlyReview({ db: fake.db, ...saveInput(full) } as never);
    const initiative = fake.state.initiatives[0]!;
    const open = fake.state.opportunities.filter((row) => row.initiativeId === initiative.id && row.status === "detected");
    const closed = fake.state.opportunities.filter((row) => row.initiativeId === initiative.id && row.status !== "detected");
    expect(open.length).toBeGreaterThan(0);
    expect(closed.length).toBeGreaterThan(0);

    // Undecided: open cards return to the board on their own; the closed card
    // still names it, so it stays as history, withdrawn rather than pending.
    await saveMonthlyReview({ db: fake.db, ...saveInput(hold) } as never);
    expect(fake.state.initiatives).toMatchObject([
      { id: initiative.id, decision: "withdrawn", decidedBy: "monthly-review" },
    ]);
    for (const card of open) {
      expect(fake.state.opportunities.find((row) => row.id === card.id)!.initiativeId).toBeNull();
    }
    for (const card of closed) {
      expect(fake.state.opportunities.find((row) => row.id === card.id)!.initiativeId).toBe(initiative.id);
    }

    // Proposed again by key: the review's own withdrawal lifts.
    await saveMonthlyReview({ db: fake.db, ...saveInput(full) } as never);
    expect(fake.state.initiatives).toMatchObject([
      { id: initiative.id, decision: "pending", decidedBy: null, decisionReason: null },
    ]);
    // With no card left naming it, an undecided proposal that disappears is removed.
    for (const row of fake.state.opportunities) if (row.initiativeId === initiative.id) row.initiativeId = null;
    await saveMonthlyReview({ db: fake.db, ...saveInput(hold) } as never);
    expect(fake.state.initiatives).toHaveLength(0);
  });

  it("creates an ordinary detected opportunity only for implement and keeps investigate/monitor review-only", async () => {
    const fake = makeFakeDb();
    seedSourceCard(fake.state);

    const stored = (await saveMonthlyReview({ db: fake.db, ...saveInput(makeReview()) } as never)) as unknown as Row;

    expect(stored.interventions).toMatchObject({ created: 1, updated: 0, unchanged: 0, parked: 1, reviewOnly: 2 });
    const created = fake.state.opportunities.find((row) => row.detectedBy === "monthly-review")!;
    expect(created).toBeTruthy();
    expect(created).toMatchObject({
      projectId: "proj-1",
      status: "detected",
      type: "O1_winnable_rank",
      dimension: "seo",
      evidenceClass: "measured",
      title: "Rewrite the safety guide opening",
      summary: "The page earned 5 clicks in the current window.",
      scoreValue: null,
      detectedBy: "monthly-review",
    });
    // No score was fabricated, and the card is attached to its initiative row.
    const initiative = fake.state.initiatives.find((row) => row.key === "recover")!;
    expect(created.initiativeId).toBe(initiative.id);
    expect(created.scoreInputs).toEqual({
      worth: {
        targetPages: ["https://example.test/blog/a"],
        change: "Rewrite the opening to answer the safety question with a dated source.",
        successMeasure: "Non-brand clicks to /blog/a over 90 days.",
        readiness: "actionable",
        disposition: "implement",
      },
    });

    // Explicit fields and citations live in recommendationDecision, in a shape
    // the real decisionView, board and outcome helpers can read.
    const view = decisionView(created.recommendationDecision);
    expect(view).toEqual({
      action: "Rewrite the opening to answer the safety question with a dated source.",
      successMeasure: "Non-brand clicks to /blog/a over 90 days.",
      rationale: "The page earned 5 clicks in the current window.",
      pageUrl: "https://example.test/blog/a",
      newPage: false,
    });
    const decision = created.recommendationDecision as Row;
    expect(decision).toMatchObject({
      disposition: "implement",
      readiness: "actionable",
      doneWhen: "The first screen answers the question and cites a dated source.",
      done_when: "The first screen answers the question and cites a dated source.",
      lane: "content_business",
      supportingCardIds: ["source-1"],
      card_ids: ["source-1"],
      baseline: {
        cite: "movers.losers[url=https://example.test/blog/a].current_clicks",
        value: 5,
        window: "2026-09-18..2026-12-17",
      },
      rationaleClaim: {
        statement: "The page earned 5 clicks in the current window.",
        cite: "movers.losers[url=https://example.test/blog/a].current_clicks",
        value: 5,
      },
      success: { measure: "Non-brand clicks to /blog/a over 90 days." },
      targets: [{ pageUrl: "https://example.test/blog/a", role: "update" }],
    });

    // Only the detected source signal was parked, with a traceable reason.
    const source = fake.state.opportunities.find((row) => row.id === "source-1")!;
    expect(source).toMatchObject({ status: "parked", decidedBy: "monthly-review" });
    expect(source.initiativeId).toBe(initiative.id);
    expect(source.parkReason).toContain("superseded_by_monthly_intervention");
    expect(source.parkReason).toContain(created.id);
    expect(source.parkReason).toContain(created.dedupKey);
    expect(source.parkReason).toContain(stored.id);
    // Investigate/monitor created no cards and did not touch the review body.
    expect(fake.state.opportunities).toHaveLength(2);
    expect(fake.state.opportunities.some((row) => row.dedupKey?.includes("/blog/b"))).toBe(false);
    const savedReview = fake.state.reviews[0]!.review as Row;
    expect(savedReview.interventions).toHaveLength(3);
  });

  it("uses a fragment-free stable identity across project/site/page/type and resolves absolute URLs from the site domain", async () => {
    expect(monthlyInterventionPageKey("/blog/a#top")).toBe("/blog/a");
    expect(monthlyInterventionPageKey("/blog/a/#pricing")).toBe("/blog/a");
    expect(monthlyInterventionPageKey("/es/blog/a?lang=es#x")).toBe("/es/blog/a?lang=es");

    const base = { projectId: "p1", siteId: "s1", targetPage: "/blog/a#one", type: "O1_winnable_rank" };
    expect(monthlyInterventionDedupKey(base)).toBe(monthlyInterventionDedupKey({ ...base, targetPage: "/blog/a#two" }));
    expect(monthlyInterventionDedupKey(base)).not.toContain("#");
    expect(monthlyInterventionDedupKey(base)).toBe(monthlyInterventionDedupKey({ ...base, targetPage: "/blog/a" }));
    expect(monthlyInterventionDedupKey(base)).not.toBe(
      monthlyInterventionDedupKey({ ...base, targetPage: "/blog/a?lang=es" })
    );
    expect(monthlyInterventionDedupKey(base)).not.toBe(
      monthlyInterventionDedupKey({ ...base, siteId: "s2" })
    );
    expect(monthlyInterventionDedupKey(base)).not.toBe(
      monthlyInterventionDedupKey({ ...base, type: "O3_content_gap" })
    );
    expect(monthlyInterventionDedupKey(base)).not.toBe(
      monthlyInterventionDedupKey({ ...base, projectId: "p2" })
    );
    expect(monthlyInterventionTargetUrl("/blog/a?x=1#frag", "example.test")).toBe(
      "https://example.test/blog/a?x=1"
    );
    expect(monthlyInterventionTargetUrl("/blog/a", "https://www.example.test/")).toBe(
      "https://www.example.test/blog/a"
    );

    const fake = makeFakeDb();
    seedSourceCard(fake.state);
    const fragmentReview = makeReview({
      interventions: [
        implementIntervention({ target_page: "/blog/a#section", card_ids: [] }),
      ],
    });
    fragmentReview.card_placements = [];
    await saveMonthlyReview({ db: fake.db, ...saveInput(fragmentReview) } as never);
    const created = fake.state.opportunities.find((row) => row.detectedBy === "monthly-review")!;
    expect(created.dedupKey).not.toContain("#");
    expect(created.dedupKey).toContain("/blog/a");
    expect((created.recommendationDecision as Row).targets[0].pageUrl).toBe("https://example.test/blog/a");
  });

  it("is idempotent on rerun: same row, no duplicate, no score, and no repeated parking", async () => {
    const fake = makeFakeDb();
    seedSourceCard(fake.state);
    const input = saveInput(makeReview());

    const first = (await saveMonthlyReview({ db: fake.db, ...input } as never)) as unknown as Row;
    expect(first.interventions).toMatchObject({ created: 1, parked: 1 });
    const createdId = fake.state.opportunities.find((row) => row.detectedBy === "monthly-review")!.id;
    const sourceReason = fake.state.opportunities.find((row) => row.id === "source-1")!.parkReason;
    const saved = fake.state.opportunities.find((row) => row.id === createdId)!;
    saved.recommendationDecision = Object.fromEntries(Object.entries(saved.recommendationDecision).reverse());

    const second = (await saveMonthlyReview({ db: fake.db, ...input } as never)) as unknown as Row;
    expect(second.interventions).toMatchObject({ created: 0, updated: 0, unchanged: 1, parked: 0 });
    expect(fake.state.opportunities.filter((row) => row.detectedBy === "monthly-review")).toHaveLength(1);
    expect(fake.state.opportunities.find((row) => row.detectedBy === "monthly-review")!.id).toBe(createdId);
    expect(fake.state.opportunities.find((row) => row.id === "source-1")!.parkReason).toBe(sourceReason);

    // A later review with the same identity updates the same detected row.
    const changed = makeReview({
      interventions: [
        implementIntervention({
          change: "Rewrite the answer and add a dated source table.",
          measure: "Clicks to /blog/a rise over 90 days.",
        }),
        ...reviewOnlyInterventions(),
      ],
    });
    const third = (await saveMonthlyReview({ db: fake.db, ...saveInput(changed) } as never)) as unknown as Row;
    expect(third.interventions).toMatchObject({ created: 0, updated: 1, unchanged: 0 });
    const updated = fake.state.opportunities.find((row) => row.detectedBy === "monthly-review")!;
    expect(updated.id).toBe(createdId);
    expect(updated.recommendationDecision.change).toBe(
      "Rewrite the answer and add a dated source table."
    );
    expect(fake.state.opportunities).toHaveLength(2);
  });

  it("never replaces accepted, decided or executed work and leaves already decided source cards alone", async () => {
    const fake = makeFakeDb();
    seedSourceCard(fake.state, { id: "source-accepted", status: "accepted", decidedBy: "dana" });
    const acceptedDecision = { change: "Accepted earlier change", disposition: "implement" };
    // Seed the same stable identity an earlier accepted card owns.
    const key = monthlyInterventionDedupKey({
      projectId: "proj-1",
      siteId: "site-1",
      targetPage: "/blog/a",
      type: "O1_winnable_rank",
    });
    fake.state.opportunities.push({
      id: "accepted-opp",
      projectId: "proj-1",
      siteId: "site-1",
      type: "O1_winnable_rank",
      status: "accepted",
      dimension: "seo",
      title: "Accepted original title",
      summary: "Accepted original summary",
      dedupKey: key,
      scoreValue: 44,
      scoreInputs: { worth: { volume: 10 } },
      recommendationDecision: acceptedDecision,
      evidenceClass: "estimated",
      detectedBy: "detector",
      decidedBy: "dana",
      decidedAt: new Date("2026-12-10T00:00:00Z"),
      initiativeId: null,
      firstDetectedAt: new Date("2026-12-05T00:00:00Z"),
      updatedAt: new Date("2026-12-10T00:00:00Z"),
      tasks: [],
      executions: [],
    });
    const review = makeReview({
      interventions: [
        implementIntervention({ card_ids: ["source-accepted"] }),
        ...reviewOnlyInterventions(),
      ],
    });

    const stored = (await saveMonthlyReview({ db: fake.db, ...saveInput(review) } as never)) as unknown as Row;

    expect(stored.interventions).toMatchObject({ created: 0, updated: 0, skipped: 1 });
    const accepted = fake.state.opportunities.find((row) => row.id === "accepted-opp")!;
    expect(accepted).toMatchObject({
      status: "accepted",
      title: "Accepted original title",
      summary: "Accepted original summary",
      scoreValue: 44,
      decidedBy: "dana",
      initiativeId: null,
    });
    expect(accepted.recommendationDecision).toEqual(acceptedDecision);
    expect(fake.state.opportunities.filter((row) => row.dedupKey === key)).toHaveLength(1);
    // The accepted source card is protected work; it is not parked or altered.
    expect(fake.state.opportunities.find((row) => row.id === "source-accepted")).toMatchObject({
      status: "accepted",
      decidedBy: "dana",
    });
  });

  it("leaves an executed detected row with the same identity untouched and does not park executed source signals", async () => {
    const fake = makeFakeDb();
    seedSourceCard(fake.state, {
      id: "source-executed",
      tasks: [{ id: "task-existing" }],
    });
    const key = monthlyInterventionDedupKey({
      projectId: "proj-1",
      siteId: "site-1",
      targetPage: "/blog/a",
      type: "O1_winnable_rank",
    });
    fake.state.opportunities.push({
      id: "executed-opp",
      projectId: "proj-1",
      siteId: "site-1",
      type: "O1_winnable_rank",
      status: "detected",
      dimension: "seo",
      title: "Executed original title",
      summary: "Existing work in flight.",
      dedupKey: key,
      scoreValue: 22,
      scoreInputs: {},
      recommendationDecision: { change: "Do not overwrite" },
      evidenceClass: "measured",
      detectedBy: "previous-review",
      decidedBy: null,
      decidedAt: null,
      initiativeId: null,
      firstDetectedAt: new Date("2026-12-05T00:00:00Z"),
      updatedAt: new Date("2026-12-05T00:00:00Z"),
      tasks: [],
      executions: [{ id: "execution-1" }],
    });

    const review = makeReview({
      interventions: [
        implementIntervention({ card_ids: ["source-executed"] }),
        ...reviewOnlyInterventions(),
      ],
    });
    const stored = (await saveMonthlyReview({ db: fake.db, ...saveInput(review) } as never)) as unknown as Row;

    expect(stored.interventions).toMatchObject({ created: 0, updated: 0, skipped: 1, parked: 0 });
    const executed = fake.state.opportunities.find((row) => row.id === "executed-opp")!;
    expect(executed).toMatchObject({ title: "Executed original title", scoreValue: 22 });
    expect(executed.recommendationDecision).toEqual({ change: "Do not overwrite" });
    expect(fake.state.opportunities.find((row) => row.id === "source-executed")).toMatchObject({
      status: "detected",
    });
  });

  it("preserves legacy review behavior when interventions are absent", async () => {
    const fake = makeFakeDb();
    seedSourceCard(fake.state);

    const stored = (await saveMonthlyReview({
      db: fake.db,
      ...saveInput(makeReview({ interventions: null })),
    } as never)) as unknown as Row;

    expect(stored.placements).toMatchObject({ attached: 1, closed: 0, kept: 0, skipped: 0, unplaced: 0 });
    expect("interventions" in stored).toBe(false);
    expect(fake.state.opportunities).toHaveLength(1);
    expect(fake.state.opportunities[0]).toMatchObject({ id: "source-1", status: "detected" });
    expect(fake.state.opportunities[0].initiativeId).toBe(fake.state.initiatives[0]!.id);
  });

  it("writes the new review and all its effects atomically when a transaction is available", async () => {
    const fake = makeFakeDb({ transaction: true, failCreate: true });
    seedSourceCard(fake.state);

    await expect(
      saveMonthlyReview({ db: fake.db, ...saveInput(makeReview()) } as never)
    ).rejects.toThrow("injected opportunity write failure");

    // The review, initiative, placement and any intervention card rolled back together.
    expect(fake.state.reviews).toHaveLength(0);
    expect(fake.state.initiatives).toHaveLength(0);
    expect(fake.state.opportunities).toHaveLength(1);
    expect(fake.state.opportunities[0]).toMatchObject({
      id: "source-1",
      status: "detected",
      initiativeId: null,
    });
  });

  it("projects the created card through the real board, work-brief and outcome helpers", async () => {
    const fake = makeFakeDb();
    seedSourceCard(fake.state);
    await saveMonthlyReview({ db: fake.db, ...saveInput(makeReview()) } as never);
    const created = fake.state.opportunities.find((row) => row.detectedBy === "monthly-review")!;

    const board = await readOpportunityBoard(fake.db, "proj-1", {
      siteId: "site-1",
      open: true,
      limit: 10,
    });
    expect(board.opportunities).toHaveLength(1);
    const row = board.opportunities[0]!;
    expect(row).toMatchObject({
      id: created.id,
      type: "O1_winnable_rank",
      status: "detected",
      action: "Rewrite the opening to answer the safety question with a dated source.",
      successMeasure: "Non-brand clicks to /blog/a over 90 days.",
      pageUrl: "https://example.test/blog/a",
      decisionReady: true,
      score: null,
    });

    const brief = await readWorkBrief(fake.db, "proj-1", "site-1", created.id);
    expect(brief).toMatchObject({
      newPage: false,
      doneWhen: "The first screen answers the question and cites a dated source.",
      pageUrl: "https://example.test/blog/a",
      action: "Rewrite the opening to answer the safety question with a dated source.",
      successMeasure: "Non-brand clicks to /blog/a over 90 days.",
      rationale: "The page earned 5 clicks in the current window.",
      targetPages: ["https://example.test/blog/a"],
    });

    // Feed the same stored decision into the real outcome projection: lane
    // comes from the decision, and the baseline subject is the target page.
    const baselineAt = new Date("2026-12-01T00:00:00Z");
    const afterAt = new Date("2027-01-15T00:00:00Z");
    fake.setState({
      outcomeTasks: [
        {
          id: "task-1",
          title: created.title,
          status: "delivered",
          updatedAt: afterAt,
          baselines: [
            {
              metrics: {
                query: null,
                url: "https://example.test/blog/a",
                position: 8,
                impressions: 120,
                clicks: 3,
              },
              observedAt: baselineAt,
            },
          ],
          outcomeObservations: [
            {
              id: "obs-1",
              verdict: "no_effect",
              measuredBy: "judge",
              baselineMetrics: { position: 8, impressions: 120, clicks: 3 },
              afterMetrics: {
                scope: "page",
                verdict: "unchanged",
                judgement: {
                  verdict: "unchanged",
                  confidence: "medium",
                  reasoning: "Position held around the same place.",
                },
              },
              baselineObservedAt: baselineAt,
              afterObservedAt: afterAt,
              createdAt: afterAt,
            },
          ],
          opportunity: {
            id: created.id,
            recommendationDecision: created.recommendationDecision,
          },
        },
      ],
    });
    const outcomes = await readOutcomeRecord(fake.db, "proj-1", {
      siteId: "site-1",
      limit: 10,
    });
    expect(outcomes.outcomes).toHaveLength(1);
    expect(outcomes.outcomes[0]).toMatchObject({
      taskId: "task-1",
      opportunityId: created.id,
      title: "Rewrite the safety guide opening",
      lane: "content_business",
      verdict: "unchanged",
      measuredOn: "page",
      subject: "https://example.test/blog/a",
    });
  });

  it("builds the stored decision from explicit fields only", () => {
    const intervention = implementIntervention({ dimension: "aeo", type: "O4_aeo_citation_gap" });
    const decision = buildMonthlyInterventionDecision({
      intervention,
      targetUrl: "https://example.test/blog/a",
      reviewId: "review-1",
      reviewCutoff: new Date("2026-12-17T23:59:59.999Z"),
      initiativeKey: "recover",
    });
    expect(decision).toMatchObject({
      source: "monthly-review",
      reviewId: "review-1",
      initiativeKey: "recover",
      disposition: "implement",
      lane: "aeo_geo",
      type: "O4_aeo_citation_gap",
      dimension: "aeo",
      supportingCardIds: ["source-1"],
      card_ids: ["source-1"],
      citations: {
        rationale: intervention.rationale,
        baseline: intervention.baseline,
      },
    });
    expect(decisionView(decision)).toMatchObject({
      action: intervention.change,
      successMeasure: intervention.measure,
      pageUrl: "https://example.test/blog/a",
    });
  });
});
