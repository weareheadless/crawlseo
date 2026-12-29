import { describe, expect, it, vi } from "vitest";

import {
  acceptMonthlyInitiativeForSite,
  decideMonthlyInitiativeForSite,
  type MonthlyInitiativeAcceptDeps,
} from "@/lib/funnel/monthly-initiative-accept";
import { EXTERNAL_EXECUTION_MESSAGE } from "@/lib/research/execution-authority";

const PROJECT = "proj-1";
const SITE = "site-1";
const INITIATIVE = "init-1";

// Stored payloads are read loosely in these fixtures: the shapes are built
// dynamically, and every field the test depends on is asserted by name.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

function card(overrides: Row = {}): Row {
  return {
    id: "card-1",
    projectId: PROJECT,
    siteId: SITE,
    initiativeId: INITIATIVE,
    title: "Rewrite the Puerto Aventuras guide",
    summary: "The page answers a different question than the one it ranks for.",
    type: "O7_technical_defect",
    status: "detected",
    dedupKey: "O7:https://example.com/guides/puerto-aventuras:DUPLICATE_TITLE",
    scoreValue: 10,
    scoreInputs: { worth: { targetPages: ["https://example.com/guides/puerto-aventuras"] } },
    recommendationDecision: null,
    recommendationFingerprint: null,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    ...overrides,
  };
}

/**
 * The acceptance transaction includes the lead task and its baseline. The fake is
 * the smallest store those paths actually touch: no query is answered by a
 * pattern, and every write is visible to the assertions.
 */
function makeDb(options: {
  cards?: Row[];
  tasks?: Row[];
  knowledge?: Record<string, unknown> | null;
  initiative?: Row | null;
  decision?: string;
  latestReviewId?: string;
} = {}) {
  const cards = new Map((options.cards ?? []).map((row) => [row.id, { ...row }]));
  const initiative: Row = {
    id: INITIATIVE,
    title: "Fix the buying pages",
    outcome: "Every buyer page says where the property is, what it costs and who it suits.",
    pages: ["/guides/puerto-aventuras", "/buy/"],
    doneWhen: "Each page answers its own query in the first two paragraphs.",
    successMeasure: "Clicks to the guide from non-brand queries rise over one month.",
    reviewDate: new Date("2027-01-15T00:00:00Z"),
    size: "medium",
    decision: options.decision ?? "pending",
    reviewId: "review-current",
    ...options.initiative,
  };
  const created: Row[] = [];
  const initiativeUpdates: Row[] = [];
  const opportunityUpdates: Row[] = [];
  const db: Row = {
    agentTask: { findUnique: vi.fn(async () => ({
      status: "READY", actionRevision: 2, action: { revision: 2 },
      site: { id: SITE, projectId: PROJECT, domain: "example.com", connectorBinding: null },
    })) },
    site: {
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => ({ id: SITE, projectId: PROJECT })),
      findFirst: vi.fn(async () => ({ domain: "example.com" })),
    },
    monthlySiteReview: {
      findFirst: vi.fn(async () => ({ id: options.latestReviewId ?? "review-current" })),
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
          ? { ...row, projectId: PROJECT, siteId: SITE, recommendationFingerprint: row.recommendationFingerprint ?? null }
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
      findMany: vi.fn(async () => options.tasks ?? []),
      create: vi.fn(async (args: Row) => {
        const row = { id: `funnel-task-${created.length + 1}`, ...args.data };
        created.push(row);
        return { id: row.id };
      }),
    },
    evidenceRecord: { findMany: vi.fn(async () => []) },
    baseline: { create: vi.fn(async (args: Row) => args.data) },
    businessKnowledgeDocument: {
      findUnique: vi.fn(async () =>
        options.knowledge === null
          ? null
          : {
              revision: 1,
              acceptedRevision: 1,
              revisions: [{ revision: 1, fields: options.knowledge ?? {} }],
            }
      ),
    },
  };
  db.$transaction = async (fn: (tx: Row) => unknown) => fn(db);
  return { db, cards, created, initiativeUpdates, opportunityUpdates, initiative };
}

function deps(overrides: Partial<MonthlyInitiativeAcceptDeps> = {}): MonthlyInitiativeAcceptDeps {
  return {
    authority: vi.fn(async () => ({ managed: false, executor: "crawlseo-agent" })),
    prepareFromCard: vi.fn(async () => ({
      id: "agent-task-1",
      kind: "wix_page",
      status: "preparing",
      route: "/guides/puerto-aventuras",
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

describe("accepting a monthly initiative", () => {
  it.each(["FAILED", "CANCELLED"])("does not recover a %s agent task as ongoing work", async (status) => {
    const { db, initiativeUpdates, opportunityUpdates } = makeDb({
      cards: [card({ status: "accepted" }), card({ id: "other" })],
      tasks: [{ opportunityId: "card-1", plan: { agentTaskId: "failed" } }],
    });
    db.agentTask.findUnique.mockResolvedValue({ status, actionRevision: 2, action: { revision: 2 } });
    await expect(acceptMonthlyInitiativeForSite(db as never,
      { siteId: SITE, initiativeId: INITIATIVE, decidedBy: "owner" }, deps())).rejects.toThrow(/cannot be reused/);
    expect(initiativeUpdates).toHaveLength(0);
    expect(opportunityUpdates).toHaveLength(0);
  });

  it("keeps the acceptance but refuses the link after the executor changes", async () => {
    const { db, initiative } = makeDb();
    db.agentTask.findUnique.mockResolvedValue({
      status: "READY", actionRevision: 1, action: { revision: 1 },
      site: { id: SITE, projectId: PROJECT, domain: "example.com", connectorBinding: { status: "ACTIVE", executor: "other" } },
    });
    const result = await acceptMonthlyInitiativeForSite(db as never,
      { siteId: SITE, initiativeId: INITIATIVE, decidedBy: "owner" }, deps());
    expect(result.message).toBe(EXTERNAL_EXECUTION_MESSAGE);
    expect(initiative).toMatchObject({ decision: "accepted", agentTaskId: null });
  });

  it("preserves acceptance without linking a stale task returned by dispatch", async () => {
    const { db, initiative } = makeDb({ cards: [] });
    db.agentTask.findUnique.mockResolvedValue({ actionRevision: 2, action: { revision: 3 } });
    const result = await acceptMonthlyInitiativeForSite(db as never, {
      siteId: SITE, initiativeId: INITIATIVE, decidedBy: "owner",
    }, deps());
    expect(result.message).toMatch(/current action revision/);
    expect(initiative).toMatchObject({ decision: "accepted", agentTaskId: null, decidedBy: "owner" });
    expect(db.agentTask.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        siteId: SITE, id: "agent-task-init",
        action: { projectId: PROJECT, siteId: SITE, source: "monthly_review", dedupeKey: `monthly-initiative:${INITIATIVE}` },
      }),
    }));
  });

  it("accepts every detected card and creates one agent task for the whole initiative", async () => {
    // The stored shape: a text fact for `voice`, a list fact for the two lists,
    // each with its own `publicationUse`. The instructions forward all three.
    const provenance = { kind: "owner_input", status: "owner_confirmed" };
    const knowledge = {
      voice: { value: "Warm, direct, first person. No estate-agent vocabulary.", provenance, publicationUse: "approved" },
      prohibitedClaims: {
        value: ["Never claim a guaranteed return on a rental property"],
        provenance,
        publicationUse: "prohibited",
      },
      concerns: {
        value: ["Is Puerto Aventuras safe for families?"],
        provenance,
        publicationUse: "internal_only",
      },
    };
    const { db, cards, created, initiativeUpdates } = makeDb({
      knowledge,
      cards: [
        card({ id: "card-lead", scoreValue: 30 }),
        card({ id: "card-two", scoreValue: 12 }),
        card({ id: "card-three", scoreValue: 4 }),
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
      leadTaskId: "funnel-task-1",
      leadOpportunityId: "card-lead",
      cardsAccepted: 3,
      cardsAlreadyAccepted: 0,
      cardsLeftParked: 0,
      externallyManaged: false,
      message: null,
    });
    // One task, not one per card: the initiative is the unit of work.
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ opportunityId: "card-lead", assignedTo: "dana", status: "todo" });
    for (const id of ["card-lead", "card-two", "card-three"]) {
      expect(cards.get(id)).toMatchObject({ status: "accepted", decidedBy: "dana" });
    }

    expect(injected.prepareFromCard).toHaveBeenCalledTimes(1);
    const prepared = (injected.prepareFromCard as ReturnType<typeof vi.fn>).mock.calls[0][0] as {
      siteId: string;
      opportunityId: string;
      operatorInstructions: string;
    };
    expect(prepared).toMatchObject({ siteId: SITE, opportunityId: "card-lead" });
    // The brief carries the outcome, the pages and the business's own rules, so
    // the writing agent is not asked to rediscover them.
    expect(prepared.operatorInstructions).toContain("This task delivers one accepted monthly initiative.");
    expect(prepared.operatorInstructions).toContain(
      "Every buyer page says where the property is, what it costs and who it suits."
    );
    expect(prepared.operatorInstructions).toContain("- /guides/puerto-aventuras");
    expect(prepared.operatorInstructions).toContain("DONE WHEN");
    expect(prepared.operatorInstructions).toContain("SUCCESS MEASURE");
    expect(prepared.operatorInstructions).toContain("Write in the owner's voice: Warm, direct, first person.");
    // An instruction is not a published claim, so `publicationUse` does not gate it.
    expect(prepared.operatorInstructions).toContain("Do not make these claims: Never claim a guaranteed return");
    expect(prepared.operatorInstructions).toContain("Is Puerto Aventuras safe for families?");
    expect(prepared.operatorInstructions).toContain(
      "Never publish figures taken from unreleased catalogue or inventory data."
    );
    expect(injected.prepareFromInitiative).not.toHaveBeenCalled();

    expect(initiativeUpdates[0]).toMatchObject({
      decision: "accepted",
      decidedBy: "dana",
      agentTaskId: null,
    });
    expect(initiativeUpdates.at(-1)).toEqual({ agentTaskId: "agent-task-1" });
  });

  it("leaves a parked card parked and counts the cards already in flight", async () => {
    const { db, cards, created } = makeDb({
      cards: [
        card({ id: "card-detected", scoreValue: 10 }),
        card({ id: "card-parked", scoreValue: 50, status: "parked" }),
        card({ id: "card-flight", scoreValue: 40, status: "in_progress" }),
      ],
    });

    const result = await acceptMonthlyInitiativeForSite(
      db as never,
      { siteId: SITE, initiativeId: INITIATIVE, decidedBy: "dana" },
      deps(),
    );

    expect(result.cardsAccepted).toBe(1);
    expect(result.cardsLeftParked).toBe(1);
    expect(result.cardsAlreadyAccepted).toBe(1);
    // Acceptance is not a re-open: the highest-scoring card is parked, and the
    // work still leads with what can actually be accepted.
    expect(result.leadOpportunityId).toBe("card-detected");
    expect(cards.get("card-parked")).toMatchObject({ status: "parked" });
    expect(cards.get("card-flight")).toMatchObject({ status: "in_progress" });
    expect(created).toHaveLength(1);
  });

  it("dispatches the initiative itself when the review attached no card", async () => {
    const { db, created } = makeDb({ cards: [] });
    const injected = deps();

    const result = await acceptMonthlyInitiativeForSite(
      db as never,
      { siteId: SITE, initiativeId: INITIATIVE, decidedBy: "dana" },
      injected,
    );

    expect(result).toMatchObject({
      agentTaskId: "agent-task-init",
      leadTaskId: null,
      leadOpportunityId: null,
      cardsAccepted: 0,
    });
    expect(created).toHaveLength(0);
    expect(injected.prepareFromCard).not.toHaveBeenCalled();
    const prepared = (injected.prepareFromInitiative as ReturnType<typeof vi.fn>).mock.calls[0][0] as {
      siteId: string;
      projectId: string;
      initiative: Row;
      operatorInstructions: string;
    };
    expect(prepared).toMatchObject({ siteId: SITE, projectId: PROJECT });
    expect(prepared.initiative).toMatchObject({ id: INITIATIVE, size: "medium" });
    expect(prepared.operatorInstructions).toContain("Fix the buying pages");
  });

  it("records the decision without a task on a site another product executes", async () => {
    const { db, initiativeUpdates, opportunityUpdates } = makeDb({
      cards: [card({ id: "card-lead" })],
    });
    const injected = deps({ authority: vi.fn(async () => ({ managed: true, executor: "weareheadless" })) });

    const result = await acceptMonthlyInitiativeForSite(
      db as never,
      { siteId: SITE, initiativeId: INITIATIVE, decidedBy: "dana" },
      injected,
    );

    expect(result).toMatchObject({
      decision: "accepted",
      agentTaskId: null,
      externallyManaged: true,
      message: EXTERNAL_EXECUTION_MESSAGE,
    });
    // The cards still move and the decision stands; only the dispatch is skipped.
    expect(opportunityUpdates.length).toBeGreaterThan(0);
    expect(injected.prepareFromCard).not.toHaveBeenCalled();
    expect(injected.prepareFromInitiative).not.toHaveBeenCalled();
    expect(initiativeUpdates.at(-1)).toMatchObject({ decision: "accepted", agentTaskId: null });
  });

  it("links the task an earlier acceptance already dispatched instead of creating a second", async () => {
    const { db, cards, created, initiativeUpdates } = makeDb({
      cards: [card({ id: "card-lead", status: "accepted" }), card({ id: "card-other", scoreValue: 5 })],
      tasks: [
        {
          id: "funnel-task-old",
          opportunityId: "card-lead",
          plan: { title: "Rewrite the guide", agentTaskId: "agent-task-old" },
          status: "todo",
          createdAt: new Date("2026-12-02T00:00:00Z"),
        },
      ],
    });
    const injected = deps();

    const result = await acceptMonthlyInitiativeForSite(
      db as never,
      { siteId: SITE, initiativeId: INITIATIVE, decidedBy: "dana" },
      injected,
    );

    expect(result).toMatchObject({ agentTaskId: "agent-task-old", leadOpportunityId: "card-lead" });
    expect(injected.prepareFromCard).not.toHaveBeenCalled();
    expect(injected.prepareFromInitiative).not.toHaveBeenCalled();
    expect(created).toHaveLength(0);
    expect(cards.get("card-other")).toMatchObject({ status: "accepted" });
    expect(initiativeUpdates.at(-1)).toMatchObject({ agentTaskId: "agent-task-old" });
  });

  it("reports a failed dispatch without rolling the decision back", async () => {
    const { db, initiativeUpdates } = makeDb({ cards: [card({ id: "card-lead" })] });
    const injected = deps({
      prepareFromCard: vi.fn(async () => {
        throw new Error("the connector refused the page");
      }),
    });

    const result = await acceptMonthlyInitiativeForSite(
      db as never,
      { siteId: SITE, initiativeId: INITIATIVE, decidedBy: "dana" },
      injected,
    );

    expect(result).toMatchObject({
      decision: "accepted",
      agentTaskId: null,
      message: "the connector refused the page",
    });
    expect(initiativeUpdates.at(-1)).toMatchObject({ decision: "accepted" });
  });

  it("refuses to recover an unrelated task id from a plan before accepting any work", async () => {
    const { db, initiativeUpdates, opportunityUpdates } = makeDb({
      cards: [card({ status: "accepted" }), card({ id: "other" })],
      tasks: [{ opportunityId: "card-1", plan: { agentTaskId: "unrelated" } }],
    });
    db.agentTask.findUnique.mockResolvedValue(null);
    const injected = deps();
    await expect(acceptMonthlyInitiativeForSite(db as never,
      { siteId: SITE, initiativeId: INITIATIVE, decidedBy: "dana" }, injected)).rejects.toThrow(/does not belong/);
    expect(db.agentTask.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        id: "unrelated", siteId: SITE, site: { projectId: PROJECT, retiredAt: null },
        action: { siteId: SITE, projectId: PROJECT, source: "opportunity", dedupeKey: "opportunity:card-1" },
      },
    }));
    expect(initiativeUpdates).toHaveLength(0);
    expect(opportunityUpdates).toHaveLength(0);
    expect(injected.prepareFromCard).not.toHaveBeenCalled();
  });

  it.each([
    ["implementation", /current action revision/],
    ["investigation", /investigation/],
  ] as const)("rejects an invalid recovered %s task before changing any cards", async (kind, error) => {
    const { db, initiativeUpdates, opportunityUpdates } = makeDb({
      cards: [card({ status: "accepted" }), card({ id: "other" })],
      tasks: [{ opportunityId: "card-1", plan: { kind, agentTaskId: "old" } }],
    });
    db.agentTask.findUnique.mockResolvedValue({ actionRevision: 1, action: { revision: 2 } });
    const injected = deps();
    await expect(acceptMonthlyInitiativeForSite(db as never,
      { siteId: SITE, initiativeId: INITIATIVE, decidedBy: "dana" }, injected)).rejects.toThrow(error);
    expect(initiativeUpdates).toHaveLength(0);
    expect(opportunityUpdates).toHaveLength(0);
    expect(injected.prepareFromCard).not.toHaveBeenCalled();
    expect(injected.prepareFromInitiative).not.toHaveBeenCalled();
  });

  it("refuses to accept an initiative that is no longer pending", async () => {
    const { db, opportunityUpdates } = makeDb({
      decision: "accepted",
      cards: [card({ id: "card-lead" })],
    });
    await expect(
      acceptMonthlyInitiativeForSite(
        db as never,
        { siteId: SITE, initiativeId: INITIATIVE, decidedBy: "dana" },
        deps(),
      )
    ).rejects.toThrow(/already accepted/);
    expect(opportunityUpdates).toHaveLength(0);
  });

  it("refuses a withdrawn initiative and a pending one from an earlier review", async () => {
    const withdrawn = makeDb({ decision: "withdrawn", cards: [card({ id: "card-lead" })] });
    await expect(
      acceptMonthlyInitiativeForSite(withdrawn.db as never, { siteId: SITE, initiativeId: INITIATIVE, decidedBy: "dana" }, deps())
    ).rejects.toThrow(/already withdrawn/);
    const stale = makeDb({ latestReviewId: "review-newer", cards: [card({ id: "card-lead" })] });
    await expect(
      acceptMonthlyInitiativeForSite(stale.db as never, { siteId: SITE, initiativeId: INITIATIVE, decidedBy: "dana" }, deps())
    ).rejects.toThrow(/earlier monthly review/);
    expect(stale.opportunityUpdates).toHaveLength(0);
    expect(stale.initiativeUpdates).toHaveLength(0);
    await expect(
      decideMonthlyInitiativeForSite(stale.db as never, { siteId: SITE, initiativeId: INITIATIVE, decision: "parked", decidedBy: "dana" })
    ).rejects.toThrow(/earlier monthly review/);
  });

  it("requires a person, as every task in the gate does", async () => {
    const { db } = makeDb({ cards: [card({ id: "card-lead" })] });
    await expect(
      acceptMonthlyInitiativeForSite(db as never, { siteId: SITE, initiativeId: INITIATIVE, decidedBy: "  " }, deps())
    ).rejects.toThrow(/human executor/);
  });
});

describe("parking or rejecting an initiative", () => {
  it("decides the proposal and leaves its cards alone", async () => {
    const { db, opportunityUpdates, initiativeUpdates } = makeDb();

    await decideMonthlyInitiativeForSite(db as never, {
      siteId: SITE,
      initiativeId: INITIATIVE,
      decision: "parked",
      decidedBy: "dana",
      reason: "We are moving the site this quarter.",
    });

    expect(initiativeUpdates.at(-1)).toMatchObject({
      decision: "parked",
      decidedBy: "dana",
      decisionReason: "We are moving the site this quarter.",
    });
    expect(opportunityUpdates).toHaveLength(0);
  });

  it("will not record a decision on something already decided", async () => {
    const { db } = makeDb({ decision: "rejected" });
    await expect(
      decideMonthlyInitiativeForSite(db as never, {
        siteId: SITE,
        initiativeId: INITIATIVE,
        decision: "parked",
        decidedBy: "dana",
      })
    ).rejects.toThrow(/already rejected/);
  });
});
