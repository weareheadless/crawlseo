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
  review: { cutoff: new Date("2026-12-17T23:59:59.999Z"), siteId: SITE },
  opportunities: [{ id: CARD, title: "Explain the deposit", status: "accepted", type: "O3_content_gap" }],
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

  it("still answers 404 for an id that is neither an opportunity nor an accepted initiative", async () => {
    mockDb.monthlyInitiative.findFirst.mockResolvedValue(null);
    const response = await brief(auth(), {
      params: Promise.resolve({ projectId: PROJECT, opportunityId: "missing" }),
    });
    expect(response.status).toBe(404);
    expect(await readInitiativeWorkBrief(mockDb as never, PROJECT, "missing")).toBeNull();
  });
});
