import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { GET } from "@/app/api/internal/platform/sites/[siteId]/research/findings/route";

const original = process.env.PLATFORM_INTERNAL_TOKEN;
beforeEach(() => {
  process.env.PLATFORM_INTERNAL_TOKEN = "platform-secret";
});
afterAll(() => {
  if (original === undefined) delete process.env.PLATFORM_INTERNAL_TOKEN;
  else process.env.PLATFORM_INTERNAL_TOKEN = original;
});

const mockDb = vi.hoisted(() => ({
  site: { findUnique: vi.fn() },
  researchFinding: { count: vi.fn(), findMany: vi.fn() },
  researchSource: { findMany: vi.fn() },
  evidenceRecord: { findMany: vi.fn() },
  evidenceEdge: { findMany: vi.fn() },
  opportunity: { findMany: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ db: mockDb }));

const TOKEN = "platform-secret";
const params = { params: Promise.resolve({ siteId: "site-1" }) };
function request(query = "", token: string | null = TOKEN): Request {
  return new Request(`https://crawlseo.test/api/internal/platform/sites/site-1/research/findings${query}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

const site = { id: "site-1", domain: "example.com", projectId: "project-1", retiredAt: null };

const completedRun = {
  id: "run-1",
  title: "Market research",
  status: "COMPLETED",
  completedAt: new Date("2026-12-10T10:00:00Z"),
};
const runningRun = {
  id: "run-2",
  title: "Running research",
  status: "RUNNING",
  completedAt: null,
};

const findings = [
  {
    id: "f1",
    runId: "run-1",
    type: "THEME",
    theme: "Delivery times",
    lens: "voice",
    implication: "Say when orders arrive.",
    primaryQuery: "delivery time",
    summary: "Buyers ask about delivery windows.",
    confidence: 72,
    sentiment: "neutral",
    urgency: "medium",
    suggestedActionKind: "UPDATE_PAGE",
    evidenceSourceIds: ["s2"],
    verification: { status: "supported", reason: "Observed" },
    createdAt: new Date("2026-12-11T10:00:00Z"),
    run: completedRun,
  },
  {
    id: "f-running",
    runId: "run-2",
    type: "CONCERN",
    theme: "Unfinished",
    lens: "risk",
    implication: null,
    primaryQuery: null,
    summary: "Should not show in the market window.",
    confidence: 50,
    sentiment: null,
    urgency: null,
    suggestedActionKind: null,
    evidenceSourceIds: [],
    verification: null,
    createdAt: new Date("2026-12-12T10:00:00Z"),
    run: runningRun,
  },
];

const runSources = [
  {
    id: "s1",
    runId: "run-1",
    provider: "dataforseo_serp",
    url: "https://example.com/not-cited",
    title: "Not cited",
    excerpt: "uncited",
    publishedAt: null,
  },
  {
    id: "s2",
    runId: "run-1",
    provider: "reddit_serp",
    url: "https://reddit.example/thread",
    title: "Thread",
    excerpt: "Excerpt",
    publishedAt: new Date("2026-12-01T00:00:00Z"),
  },
];

const newsSources = [
  {
    id: "news-1",
    runId: "run-1",
    provider: "google_news_rss",
    url: "https://news.example/a",
    title: "New rule",
    excerpt: "The rule changes delivery.",
    publishedAt: new Date("2026-12-12T09:00:00Z"),
    retrievedAt: new Date("2026-12-13T00:00:00Z"),
    createdAt: new Date("2026-12-13T00:00:00Z"),
    run: { ...completedRun, id: "weekly-1" },
  },
  {
    id: "news-2",
    runId: "run-1",
    provider: "google_news_rss",
    url: "https://news.example/b",
    title: "Undated headline",
    excerpt: null,
    publishedAt: null,
    retrievedAt: new Date("2026-12-11T12:00:00Z"),
    createdAt: new Date("2026-12-13T00:00:00Z"),
    run: completedRun,
  },
  {
    id: "news-unlinked",
    runId: "run-1",
    provider: "reddit_serp",
    url: "https://reddit.example/not-news",
    title: "Not weekly news",
    excerpt: null,
    publishedAt: new Date("2026-12-14T00:00:00Z"),
    retrievedAt: new Date("2026-12-13T00:00:00Z"),
    createdAt: new Date("2026-12-13T00:00:00Z"),
    run: completedRun,
  },
];

function stubAll() {
  mockDb.site.findUnique.mockResolvedValue(site);
  mockDb.researchFinding.count.mockResolvedValue(2);
  mockDb.researchFinding.findMany.mockResolvedValue(findings);
  mockDb.researchSource.findMany.mockImplementation(async (args: { where?: Record<string, unknown> }) => {
    const where = args.where ?? {};
    if (where.runId) return runSources;
    return newsSources;
  });
  mockDb.evidenceRecord.findMany.mockResolvedValue([]);
  mockDb.evidenceEdge.findMany.mockResolvedValue([]);
  mockDb.opportunity.findMany.mockResolvedValue([]);
}

describe("platform research findings endpoint", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stubAll();
  });

  it("refuses a request without the platform token", async () => {
    const response = await GET(request("", null), params);
    expect(response.status).toBe(401);
    expect(mockDb.site.findUnique).not.toHaveBeenCalled();
  });

  it("returns 404 for a site it does not know", async () => {
    mockDb.site.findUnique.mockResolvedValue(null);
    const response = await GET(request("?market=1"), params);
    expect(response.status).toBe(404);
  });

  it("preserves the existing finding consumer shape and pages by offset cursor", async () => {
    mockDb.researchFinding.findMany.mockResolvedValue([findings[0]]);
    const first = await GET(request("?limit=1"), params);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-store");
    const body = (await first.json()) as {
      siteId: string;
      total: number;
      items: Record<string, unknown>[];
      nextCursor: string | null;
    };
    expect(body.siteId).toBe("site-1");
    expect(body.items[0]).toMatchObject({
      id: "f1",
      runId: "run-1",
      type: "THEME",
      theme: "Delivery times",
      primaryQuery: "delivery time",
      summary: "Buyers ask about delivery windows.",
      confidence: 72,
      runTitle: "Market research",
      runCompletedAt: "2026-12-10T10:00:00.000Z",
      createdAt: "2026-12-11T10:00:00.000Z",
      lens: "voice",
      implication: "Say when orders arrive.",
      verification: { status: "supported", reason: "Observed" },
      opportunityId: null,
      // Only the named citation, even though the run has another source.
      sources: [
        {
          provider: "reddit_serp",
          url: "https://reddit.example/thread",
          title: "Thread",
          excerpt: "Excerpt",
          publishedAt: "2026-12-01T00:00:00.000Z",
        },
      ],
    });
    expect(body.nextCursor).not.toBeNull();

    const second = await GET(request(`?limit=1&cursor=${encodeURIComponent(body.nextCursor!)}`), params);
    const secondBody = (await second.json()) as { items: { id: string }[] };
    expect(secondBody.items.map((item) => item.id)).toEqual(["f1"]);
    expect(mockDb.researchFinding.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ skip: 1, take: 1 }),
    );
  });

  it("rejects an unsupported type and allows NEWS only in market mode", async () => {
    expect((await GET(request("?type=UNKNOWN"), params)).status).toBe(400);
    expect((await GET(request("?type=NEWS"), params)).status).toBe(400);
    const response = await GET(request("?market=1&type=NEWS"), params);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { items: { id: string; type: string }[] };
    expect(body.items.every((item) => item.type === "NEWS")).toBe(true);
    expect(body.items.map((item) => item.id)).toEqual(["news:news-1", "news:news-2"]);
  });

  it("returns completed findings and weekly news in one newest-first market list", async () => {
    const response = await GET(request("?market=1"), params);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      total: number;
      items: {
        id: string;
        theme: string;
        summary: string;
        sources: { provider: string; publishedAt: string | null }[];
      }[];
      nextCursor: string | null;
    };
    expect(body.total).toBe(3);
    expect(body.items.map((item) => item.id)).toEqual(["news:news-1", "news:news-2", "f1"]);
    expect(body.nextCursor).toBeNull();

    const finding = body.items[2];
    expect(finding).toMatchObject({
      id: "f1",
      type: "THEME",
      lens: "voice",
      implication: "Say when orders arrive.",
      verification: { status: "supported", reason: "Observed" },
      confidence: 72,
      runCompletedAt: "2026-12-10T10:00:00.000Z",
      opportunityId: null,
    });
    expect(finding.sources.map((source) => source.provider)).toEqual(["reddit_serp"]);

    const news = body.items[0];
    expect(news).toMatchObject({
      id: "news:news-1",
      type: "NEWS",
      theme: "New rule",
      summary: "The rule changes delivery.",
      confidence: null,
      createdAt: "2026-12-12T09:00:00.000Z",
      runCompletedAt: "2026-12-10T10:00:00.000Z",
      opportunityId: null,
      sources: [
        {
          provider: "google_news_rss",
          url: "https://news.example/a",
          title: "New rule",
          excerpt: "The rule changes delivery.",
          publishedAt: "2026-12-12T09:00:00.000Z",
        },
      ],
    });
    // No publication date falls back to the collected date for createdAt, and title for summary.
    expect(body.items[1]).toMatchObject({
      id: "news:news-2",
      theme: "Undated headline",
      summary: "Undated headline",
      createdAt: "2026-12-11T12:00:00.000Z",
    });
    expect(body.items[1]?.sources[0]?.publishedAt).toBeNull();
  });

  it("exposes an opportunity only from stored explicit lineage", async () => {
    mockDb.evidenceRecord.findMany.mockResolvedValue([
      { id: "e1", dimensions: { findingId: "f1" } },
    ]);
    mockDb.evidenceEdge.findMany.mockResolvedValue([{ fromId: "e1", toId: "opp-1" }]);
    const response = await GET(request("?market=1"), params);
    const body = (await response.json()) as { items: { id: string; opportunityId: string | null }[] };
    expect(body.items.find((item) => item.id === "f1")?.opportunityId).toBe("opp-1");
    expect(body.items.find((item) => item.id === "news:news-1")?.opportunityId).toBeNull();
  });

  it("links a news item to the opportunity of a finding that cites it", async () => {
    mockDb.researchFinding.findMany.mockResolvedValue([
      { ...findings[0], evidenceSourceIds: ["news-1"] },
    ]);
    mockDb.evidenceRecord.findMany.mockResolvedValue([
      { id: "e1", dimensions: { findingId: "f1" } },
    ]);
    mockDb.evidenceEdge.findMany.mockResolvedValue([{ fromId: "e1", toId: "opp-1" }]);
    const response = await GET(request("?market=1"), params);
    const body = (await response.json()) as { items: { id: string; opportunityId: string | null }[] };
    expect(body.items.find((item) => item.id === "news:news-1")?.opportunityId).toBe("opp-1");
  });

  it("supports id= for one exact item, including the news: prefix", async () => {
    const findingResponse = await GET(request("?market=1&id=f1"), params);
    const findingBody = (await findingResponse.json()) as { total: number; items: { id: string }[]; nextCursor: string | null };
    expect(findingBody.total).toBe(1);
    expect(findingBody.items.map((item) => item.id)).toEqual(["f1"]);
    expect(findingBody.nextCursor).toBeNull();

    const newsResponse = await GET(request("?market=1&id=news%3Anews-2"), params);
    const newsBody = (await newsResponse.json()) as { total: number; items: { id: string; type: string }[] };
    expect(newsBody.total).toBe(1);
    expect(newsBody.items.map((item) => item.id)).toEqual(["news:news-2"]);
    expect(newsBody.items[0]?.type).toBe("NEWS");

    const missing = (await (await GET(request("?market=1&id=f10"), params)).json()) as { total: number; items: unknown[] };
    expect(missing.total).toBe(0);
    expect(missing.items).toEqual([]);
  });

  it("pages the combined market list with the existing limit and cursor", async () => {
    const first = await GET(request("?market=1&limit=1"), params);
    const firstBody = (await first.json()) as { items: { id: string }[]; nextCursor: string | null };
    expect(firstBody.items.map((item) => item.id)).toEqual(["news:news-1"]);
    expect(firstBody.nextCursor).not.toBeNull();

    const second = await GET(request(`?market=1&limit=1&cursor=${encodeURIComponent(firstBody.nextCursor!)}`), params);
    const secondBody = (await second.json()) as { items: { id: string }[]; nextCursor: string | null };
    expect(secondBody.items.map((item) => item.id)).toEqual(["news:news-2"]);
    expect(secondBody.nextCursor).not.toBeNull();

    const third = await GET(request(`?market=1&limit=1&cursor=${encodeURIComponent(secondBody.nextCursor!)}`), params);
    const thirdBody = (await third.json()) as { items: { id: string }[]; nextCursor: string | null };
    expect(thirdBody.items.map((item) => item.id)).toEqual(["f1"]);
    expect(thirdBody.nextCursor).toBeNull();
  });
});
