import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockDb = vi.hoisted(() => ({
  project: { findUnique: vi.fn() },
  site: { findFirst: vi.fn() },
  monthlyInitiative: { findMany: vi.fn(), findFirst: vi.fn() },
  opportunity: { findMany: vi.fn(), findFirst: vi.fn() },
  opportunityExecution: { findMany: vi.fn() },
  keyword: { groupBy: vi.fn(), findMany: vi.fn() },
  businessKnowledgeDocument: { findUnique: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ db: mockDb }));

import { GET as opportunities } from "@/app/api/internal/platform/projects/[projectId]/opportunities/route";
import { GET as brief } from "@/app/api/internal/platform/projects/[projectId]/opportunities/[opportunityId]/brief/route";
import {
  readInitiativeWorkBrief,
  readPlatformInitiativeProjection,
} from "@/lib/opportunities/monthly-initiative-platform";

const original = process.env.PLATFORM_INTERNAL_TOKEN;
const TOKEN = "platform-secret";

const PROJECT = "project-1";
const SITE = "site-1";
const INITIATIVE = "initiative-1";
const CARD = "card-attached";

const site = { id: SITE, domain: "example.test" };
const initiativeRow = {
  id: INITIATIVE,
  key: "recover-buying-pages",
  decision: "accepted",
  title: "Recover the buying pages",
  outcome: "Every buyer page says where the property is, what it costs and who it suits.",
  pages: ["/guides/playa", "/buy/"],
  priority: "It is where the leads come from.",
  doneWhen: "Each page answers its own question in the first two paragraphs.",
  successMeasure: "Qualified clicks to /buy/ rise over one month.",
  reviewDate: new Date("2027-01-15T00:00:00Z"),
  size: "medium",
  decidedAt: new Date("2026-12-20T12:00:00Z"),
  createdAt: new Date("2026-12-19T10:00:00Z"),
  review: {
    cutoff: new Date("2026-12-17T23:59:59.999Z"),
    siteId: SITE,
    review: {
      initiatives: [{ key: "recover-buying-pages" }],
      card_placements: [{ card_id: CARD, placement: "attached", initiative_key: "recover-buying-pages", reason: "same work" }],
    },
  },
  opportunities: [{ id: CARD, title: "Explain the deposit", status: "accepted", type: "O3_content_gap", scoreValue: 54 }],
};

function auth(token = TOKEN): Request {
  return new Request("https://crawlseo.test/api/internal/platform/x", {
    headers: { authorization: `Bearer ${token}` },
  });
}

function fillDb() {
  mockDb.project.findUnique.mockResolvedValue({ id: PROJECT });
  mockDb.site.findFirst.mockResolvedValue(site);
  mockDb.monthlyInitiative.findMany.mockResolvedValue([initiativeRow]);
  mockDb.monthlyInitiative.findFirst.mockResolvedValue(initiativeRow);
  mockDb.opportunity.findFirst.mockResolvedValue(null);
  mockDb.opportunity.findMany.mockResolvedValue([
    {
      id: CARD,
      initiativeId: INITIATIVE,
      title: "Explain the deposit",
      summary: "The page does not mention the deposit.",
      status: "accepted",
      type: "O3_content_gap",
      dedupKey: "O3:https://example.test/guides/playa:DEPOSIT",
      evidenceClass: "measured",
      scoreValue: 30,
      scoreInputs: {},
      recommendationDecision: { action: "Explain the deposit", successMeasure: "Position rises" },
      firstDetectedAt: new Date("2026-12-01T00:00:00Z"),
      updatedAt: new Date("2026-12-02T00:00:00Z"),
    },
  ]);
  mockDb.opportunityExecution.findMany.mockResolvedValue([]);
  mockDb.keyword.groupBy.mockResolvedValue([]);
  mockDb.keyword.findMany.mockResolvedValue([]);
  mockDb.businessKnowledgeDocument.findUnique.mockResolvedValue({
    revision: 3,
    acceptedRevision: 3,
    revisions: [
      {
        revision: 3,
        fields: {
          voice: { value: "Warm and direct", provenance: {}, publicationUse: "approved" },
          prohibitedClaims: { value: ["Never guarantee a return"], provenance: {}, publicationUse: "prohibited" },
        },
      },
    ],
  });
}

describe("accepted monthly initiative on the platform endpoints", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.PLATFORM_INTERNAL_TOKEN = TOKEN;
    fillDb();
  });
  afterEach(() => {
    if (original === undefined) delete process.env.PLATFORM_INTERNAL_TOKEN;
    else process.env.PLATFORM_INTERNAL_TOKEN = original;
  });

  it("projects one item for the initiative carrying its fields and referencing its cards", async () => {
    const projection = await readPlatformInitiativeProjection(mockDb as never, {
      projectId: PROJECT,
      siteId: SITE,
      domain: "example.test",
    });
    expect(projection.rows).toHaveLength(1);
    expect(projection.rows[0]).toMatchObject({
      id: INITIATIVE,
      type: "monthly_initiative",
      status: "accepted",
      score: 54,
      title: initiativeRow.title,
      outcome: initiativeRow.outcome,
      pages: initiativeRow.pages,
      doneWhen: initiativeRow.doneWhen,
      successMeasure: initiativeRow.successMeasure,
      reviewDate: "2027-01-15T00:00:00.000Z",
      pageUrl: "https://example.test/guides/playa",
      decisionReady: true,
      attachedCards: [{ id: CARD, title: "Explain the deposit", status: "accepted", type: "O3_content_gap" }],
    });
    expect(projection.rows[0]?.editorialRules).toContain("Write in the owner's voice: Warm and direct");
    expect(projection.rows[0]?.editorialRules).toContain("Do not make these claims: Never guarantee a return");
    expect(projection.rows[0]?.editorialRules).toContain(
      "Answer the question on the page. A reader who came for an answer must not be handed the research and told to work it out.",
    );
    expect(projection.excludeIds).toEqual([CARD]);
  });

  it("returns the initiative as one item and omits its attached cards", async () => {
    const response = await opportunities(auth(), {
      params: Promise.resolve({ projectId: PROJECT }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      total: number;
      items: Array<Record<string, unknown>>;
      counts: { byStatus: Record<string, number>; byType: Record<string, number> };
    };
    expect(body.total).toBe(1);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({
      id: INITIATIVE,
      type: "monthly_initiative",
      status: "accepted",
      outcome: initiativeRow.outcome,
      pages: initiativeRow.pages,
      doneWhen: initiativeRow.doneWhen,
      successMeasure: initiativeRow.successMeasure,
      reviewDate: "2027-01-15T00:00:00.000Z",
      attachedCards: [{ id: CARD, title: "Explain the deposit", status: "accepted", type: "O3_content_gap" }],
    });
    expect(body.items.some((item) => item.id === CARD)).toBe(false);
    expect(body.counts.byStatus).toEqual({ accepted: 1 });
    expect(body.counts.byType).toEqual({ monthly_initiative: 1 });
  });

  it("serves the initiative's brief under the same id with outcome, pages, rules and cards", async () => {
    mockDb.keyword.findMany.mockResolvedValue([
      { query: "playa condos", clicks: 2, impressions: 100, position: 12 },
    ]);
    const response = await brief(auth(), {
      params: Promise.resolve({ projectId: PROJECT, opportunityId: INITIATIVE }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      schemaVersion: "1.0",
      opportunityId: INITIATIVE,
      title: initiativeRow.title,
      status: "accepted",
      action: initiativeRow.outcome,
      successMeasure: initiativeRow.successMeasure,
      outcome: initiativeRow.outcome,
      pages: initiativeRow.pages,
      doneWhen: initiativeRow.doneWhen,
      reviewDate: "2027-01-15T00:00:00.000Z",
      pageUrl: "https://example.test/guides/playa",
      targetPages: ["https://example.test/guides/playa", "https://example.test/buy/"],
      pageQueries: [{ query: "playa condos", impressions: 100, clicks: 2, position: 12 }],
      pageQueryCount: 1,
      pageQueryWindowDays: 28,
      attachedCards: [{ id: CARD, title: "Explain the deposit", status: "accepted", type: "O3_content_gap" }],
    });
    expect(body.editorialRules).toContain("Write in the owner's voice: Warm and direct");
  });

  it("still answers 404 for an id that is neither an opportunity nor an initiative", async () => {
    mockDb.monthlyInitiative.findFirst.mockResolvedValue(null);
    const response = await brief(auth(), {
      params: Promise.resolve({ projectId: PROJECT, opportunityId: "missing" }),
    });
    expect(response.status).toBe(404);
    expect(await readInitiativeWorkBrief(mockDb as never, PROJECT, "missing")).toBeNull();
  });
});

describe("the latest review's initiatives reach the platform in review order", () => {
  const CARD_A = "card-attached-a";
  const CARD_B = "card-attached-b";
  const CARD_CLOSED = "card-closed-by-review";
  const CARD_PARKED_INITIATIVE = "card-on-parked-initiative";
  const CARD_STANDALONE = "card-standalone";
  const INIT_FIRST = "initiative-first";
  const INIT_SECOND = "initiative-second";
  const INIT_PARKED = "initiative-parked";

  function reviewRow(over: Record<string, unknown>) {
    return {
      ...initiativeRow,
      review: {
        cutoff: new Date("2026-12-17T23:59:59.999Z"),
        siteId: SITE,
        review: {
          initiatives: [{ key: "first" }, { key: "second" }, { key: "parked" }],
          card_placements: [
            { card_id: CARD_A, placement: "attached", initiative_key: "first", reason: "same work" },
            { card_id: CARD_B, placement: "attached", initiative_key: "second", reason: "same work" },
            { card_id: CARD_CLOSED, placement: "closed", reason: "not now" },
            { card_id: CARD_PARKED_INITIATIVE, placement: "attached", initiative_key: "parked", reason: "same work" },
          ],
        },
      },
      ...over,
    };
  }

  function standaloneCard(id: string, over: Record<string, unknown> = {}) {
    return {
      id,
      initiativeId: null,
      title: "A standalone card",
      summary: "Still open on its own.",
      status: "detected",
      type: "O2_striking_distance",
      dedupKey: `O2:https://example.test/${id}:STRIKING`,
      evidenceClass: "measured",
      scoreValue: 81,
      scoreInputs: {},
      recommendationDecision: { action: "Improve the title", successMeasure: "Clicks rise" },
      firstDetectedAt: new Date("2026-12-01T00:00:00Z"),
      updatedAt: new Date("2026-12-02T00:00:00Z"),
      ...over,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.PLATFORM_INTERNAL_TOKEN = TOKEN;
    fillDb();
    mockDb.monthlyInitiative.findMany.mockResolvedValue([
      reviewRow({
        id: INIT_FIRST,
        key: "first",
        decision: "accepted",
        title: "Rows are first in the review",
        createdAt: new Date("2026-12-19T11:00:00Z"),
        opportunities: [{ id: CARD_A, title: "Card A", status: "detected", type: "O3_content_gap", scoreValue: 95 }],
      }),
      reviewRow({
        id: INIT_SECOND,
        key: "second",
        decision: "pending",
        title: "Pending initiative shown too",
        createdAt: new Date("2026-12-19T09:00:00Z"),
        opportunities: [{ id: CARD_B, title: "Card B", status: "detected", type: "O3_content_gap", scoreValue: 94 }],
      }),
      reviewRow({
        id: INIT_PARKED,
        key: "parked",
        decision: "parked",
        title: "Parked initiative is dropped",
        createdAt: new Date("2026-12-19T10:00:00Z"),
        opportunities: [{ id: CARD_PARKED_INITIATIVE, title: "Card on parked initiative", status: "detected", type: "O3_content_gap", scoreValue: 99 }],
      }),
      reviewRow({
        id: "initiative-rejected",
        key: "rejected",
        decision: "rejected",
        title: "Rejected initiative is dropped",
        createdAt: new Date("2026-12-19T10:30:00Z"),
        opportunities: [],
      }),
    ]);
    mockDb.opportunity.findMany.mockResolvedValue([
      standaloneCard(CARD_A, { initiativeId: INIT_FIRST, title: "Card A" }),
      standaloneCard(CARD_B, { initiativeId: INIT_SECOND, title: "Card B" }),
      standaloneCard(CARD_CLOSED, { status: "parked", title: "Closed by the review" }),
      standaloneCard(CARD_PARKED_INITIATIVE, { initiativeId: INIT_PARKED, title: "Card on parked initiative" }),
      standaloneCard(CARD_STANDALONE),
    ]);
  });

  it("projects pending and accepted initiatives in the review's order, ahead of standalone cards", async () => {
    const response = await opportunities(auth(), { params: Promise.resolve({ projectId: PROJECT }) });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      items: Array<Record<string, unknown>>;
    };
    expect(body.items.map((item) => item.id)).toEqual([INIT_FIRST, INIT_SECOND, CARD_STANDALONE]);
    expect(body.items[0]).toMatchObject({ status: "accepted", decisionReady: true, score: 95 });
    expect(body.items[1]).toMatchObject({ status: "detected", decisionReady: true, type: "monthly_initiative", score: 94 });
    expect(body.items[1]?.attachedCards).toEqual([
      { id: CARD_B, title: "Card B", status: "detected", type: "O3_content_gap" },
    ]);
    // Closed cards, and cards attached to a parked initiative, stay out; the
    // attached cards of live initiatives ride inside their initiative.
    expect(
      body.items.some((item) => [CARD_A, CARD_B, CARD_CLOSED, CARD_PARKED_INITIATIVE].includes(String(item.id))),
    ).toBe(false);
    expect(body.items.at(-1)).toMatchObject({ id: CARD_STANDALONE, score: 81 });
  });

  it("lists the delivery executions recorded on an initiative's attached cards in its brief", async () => {
    mockDb.opportunityExecution.findMany.mockResolvedValue([
      {
        id: "exec-2",
        opportunityId: CARD_B,
        executorKind: "external_agent",
        executorId: "mcp:claude-code",
        workKind: "content",
        commitSha: null,
        pullRequestUrl: null,
        deployedUrl: "https://example.test/buy/",
        note: "Updated the page — delivered as part of initiative second",
        resultingStatus: "delivered",
        createdAt: new Date("2026-12-21T10:00:00Z"),
      },
      {
        id: "exec-1",
        opportunityId: CARD_A,
        executorKind: "external_agent",
        executorId: "mcp:claude-code",
        workKind: "content",
        commitSha: "abc1234",
        pullRequestUrl: null,
        deployedUrl: null,
        note: "Updated the guide — delivered as part of initiative first",
        resultingStatus: "delivered",
        createdAt: new Date("2026-12-21T09:00:00Z"),
      },
    ]);
    mockDb.monthlyInitiative.findFirst.mockResolvedValue({
      ...initiativeRow,
      id: INIT_SECOND,
      decision: "accepted",
      opportunities: [{ id: CARD_B, title: "Card B", status: "delivered", type: "O3_content_gap", scoreValue: 94 }],
    });
    const response = await brief(auth(), {
      params: Promise.resolve({ projectId: PROJECT, opportunityId: INIT_SECOND }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { executions: Array<Record<string, unknown>> };
    expect(body.executions.map((execution) => execution.id)).toEqual(["exec-2", "exec-1"]);
    expect(body.executions[0]).toMatchObject({
      resultingStatus: "delivered",
      note: expect.stringContaining("delivered as part of initiative second"),
    });
  });

  it("marks a pending initiative decision-ready and serves its brief too", async () => {
    const list = await readPlatformInitiativeProjection(mockDb as never, {
      projectId: PROJECT,
      siteId: SITE,
      domain: "example.test",
    });
    expect(list.rows.map((row) => [row.id, row.status, row.decisionReady, row.score])).toEqual([
      [INIT_FIRST, "accepted", true, 95],
      [INIT_SECOND, "detected", true, 94],
    ]);
    expect(list.excludeIds).toEqual(expect.arrayContaining([CARD_A, CARD_B, CARD_CLOSED, CARD_PARKED_INITIATIVE]));

    mockDb.monthlyInitiative.findFirst.mockResolvedValue({
      ...initiativeRow,
      id: INIT_SECOND,
      decision: "pending",
      opportunities: [{ id: CARD_B, title: "Card B", status: "detected", type: "O3_content_gap", scoreValue: 94 }],
    });
    const response = await brief(auth(), {
      params: Promise.resolve({ projectId: PROJECT, opportunityId: INIT_SECOND }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      opportunityId: INIT_SECOND,
      status: "detected",
      initiativeId: INIT_SECOND,
      outcome: initiativeRow.outcome,
    });
  });
});
