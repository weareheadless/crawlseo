import { describe, expect, it, vi } from "vitest";

import { decidePlanItem, type DecidePlanItemRecord, type PlanDecisionDeps, type PlanWorkInput } from "@/lib/plan/decide";

function fakeItem(overrides: Partial<DecidePlanItemRecord> = {}): DecidePlanItemRecord {
  return {
    id: "item-1",
    siteId: "site-1",
    projectId: "proj-1",
    key: "not_ranking:job:buy-alpha",
    hole: "not_ranking",
    segment: "alpha",
    role: "offer",
    targetUrl: null,
    newPage: false,
    jobSlug: "buy-alpha",
    pages: [],
    source: "hole",
    measure: "not_ranking_pages",
    doneWhen: "0 not-ranking pages",
    status: "proposed",
    decidedBy: null,
    decidedAt: null,
    ...overrides,
  };
}

function fakeDb(item: DecidePlanItemRecord = fakeItem()) {
  const update = vi.fn(async ({ data }: { where: { id: string }; data: Record<string, unknown> }) => ({
    id: item.id,
    key: item.key,
    status: String(data.status),
    decidedBy: (data.decidedBy as string | null) ?? null,
    decidedAt: (data.decidedAt as Date | null) ?? null,
  }));
  const create = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
    id: "created-1",
    key: String(data.key),
    status: String(data.status),
    decidedBy: (data.decidedBy as string | null) ?? null,
    decidedAt: (data.decidedAt as Date | null) ?? null,
  }));
  return {
    db: {
      planItem: {
        findFirst: vi.fn(async () => ({ ...item })),
        update,
        create,
      },
      site: {
        findUnique: vi.fn(async () => ({ projectId: "proj-1", domain: "example.test" })),
      },
    } as never,
    update,
    create,
  };
}

function deps(context: { cards?: Array<Record<string, unknown>>; task?: Record<string, unknown> } = {}) {
  const calls: Record<string, PlanWorkInput[]> = { site: [], editorial: [], question: [], accept: [] };
  const value: PlanDecisionDeps = {
    contextForItem: vi.fn(async () => ({
      cards: (context.cards ?? []).map((card) => ({
        id: String(card.id),
        title: "Card",
        summary: null,
        type: "O3_content_gap",
        status: "detected",
        actionKind: "update",
        question: null,
        ...card,
      })) as never,
      task: (context.task as never) ?? null,
    })),
    contextForOpportunityTask: vi.fn(async () => null),
    acceptCards: vi.fn(async (input) => {
      calls.accept!.push(input as unknown as PlanWorkInput);
      return { accepted: 2 };
    }),
    prepareSiteAgent: vi.fn(async (input) => {
      calls.site!.push(input);
      return { workId: "agent-task-1", kind: "wix_page", status: "READY", message: null };
    }),
    prepareEditorial: vi.fn(async (input) => {
      calls.editorial!.push(input);
      return { workId: "brief-1", kind: "editorial_brief", status: "RUNNING", message: null };
    }),
    createQuestion: vi.fn(async (input) => {
      calls.question!.push(input);
      return { workId: "question-1", kind: "owner_question", status: "waiting_for_owner", message: null };
    }),
  };
  return { value, calls };
}

describe("plan item approval creates the work by step type", () => {
  const cases: Array<{ name: string; overrides: Partial<DecidePlanItemRecord>; expectLane: string }> = [
    { name: "findable (links/indexing) -> site agent", overrides: { key: "unlinked_product:job:buy-alpha", hole: "unlinked_product", measure: "unlinked_product_pages" }, expectLane: "site_agent" },
    { name: "leads to contact (next step) -> site agent", overrides: { key: "no_next_step:job:buy-alpha", hole: "no_next_step", measure: "no_next_step_pages" }, expectLane: "site_agent" },
    { name: "has a page (new page) -> editorial brief", overrides: { key: "missing_page:job:buy-alpha", hole: "missing_page", measure: "demand_query_impressions_28d", newPage: true }, expectLane: "editorial" },
    { name: "right audience (rewrite) -> editorial brief", overrides: { key: "wrong_audience:https://example.test/a", hole: "wrong_audience", targetUrl: "https://example.test/a", measure: "wrong_audience_share", pages: ["https://example.test/a"] }, expectLane: "editorial" },
    { name: "ranks (ranking update) -> editorial brief", overrides: {}, expectLane: "editorial" },
  ];

  for (const testCase of cases) {
    it(testCase.name, async () => {
      const item = fakeItem(testCase.overrides);
      const fake = fakeDb(item);
      const injected = deps();
      const now = new Date("2026-12-24T10:00:00Z");
      const result = await decidePlanItem(
        fake.db,
        {
          siteId: "site-1",
          itemId: item.id,
          decision: "accepted",
          decidedBy: "Alice",
          now,
        },
        injected.value
      );
      expect(result.status).toBe("accepted");
      expect(result.decidedBy).toBe("Alice");
      expect(result.work?.lane).toBe(testCase.expectLane);
      if (testCase.expectLane === "site_agent") {
        expect(injected.calls.site).toHaveLength(1);
        expect(injected.calls.editorial).toHaveLength(0);
        expect(injected.calls.question).toHaveLength(0);
        expect(result.work?.workId).toBe("agent-task-1");
      } else {
        expect(injected.calls.editorial).toHaveLength(1);
        expect(injected.calls.site).toHaveLength(0);
        expect(injected.calls.question).toHaveLength(0);
        expect(result.work?.workId).toBe("brief-1");
      }
      // Approval records the decision and creates prepared work; no publish step exists here.
      expect(fake.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { status: "accepted", decidedBy: "Alice", decidedAt: now } })
      );
      expect(result.work?.status).not.toBe("published");
    });
  }

  it("routes a task that needs a fact only the owner has to an owner question", async () => {
    const item = fakeItem({
      key: "wrong_audience:https://example.test/hub",
      hole: "wrong_audience",
      targetUrl: "https://example.test/hub",
      measure: "wrong_audience_share",
      pages: ["https://example.test/hub"],
    });
    const fake = fakeDb(item);
    const injected = deps({
      cards: [{ id: "fact-card", type: "O6_business_fact_mismatch", actionKind: "investigate", question: "What is the monthly rent?" }],
    });
    const result = await decidePlanItem(
      fake.db,
      { siteId: "site-1", itemId: item.id, decision: "accepted", decidedBy: "Alice" },
      injected.value
    );
    expect(result.work?.lane).toBe("owner_question");
    expect(injected.calls.question).toHaveLength(1);
    expect(injected.calls.question![0]!.question).toBe("What is the monthly rent?");
    expect(injected.calls.site).toHaveLength(0);
    expect(injected.calls.editorial).toHaveLength(0);
    expect(result.work?.workId).toBe("question-1");
  });

  it("accepts the opportunities folded onto the task in the same approval", async () => {
    const fake = fakeDb();
    const injected = deps({
      cards: [
        { id: "card-1" },
        { id: "card-2" },
      ],
      task: { title: "Improve the page", action: "Make it rank", doneWhen: "It ranks", lane: "editorial", question: null, pages: ["/a"] },
    });
    const result = await decidePlanItem(
      fake.db,
      { siteId: "site-1", itemId: "item-1", decision: "accepted", decidedBy: "Alice" },
      injected.value
    );
    expect(injected.calls.accept).toHaveLength(1);
    expect(injected.calls.accept![0]).toMatchObject({
      siteId: "site-1",
      projectId: "proj-1",
      opportunityIds: ["card-1", "card-2"],
      assignedTo: "Alice",
    });
    expect(result.work?.cardsAccepted).toBe(2);
  });

  it("dismisses proposed and accepted items, but never re-accepts an accepted one or changes a done one", async () => {
    for (const status of ["proposed", "accepted"]) {
      const fake = fakeDb(fakeItem({ status }));
      const result = await decidePlanItem(fake.db, {
        siteId: "site-1",
        itemId: "item-1",
        decision: "dismissed",
        decidedBy: "Bob",
      });
      expect(result.status).toBe("dismissed");
      expect(result.decidedBy).toBe("Bob");
    }
    for (const status of ["done", "dismissed"]) {
      const fake = fakeDb(fakeItem({ status }));
      await expect(
        decidePlanItem(fake.db, {
          siteId: "site-1",
          itemId: "item-1",
          decision: "accepted",
          decidedBy: "Bob",
        })
      ).rejects.toThrow(/cannot accepted a plan item/);
      expect(fake.update).not.toHaveBeenCalled();
    }
    const accepted = fakeDb(fakeItem({ status: "accepted" }));
    await expect(
      decidePlanItem(accepted.db, {
        siteId: "site-1",
        itemId: "item-1",
        decision: "accepted",
        decidedBy: "Bob",
      })
    ).rejects.toThrow(/cannot accepted a plan item/);
  });

  it("requires a signed-in decider and an item on this site", async () => {
    const fake = fakeDb();
    await expect(
      decidePlanItem(fake.db, {
        siteId: "site-1",
        itemId: "item-1",
        decision: "accepted",
        decidedBy: "  ",
      })
    ).rejects.toThrow(/decidedBy is required/);
    const missing = {
      planItem: { findFirst: vi.fn(async () => null), update: vi.fn() },
      site: { findUnique: vi.fn(async () => null) },
    } as never;
    await expect(
      decidePlanItem(missing, {
        siteId: "site-1",
        itemId: "missing",
        decision: "dismissed",
        decidedBy: "Alice",
      })
    ).rejects.toThrow(/Plan item not found/);
  });

  it("approves a job-only opportunity task by creating its plan item and accepting its cards", async () => {
    const fake = fakeDb();
    (fake as { db: { planItem: { findFirst: unknown } } }).db.planItem.findFirst = vi.fn(async () => null);
    const injected = deps();
    const contextForOpportunityTask = vi.fn(async () => ({
      cards: [
        { id: "card-1", title: "Winnable rank", summary: null, type: "O1_winnable_rank", status: "detected", actionKind: "update", question: null },
      ],
      task: {
        title: "Improve Job B so it ranks",
        action: "Rank for the query",
        doneWhen: "The page ranks",
        lane: "editorial" as const,
        question: null,
        pages: ["/b"],
        step: "ranks" as const,
        actionType: "improve_ranking",
      },
      card: { key: "job:job-b", title: "Job B", segment: "alpha", role: "offer", jobSlug: "job-b", targetUrl: "/b" },
    }));
    injected.value.contextForOpportunityTask = contextForOpportunityTask;
    const result = await decidePlanItem(
      fake.db,
      { siteId: "site-1", cardKey: "job:job-b", opportunityIds: ["card-1"], decision: "accepted", decidedBy: "Alice" },
      injected.value
    );
    expect(fake.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          key: "opportunity:ranks:job:job-b",
          status: "accepted",
          source: "opportunity",
          segment: "alpha",
        }),
      })
    );
    expect(result.work?.lane).toBe("editorial");
    expect(injected.calls.editorial).toHaveLength(1);
    expect(injected.calls.accept).toHaveLength(1);
  });
});
