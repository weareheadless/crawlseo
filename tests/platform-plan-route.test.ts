import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockDb = vi.hoisted(() => ({
  site: { findUnique: vi.fn(), findMany: vi.fn() },
  project: { findMany: vi.fn(), findUnique: vi.fn() },
  monthlySiteReview: { findFirst: vi.fn() },
  planItem: { findFirst: vi.fn(), update: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ db: mockDb }));
vi.mock("@/lib/plan/read", () => ({ readPlanForSite: vi.fn() }));

import { GET } from "@/app/api/internal/platform/sites/[siteId]/plan/route";
import { POST } from "@/app/api/internal/platform/sites/[siteId]/plan/decide/route";
import { readPlanForSite } from "@/lib/plan/read";
import type { PlanReadResult } from "@/lib/plan/types";

const original = process.env.PLATFORM_INTERNAL_TOKEN;
const TOKEN = "platform-secret";

function get(token: string | null = TOKEN): Request {
  return new Request("https://crawlseo.test/api/internal/platform/sites/site_1/plan", {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

function post(body: unknown, token: string | null = TOKEN): Request {
  return new Request("https://crawlseo.test/api/internal/platform/sites/site_1/plan/decide", {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
}

const params = { params: Promise.resolve({ siteId: "site_1" }) };

function emptyPlan(overrides: Partial<PlanReadResult> = {}): PlanReadResult {
  return {
    reason: null,
    reasonCode: null,
    items: [],
    plan: [],
    outside: [],
    cards: [],
    slots: [],
    linkCoverage: { pagesWithSegments: 0, complete: 0, linksNotStored: 0, linksOutsideCrawl: 0 },
    storySegments: [],
    jobs: [],
    meta: {
      hasSearchConsole: false,
      current28: null,
      previous28: null,
      evidence90: null,
      crawlId: null,
      crawlDate: null,
    },
    generatedAt: "2026-12-24T00:00:00.000Z",
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.PLATFORM_INTERNAL_TOKEN = TOKEN;
  mockDb.site.findUnique.mockResolvedValue({ id: "site_1", projectId: "p", domain: "example.test", retiredAt: null });
  mockDb.monthlySiteReview.findFirst.mockResolvedValue(null);
  vi.mocked(readPlanForSite).mockResolvedValue(emptyPlan());
});

afterEach(() => {
  vi.useRealTimers();
  if (original === undefined) delete process.env.PLATFORM_INTERNAL_TOKEN;
  else process.env.PLATFORM_INTERNAL_TOKEN = original;
});

describe("platform plan board route", () => {
  it("refuses requests without the platform token", async () => {
    expect((await GET(get(null), params)).status).toBe(401);
    expect((await POST(post({}, null), params)).status).toBe(401);
    expect(mockDb.site.findUnique).not.toHaveBeenCalled();
  });

  it("answers 404 for a site that does not exist", async () => {
    mockDb.site.findUnique.mockResolvedValue(null);
    expect((await GET(get(), { params: Promise.resolve({ siteId: "missing" }) })).status).toBe(404);
    expect(readPlanForSite).not.toHaveBeenCalled();
  });

  it("returns the board built by CrawlSEO, including the no-story reason", async () => {
    vi.mocked(readPlanForSite).mockResolvedValue(
      emptyPlan({ reason: "No trusted story", reasonCode: "no_trusted_story" }),
    );
    const response = await GET(get(), params);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      siteId: string;
      board: { reasonCode: string; reason: string; cards: unknown[]; outside: unknown[] };
    };
    expect(body.siteId).toBe("site_1");
    expect(body.board.reasonCode).toBe("no_trusted_story");
    expect(body.board.cards).toEqual([]);
    expect(body.board.outside).toEqual([]);
    expect(mockDb.monthlySiteReview.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { siteId: "site_1", projectId: "p", status: "valid" },
    }));
    expect(body.board).toHaveProperty("review", null);
  });

  it("keeps a dated hold and deferral visible without a story until the next local deadline", async () => {
    vi.useFakeTimers();
    vi.mocked(readPlanForSite).mockResolvedValue(emptyPlan({ reasonCode: "no_trusted_story", reason: "No story" }));
    mockDb.project.findUnique.mockResolvedValue({ researchBudgetTimeZone: "America/New_York" });
    const cutoff = new Date("2026-12-31");
    const deferred = { idea: "Expand", reason: "Wait for demand" };
    const row = { id: "hold", cutoff, initiatives: [], review: {
      initiatives: [], interventions: [], not_now: [{ ...deferred, card_ids: ["internal"] }],
      last_month_verdict: "Unclear",
    } };
    for (const [hour, status] of [[4, "valid"], [5, "incomplete"]] as const) {
      vi.setSystemTime(new Date(Date.UTC(2027, 1, 2, hour)));
      mockDb.monthlySiteReview.findFirst.mockResolvedValueOnce(row).mockResolvedValueOnce({ cutoff, status: "valid" });
      const { board } = await (await GET(get(), params)).json();
      expect(board).toMatchObject({ reviewStatus: status, reasonCode: "no_trusted_story", thisMonth: [],
        review: { reviewId: "hold", legacy: false, initiatives: [], lastMonthVerdict: "Unclear" } });
      expect(board.review.notNow).toEqual([deferred]);
    }
  });

  it("exposes a failed review separately from inventory", async () => {
    mockDb.monthlySiteReview.findFirst.mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ cutoff: new Date("2026-12-31"), status: "failed" });
    const { board } = await (await GET(get(), params)).json();
    expect(board).toMatchObject({ reviewStatus: "failed", review: null, thisMonth: [] });
  });

  it("does not select a sibling from an ambiguous customer reference", async () => {
    mockDb.project.findMany.mockResolvedValue([{ id: "p" }]);
    mockDb.site.findMany.mockResolvedValue([{ id: "a" }, { id: "b" }]);
    const ambiguous = { params: Promise.resolve({ siteId: "platform:customer" }) };
    expect((await GET(get(), ambiguous)).status).toBe(409);
    expect((await POST(post({ itemId: "i", decision: "accepted", decidedBy: "owner" }), ambiguous)).status).toBe(409);
    expect(readPlanForSite).not.toHaveBeenCalled();
    expect(mockDb.planItem.update).not.toHaveBeenCalled();
  });
});

describe("platform plan decide route", () => {
  const body = { itemId: "item-1", decision: "accepted", decidedBy: "Owner Name" };

  it("rejects unknown fields and malformed decisions", async () => {
    const unknown = await POST(post({ ...body, status: "done" }), params);
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toEqual({ error: "Unsupported field(s): status" });

    expect((await POST(post({ ...body, decision: "done" }), params)).status).toBe(400);
    expect((await POST(post({ ...body, itemId: "" }), params)).status).toBe(400);
    expect((await POST(post({ ...body, decidedBy: "" }), params)).status).toBe(400);
    expect(mockDb.planItem.findFirst).not.toHaveBeenCalled();
  });

  it("records the decision on the item belonging to the site", async () => {
    mockDb.planItem.findFirst.mockResolvedValue({ id: "item-1", key: "not_ranking:job:a", status: "proposed" });
    mockDb.planItem.update.mockResolvedValue({
      id: "item-1",
      key: "not_ranking:job:a",
      status: "accepted",
      decidedBy: "Owner Name",
      decidedAt: new Date("2026-12-24T10:00:00.000Z"),
    });
    const response = await POST(post(body), params);
    expect(response.status).toBe(200);
    const result = (await response.json()) as { ok: boolean; item: { status: string; decidedBy: string } };
    expect(result.ok).toBe(true);
    expect(result.item).toMatchObject({ status: "accepted", decidedBy: "Owner Name" });
    expect(mockDb.planItem.findFirst).toHaveBeenCalledWith({
      where: { id: "item-1", siteId: "site_1", projectId: "p" },
      select: { id: true, key: true, status: true, projectId: true, updatedAt: true },
    });
    expect(mockDb.planItem.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "accepted", decidedBy: "Owner Name" }) }),
    );
  });

  it("rejects duplicate projects, retired mappings and changes during owner decisions", async () => {
    const mapped = { params: Promise.resolve({ siteId: "platform:customer:chosen" }) };
    mockDb.project.findMany.mockResolvedValueOnce([{ id: "p" }, { id: "q" }]).mockResolvedValue([{ id: "p" }]);
    expect((await GET(get(), mapped)).status).toBe(409);
    mockDb.site.findMany.mockResolvedValueOnce([]);
    expect((await POST(post(body), mapped)).status).toBe(404);
    expect(mockDb.site.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { projectId: "p", siteRef: "chosen", retiredAt: null, project: { retiredAt: null } },
    }));
    expect(mockDb.planItem.update).not.toHaveBeenCalled();
    mockDb.site.findMany.mockResolvedValueOnce([{ id: "s", projectId: "p" }]);
    mockDb.planItem.findFirst.mockResolvedValueOnce({ id: "item-1", projectId: "p", status: "proposed", updatedAt: new Date(0) });
    mockDb.planItem.update.mockRejectedValueOnce({ code: "P2025" });
    expect((await POST(post(body), mapped)).status).toBe(409);
  });

  it("refuses a missing item with 404 and an invalid transition with 409", async () => {
    mockDb.planItem.findFirst.mockResolvedValue(null);
    expect((await POST(post(body), params)).status).toBe(404);

    mockDb.planItem.findFirst.mockResolvedValue({ id: "item-1", key: "k", status: "done" });
    const refused = await POST(post(body), params);
    expect(refused.status).toBe(409);
    expect((await refused.json()) as { error: string }).toMatchObject({ error: expect.stringMatching(/cannot accepted/) });
    expect(mockDb.planItem.update).not.toHaveBeenCalled();
  });
});
