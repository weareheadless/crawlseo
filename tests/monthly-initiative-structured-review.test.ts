import { describe, expect, it, vi } from "vitest";

import {
  acceptMonthlyInitiativeForSite,
  type MonthlyInitiativeAcceptDeps,
} from "@/lib/funnel/monthly-initiative-accept";

const PROJECT = "proj-1";
const SITE = "site-1";
const INITIATIVE = "init-1";

// Stored payloads are read loosely in these fixtures: the shapes are built
// dynamically, and every field the test depends on is asserted by name.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

/** Mirrors the persisted `monthly-intervention/1` decision shape from the store. */
function monthlyDecision(
  page: string,
  change: string,
  overrides: Row = {},
): Row {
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

function card(overrides: Row = {}): Row {
  return {
    id: "card-signal",
    projectId: PROJECT,
    siteId: SITE,
    initiativeId: INITIATIVE,
    title: "Raw detector signal",
    summary: "A detector found something on the page.",
    type: "O1_winnable_rank",
    status: "detected",
    dedupKey: "O1:query:https://example.test/blog/a",
    scoreValue: 10,
    scoreInputs: { worth: { targetPages: ["https://example.test/blog/a"] } },
    recommendationDecision: { action: "Rewrite the page", successMeasure: "Clicks rise" },
    recommendationFingerprint: null,
    detectedBy: "crawler-detector",
    createdAt: new Date("2026-12-01T00:00:00Z"),
    ...overrides,
  };
}

function interventionCard(id: string, page: string, score: number, overrides: Row = {}): Row {
  return card({
    id,
    title: `Intervention for ${page}`,
    summary: "A validated monthly implement intervention.",
    status: "detected",
    dedupKey: `monthly:${PROJECT}:${SITE}:${page}:O1_winnable_rank`,
    scoreValue: score,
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
    detectedBy: "monthly-review",
    ...overrides,
  });
}

function makeDb(options: { cards?: Row[]; review?: unknown; reviewId?: string; decision?: string } = {}) {
  const cards = new Map((options.cards ?? []).map((row) => [row.id, { ...row }]));
  const initiative: Row = {
    id: INITIATIVE,
    key: "recover",
    title: "Fix the buying pages",
    outcome: "Every buyer page answers its own question.",
    pages: ["/blog/a", "/blog/b", "/blog/c"],
    doneWhen: "Clamp each page to the same answer.",
    successMeasure: "Non-brand clicks rise over one month.",
    reviewDate: new Date("2027-01-15T00:00:00Z"),
    size: "medium",
    decision: options.decision ?? "pending",
    reviewId: options.reviewId ?? "review-1",
    review: { id: options.reviewId ?? "review-1", review: options.review },
  };
  const createdTasks: Row[] = [];
  const initiativeUpdates: Row[] = [];
  const opportunityUpdates: Row[] = [];
  const db: Row = {
    agentTask: { findUnique: vi.fn(async () => ({
      status: "READY", actionRevision: 1, action: { revision: 1 },
      site: { id: SITE, projectId: PROJECT, domain: "example.test", connectorBinding: null },
    })) },
    site: {
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => ({ id: SITE, projectId: PROJECT })),
      findFirst: vi.fn(async () => ({ domain: "example.test" })),
    },
    monthlySiteReview: {
      findFirst: vi.fn(async () => ({ id: options.reviewId ?? "review-1" })),
    },
    monthlyInitiative: {
      findFirst: vi.fn(async () => ({ ...initiative })),
      update: vi.fn(async (args: Row) => {
        initiativeUpdates.push(args.data);
        Object.assign(initiative, args.data);
        return initiative;
      }),
    },
    opportunity: {
      findMany: vi.fn(async () => [...cards.values()].map((row) => ({ ...row }))),
      findUnique: vi.fn(async (args: Row) => {
        const row = cards.get(args.where.id);
        return row
          ? { ...row, projectId: PROJECT, recommendationFingerprint: row.recommendationFingerprint ?? null }
          : null;
      }),
      updateMany: vi.fn(async (args: Row) => {
        opportunityUpdates.push(args);
        const where = args.where ?? {};
        const ids: string[] = Array.isArray(where.id?.in) ? where.id.in : where.id ? [where.id] : [];
        let count = 0;
        for (const id of ids) {
          const row = cards.get(id);
          if (!row) continue;
          if (where.status && row.status !== where.status) continue;
          if (typeof where.initiativeId === "string" && row.initiativeId !== where.initiativeId) continue;
          if (
            "recommendationFingerprint" in where &&
            (row.recommendationFingerprint ?? null) !== (where.recommendationFingerprint ?? null)
          ) {
            continue;
          }
          Object.assign(row, args.data);
          count += 1;
        }
        return { count };
      }),
    },
    task: {
      findMany: vi.fn(async () => []),
      create: vi.fn(async (args: Row) => {
        const row = { id: `funnel-task-${createdTasks.length + 1}`, ...args.data };
        createdTasks.push(row);
        return { id: row.id };
      }),
    },
    evidenceRecord: { findMany: vi.fn(async () => []) },
    baseline: { create: vi.fn(async (args: Row) => args.data) },
    businessKnowledgeDocument: { findUnique: vi.fn(async () => null) },
  };
  db.$transaction = async (fn: (tx: Row) => unknown) => fn(db);
  return { db, cards, createdTasks, initiativeUpdates, opportunityUpdates, initiative };
}

function deps(overrides: Partial<MonthlyInitiativeAcceptDeps> = {}): MonthlyInitiativeAcceptDeps {
  return {
    authority: vi.fn(async () => ({ managed: false, executor: "crawlseo-agent" })),
    prepareFromCard: vi.fn(async () => ({
      id: "agent-task-1",
      kind: "wix_page",
      status: "preparing",
      route: "/blog/a",
    })),
    prepareFromInitiative: vi.fn(async () => ({
      id: "agent-task-init",
      kind: "wix_page",
      status: "preparing",
      route: null,
    })),
    ...overrides,
  };
}

describe("accepting a monthly initiative from a structured review", () => {
  const structuredReview = {
    interventions: [
      { initiative_key: "recover", target_page: "/blog/a", type: "O1_winnable_rank", disposition: "implement", card_ids: ["signal-raw"] },
      { initiative_key: "recover", target_page: "/blog/b", type: "O1_winnable_rank", disposition: "investigate", card_ids: ["signal-investigate"] },
      { initiative_key: "recover", target_page: "/blog/c", type: "O1_winnable_rank", disposition: "monitor", card_ids: ["signal-monitor"] },
    ],
  };

  it("accepts only executable monthly intervention cards, leaving raw and investigate/monitor source cards untouched", async () => {
    const { db, cards, createdTasks, initiativeUpdates } = makeDb({
      review: structuredReview,
      cards: [
        card({ id: "signal-raw", scoreValue: 99, status: "detected" }),
        card({ id: "signal-investigate", scoreValue: 98, status: "detected" }),
        card({ id: "signal-monitor", scoreValue: 97, status: "detected" }),
        interventionCard("card-impl", "/blog/a", 10),
        // A card carrying the monthly marker but rewritten to monitor is not executable.
        interventionCard("card-monthly-monitor", "/blog/b", 96, {
          recommendationDecision: monthlyDecision("/blog/b", "Watch the page.", {
            disposition: "monitor",
            readiness: "actionable",
          }),
        }),
      ],
    });
    const injected = deps();

    const result = await acceptMonthlyInitiativeForSite(
      db as never,
      { siteId: SITE, initiativeId: INITIATIVE, decidedBy: "dana" },
      injected,
    );

    expect(result).toMatchObject({
      initiativeId: INITIATIVE,
      decision: "accepted",
      agentTaskId: "agent-task-1",
      leadOpportunityId: "card-impl",
      cardsAccepted: 1,
      cardsAlreadyAccepted: 0,
      cardsLeftParked: 0,
    });
    expect(cards.get("card-impl")).toMatchObject({ status: "accepted", decidedBy: "dana" });
    for (const id of ["signal-raw", "signal-investigate", "signal-monitor", "card-monthly-monitor"]) {
      expect(cards.get(id)).toMatchObject({ status: "detected" });
      expect(cards.get(id)?.decidedBy).toBeUndefined();
    }
    expect(createdTasks).toHaveLength(1);
    expect(createdTasks[0]).toMatchObject({ opportunityId: "card-impl", assignedTo: "dana" });
    expect(injected.prepareFromCard).toHaveBeenCalledTimes(1);
    expect((injected.prepareFromCard as ReturnType<typeof vi.fn>).mock.calls[0][0]).toMatchObject({
      opportunityId: "card-impl",
    });
    expect(injected.prepareFromInitiative).not.toHaveBeenCalled();
    expect(initiativeUpdates[0]).toMatchObject({ decision: "accepted", agentTaskId: null });
    expect(initiativeUpdates.at(-1)).toEqual({ agentTaskId: "agent-task-1" });
  });

  it("refuses a structured review with no executable implement intervention card and touches nothing", async () => {
    const { db, cards, createdTasks, initiativeUpdates, opportunityUpdates } = makeDb({
      review: {
        interventions: [
          { initiative_key: "recover", target_page: "/blog/a", disposition: "investigate", card_ids: ["signal-investigate"] },
          { initiative_key: "recover", target_page: "/blog/b", disposition: "monitor", card_ids: ["signal-monitor"] },
        ],
      },
      cards: [
        card({ id: "signal-investigate", scoreValue: 99, status: "detected" }),
        card({ id: "signal-monitor", scoreValue: 98, status: "detected" }),
      ],
    });
    const injected = deps();

    await expect(
      acceptMonthlyInitiativeForSite(
        db as never,
        { siteId: SITE, initiativeId: INITIATIVE, decidedBy: "dana" },
        injected,
      ),
    ).rejects.toThrow(/no executable monthly intervention/);

    expect(cards.get("signal-investigate")).toMatchObject({ status: "detected" });
    expect(cards.get("signal-monitor")).toMatchObject({ status: "detected" });
    expect(opportunityUpdates).toHaveLength(0);
    expect(createdTasks).toHaveLength(0);
    expect(initiativeUpdates).toHaveLength(0);
    expect(injected.prepareFromCard).not.toHaveBeenCalled();
    expect(injected.prepareFromInitiative).not.toHaveBeenCalled();
  });

  it("refuses an empty structured group instead of dispatching the initiative itself", async () => {
    const { db, createdTasks, initiativeUpdates } = makeDb({
      review: {
        interventions: [
          { initiative_key: "recover", target_page: "/blog/a", type: "O1_winnable_rank", disposition: "implement", card_ids: [] },
        ],
      },
      cards: [],
    });
    const injected = deps();

    await expect(
      acceptMonthlyInitiativeForSite(
        db as never,
        { siteId: SITE, initiativeId: INITIATIVE, decidedBy: "dana" },
        injected,
      ),
    ).rejects.toThrow(/no executable monthly intervention/);

    expect(createdTasks).toHaveLength(0);
    expect(initiativeUpdates).toHaveLength(0);
    expect(injected.prepareFromCard).not.toHaveBeenCalled();
    expect(injected.prepareFromInitiative).not.toHaveBeenCalled();
  });

  it("excludes a previous review's intervention card reattached as a review-only source in a later review", async () => {
    const { db, cards, createdTasks, initiativeUpdates } = makeDb({
      reviewId: "review-2",
      review: {
        interventions: [
          { initiative_key: "recover", target_page: "/blog/a", type: "O1_winnable_rank", disposition: "implement", card_ids: [] },
          { initiative_key: "recover", target_page: "/blog/b", type: "O1_winnable_rank", disposition: "monitor", card_ids: ["old-monthly-card"] },
          { initiative_key: "recover", target_page: "/blog/c", type: "O1_winnable_rank", disposition: "investigate", card_ids: ["old-monthly-investigate"] },
        ],
      },
      cards: [
        // Created by an earlier review, still carrying monthly markers, but now
        // reattached only as a source signal for review-2's monitor/investigate.
        interventionCard("old-monthly-card", "/blog/b", 99, {
          recommendationDecision: monthlyDecision("/blog/b", "Old change from review 1.", { reviewId: "review-1" }),
        }),
        interventionCard("old-monthly-investigate", "/blog/c", 98, {
          recommendationDecision: monthlyDecision("/blog/c", "Old change from review 1.", { reviewId: "review-1" }),
        }),
        interventionCard("current-impl", "/blog/a", 10, {
          recommendationDecision: monthlyDecision("/blog/a", "Current review change.", { reviewId: "review-2" }),
        }),
      ],
    });

    const result = await acceptMonthlyInitiativeForSite(
      db as never,
      { siteId: SITE, initiativeId: INITIATIVE, decidedBy: "dana" },
      deps(),
    );

    expect(result).toMatchObject({
      leadOpportunityId: "current-impl",
      cardsAccepted: 1,
      decision: "accepted",
    });
    expect(cards.get("current-impl")).toMatchObject({ status: "accepted", decidedBy: "dana" });
    for (const id of ["old-monthly-card", "old-monthly-investigate"]) {
      expect(cards.get(id)).toMatchObject({ status: "detected" });
      expect(cards.get(id)?.decidedBy).toBeUndefined();
    }
    expect(createdTasks).toHaveLength(1);
    expect(createdTasks[0]).toMatchObject({ opportunityId: "current-impl" });
    expect(initiativeUpdates[0]).toMatchObject({ decision: "accepted" });
  });

  it("excludes a card whose stored provenance or explicit target/type does not match the current implement intervention", async () => {
    const { db, cards } = makeDb({
      reviewId: "review-2",
      review: {
        interventions: [
          { initiative_key: "recover", target_page: "/blog/a", type: "O1_winnable_rank", disposition: "implement", card_ids: [] },
        ],
      },
      cards: [
        interventionCard("wrong-review", "/blog/a", 99, {
          recommendationDecision: monthlyDecision("/blog/a", "From another review.", { reviewId: "review-1" }),
        }),
        interventionCard("wrong-initiative", "/blog/a", 98, {
          recommendationDecision: monthlyDecision("/blog/a", "From another initiative.", {
            reviewId: "review-2",
            initiativeKey: "other",
          }),
        }),
        interventionCard("wrong-type", "/blog/a", 97, {
          type: "O3_content_gap",
          recommendationDecision: monthlyDecision("/blog/a", "Wrong type.", {
            reviewId: "review-2",
            type: "O3_content_gap",
          }),
        }),
        interventionCard("wrong-target", "/blog/b", 96, {
          recommendationDecision: monthlyDecision("/blog/b", "Wrong target.", { reviewId: "review-2" }),
        }),
      ],
    });

    await expect(
      acceptMonthlyInitiativeForSite(
        db as never,
        { siteId: SITE, initiativeId: INITIATIVE, decidedBy: "dana" },
        deps(),
      ),
    ).rejects.toThrow(/no executable monthly intervention/);
    for (const id of ["wrong-review", "wrong-initiative", "wrong-type", "wrong-target"]) {
      expect(cards.get(id)).toMatchObject({ status: "detected" });
    }
  });

  it("keeps historical bulk acceptance for a legacy stored review without interventions", async () => {
    const { db, cards, createdTasks, initiativeUpdates } = makeDb({
      review: { card_placements: [] },
      cards: [
        card({
          id: "legacy-signal",
          scoreValue: 30,
          status: "detected",
          recommendationDecision: null,
        }),
        card({
          id: "legacy-parked",
          scoreValue: 99,
          status: "parked",
          recommendationDecision: null,
        }),
      ],
    });

    const result = await acceptMonthlyInitiativeForSite(
      db as never,
      { siteId: SITE, initiativeId: INITIATIVE, decidedBy: "dana" },
      deps(),
    );

    expect(result).toMatchObject({
      decision: "accepted",
      leadOpportunityId: "legacy-signal",
      cardsAccepted: 1,
      cardsLeftParked: 1,
    });
    expect(cards.get("legacy-signal")).toMatchObject({ status: "accepted", decidedBy: "dana" });
    expect(cards.get("legacy-parked")).toMatchObject({ status: "parked" });
    expect(createdTasks).toHaveLength(1);
    expect(initiativeUpdates[0]).toMatchObject({ decision: "accepted" });
  });
});
