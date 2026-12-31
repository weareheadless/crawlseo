import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockDb = vi.hoisted(() => ({
  project: { findUnique: vi.fn() },
  site: { findFirst: vi.fn(), findMany: vi.fn() },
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
  readReviewCardOrder,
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
    id: "review-1",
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
  mockDb.site.findMany.mockResolvedValue([site]);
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

describe("a monthly review lists its cards on the platform endpoints", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.PLATFORM_INTERNAL_TOKEN = TOKEN;
    fillDb();
  });
  afterEach(() => {
    if (original === undefined) delete process.env.PLATFORM_INTERNAL_TOKEN;
    else process.env.PLATFORM_INTERNAL_TOKEN = original;
  });

  it("requires siteId for both lists and briefs when two live sites share the project", async () => {
    mockDb.site.findMany.mockResolvedValue([site, { id: "second" }]);
    const params = Promise.resolve({ projectId: PROJECT, opportunityId: INITIATIVE });
    expect((await opportunities(auth(), { params })).status).toBe(409);
    expect((await brief(auth(), { params })).status).toBe(409);
    expect(mockDb.opportunity.findMany).not.toHaveBeenCalled();
    expect(mockDb.opportunity.findFirst).not.toHaveBeenCalled();
  });

  it("maps review cards to their initiative in review order, not initiatives as items", async () => {
    const projection = await readReviewCardOrder(mockDb as never, {
      projectId: PROJECT,
      siteId: SITE,
    });
    expect(projection.cards.get(CARD)).toEqual({
      initiativeId: INITIATIVE,
      initiativeKey: "recover-buying-pages",
      initiativeTitle: initiativeRow.title,
      initiativePriority: initiativeRow.priority,
      initiativePosition: 0,
      interventionPosition: null,
    });
    expect(projection.excludeIds).toEqual([]);
  });

  it("returns the attached card, not the initiative, with its context and rank", async () => {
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
      id: CARD,
      rank: 1,
      type: "O3_content_gap",
      status: "accepted",
      title: "Explain the deposit",
      score: 30,
      initiativeId: INITIATIVE,
      initiativeKey: "recover-buying-pages",
      initiativeTitle: initiativeRow.title,
      initiativePriority: initiativeRow.priority,
    });
    expect(body.items.some((item) => item.id === INITIATIVE)).toBe(false);
    expect(body.counts.byStatus).toEqual({ accepted: 1 });
    expect(body.counts.byType).toEqual({ O3_content_gap: 1 });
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
      action: null,
      successMeasure: null,
      decisionReady: false,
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

  it("keeps a structured review's grouped initiative non-executable and routes to its attached page cards", async () => {
    mockDb.monthlyInitiative.findFirst.mockResolvedValue({
      ...initiativeRow,
      review: {
        ...initiativeRow.review,
        review: {
          ...initiativeRow.review.review,
          interventions: [
            {
              initiative_key: "recover-buying-pages",
              target_page: "/guides/playa",
              disposition: "implement",
              card_ids: [CARD],
            },
          ],
        },
      },
    });
    const response = await brief(auth(), {
      params: Promise.resolve({ projectId: PROJECT, opportunityId: INITIATIVE }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      opportunityId: INITIATIVE,
      status: "accepted",
      action: null,
      successMeasure: null,
      decisionReady: false,
      outcome: initiativeRow.outcome,
      pages: initiativeRow.pages,
      attachedCards: [{ id: CARD, title: "Explain the deposit", status: "accepted", type: "O3_content_gap" }],
    });
  });

  it("keeps the legacy grouped outcome as history, never an executable single-page action", async () => {
    const response = await brief(auth(), {
      params: Promise.resolve({ projectId: PROJECT, opportunityId: INITIATIVE }),
    });
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      action: null,
      successMeasure: null,
      decisionReady: false,
      outcome: initiativeRow.outcome,
      attachedCards: [{ id: CARD, title: "Explain the deposit", status: "accepted", type: "O3_content_gap" }],
    });
  });

  it("still answers 404 for an id that is neither an opportunity nor an initiative", async () => {
    mockDb.monthlyInitiative.findFirst.mockResolvedValue(null);
    const response = await brief(auth(), {
      params: Promise.resolve({ projectId: PROJECT, opportunityId: "missing" }),
    });
    expect(response.status).toBe(404);
    expect(await readInitiativeWorkBrief(mockDb as never, PROJECT, SITE, "missing")).toBeNull();
  });
});

describe("the latest review's cards reach the platform in review order", () => {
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
        ...initiativeRow.review,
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
        priority: "It unblocks the money pages.",
        createdAt: new Date("2026-12-19T11:00:00Z"),
        opportunities: [{ id: CARD_A, title: "Card A", status: "detected", type: "O3_content_gap", scoreValue: 95 }],
      }),
      reviewRow({
        id: INIT_SECOND,
        key: "second",
        decision: "pending",
        title: "Pending initiative shown too",
        priority: "Second by the review.",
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
      standaloneCard(CARD_A, { initiativeId: INIT_FIRST, title: "Card A", scoreValue: 30 }),
      standaloneCard(CARD_B, { initiativeId: INIT_SECOND, title: "Card B", scoreValue: 20 }),
      standaloneCard(CARD_CLOSED, { status: "parked", title: "Closed by the review" }),
      standaloneCard(CARD_PARKED_INITIATIVE, { initiativeId: INIT_PARKED, title: "Card on parked initiative" }),
      standaloneCard(CARD_STANDALONE),
    ]);
  });

  it("lists cards in review order with initiative context, excludes closed and parked-initiative cards", async () => {
    const response = await opportunities(auth(), { params: Promise.resolve({ projectId: PROJECT }) });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      items: Array<Record<string, unknown>>;
    };
    // Review order beats raw score: CARD_A (30) and CARD_B (20) come before
    // standalone 81, and closed/parked-initiative cards stay out.
    expect(body.items.map((item) => item.id)).toEqual([CARD_A, CARD_B, CARD_STANDALONE]);
    expect(body.items.map((item) => item.rank)).toEqual([1, 2, 3]);
    expect(body.items[0]).toMatchObject({
      initiativeKey: "first",
      initiativeTitle: "Rows are first in the review",
      initiativePriority: "It unblocks the money pages.",
      initiativeId: INIT_FIRST,
    });
    expect(body.items[1]).toMatchObject({
      initiativeKey: "second",
      initiativeTitle: "Pending initiative shown too",
      initiativePriority: "Second by the review.",
      initiativeId: INIT_SECOND,
    });
    expect(body.items[2]).not.toHaveProperty("initiativeKey");
    expect(
      body.items.some((item) =>
        [CARD_CLOSED, CARD_PARKED_INITIATIVE, INIT_FIRST, INIT_SECOND].includes(String(item.id)),
      ),
    ).toBe(false);
  });

  it("orders cards inside one initiative by the card's existing order (evidence, score)", async () => {
    const CARD_A_HIGH = "card-a-high";
    mockDb.monthlyInitiative.findMany.mockResolvedValue([
      reviewRow({
        id: INIT_FIRST,
        key: "first",
        decision: "accepted",
        title: "Rows are first in the review",
        opportunities: [
          { id: CARD_A, title: "Low score", status: "detected", type: "O3_content_gap", scoreValue: 5 },
          { id: CARD_A_HIGH, title: "High score", status: "detected", type: "O3_content_gap", scoreValue: 95 },
        ],
      }),
    ]);
    mockDb.opportunity.findMany.mockResolvedValue([
      standaloneCard(CARD_A, { initiativeId: INIT_FIRST, title: "Low score", scoreValue: 5 }),
      standaloneCard(CARD_A_HIGH, { initiativeId: INIT_FIRST, title: "High score", scoreValue: 95 }),
    ]);
    const response = await opportunities(auth(), { params: Promise.resolve({ projectId: PROJECT }) });
    const body = (await response.json()) as { items: Array<Record<string, unknown>> };
    expect(body.items.map((item) => item.id)).toEqual([CARD_A_HIGH, CARD_A]);
    expect(body.items.map((item) => item.rank)).toEqual([1, 2]);
  });

  it("puts the review's own interventions first inside an initiative, in the analyst's order, not by score", async () => {
    const FIRST_EDIT = "monthly-edit-first";
    const SECOND_EDIT = "monthly-edit-second";
    const WEEKLY = "weekly-attached";
    const decision = (url: string) => ({
      schemaVersion: "monthly-intervention/1",
      source: "monthly-review",
      disposition: "implement",
      initiativeKey: "first",
      type: "O3_content_gap",
      target: { url },
    });
    const document = {
      initiatives: [{ key: "first" }],
      interventions: [
        { initiative_key: "first", disposition: "implement", type: "O3_content_gap", target_page: "/es/properties" },
        { initiative_key: "first", disposition: "investigate", target_page: "/elsewhere" },
        { initiative_key: "first", disposition: "implement", type: "O3_content_gap", target_page: "/pulse" },
      ],
      card_placements: [{ card_id: WEEKLY, placement: "attached", initiative_key: "first", reason: "same work" }],
    };
    mockDb.monthlyInitiative.findMany.mockResolvedValue([
      {
        ...initiativeRow,
        id: INIT_FIRST,
        key: "first",
        decision: "accepted",
        review: { ...initiativeRow.review, review: document },
        opportunities: [
          { id: WEEKLY, type: "O3_content_gap", recommendationDecision: null },
          { id: SECOND_EDIT, type: "O3_content_gap", recommendationDecision: decision("https://example.test/pulse/") },
          { id: FIRST_EDIT, type: "O3_content_gap", recommendationDecision: decision("https://example.test/es/properties") },
        ],
      },
    ]);
    mockDb.opportunity.findMany.mockResolvedValue([
      standaloneCard(WEEKLY, { initiativeId: INIT_FIRST, scoreValue: 99 }),
      standaloneCard(SECOND_EDIT, { initiativeId: INIT_FIRST, scoreValue: 90 }),
      standaloneCard(FIRST_EDIT, { initiativeId: INIT_FIRST, scoreValue: 10 }),
    ]);
    const response = await opportunities(auth(), { params: Promise.resolve({ projectId: PROJECT }) });
    const body = (await response.json()) as { items: Array<Record<string, unknown>> };
    expect(body.items.map((item) => item.id)).toEqual([FIRST_EDIT, SECOND_EDIT, WEEKLY]);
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

  it("serves a pending initiative's brief under the same id", async () => {
    const order = await readReviewCardOrder(mockDb as never, {
      projectId: PROJECT,
      siteId: SITE,
    });
    expect([...order.cards.entries()].map(([id, context]) => [id, context.initiativeKey])).toEqual([
      [CARD_A, "first"],
      [CARD_B, "second"],
    ]);
    expect(order.excludeIds).toEqual(expect.arrayContaining([CARD_CLOSED, CARD_PARKED_INITIATIVE]));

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
