import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { GET as findings } from "@/app/api/internal/platform/sites/[siteId]/research/findings/route";

const original = process.env.PLATFORM_INTERNAL_TOKEN;
beforeEach(() => {
  process.env.PLATFORM_INTERNAL_TOKEN = "platform-secret";
});

const mockDb = vi.hoisted(() => ({
  site: { findUnique: vi.fn() },
  researchFinding: { findMany: vi.fn(), count: vi.fn() },
  researchSource: { findMany: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ db: mockDb }));

function request(token?: string, query = ""): Request {
  return new Request(`https://crawlseo.test/api/internal/platform/sites/s1/research/findings${query}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

const finding = {
  id: "f1",
  runId: "run-1",
  type: "CONCERN",
  theme: "Entretien",
  primaryQuery: "entretien lampe",
  summary: "Les clients demandent comment entretenir une lampe en grès.",
  confidence: 70,
  sentiment: "neutral",
  urgency: "medium",
  suggestedActionKind: "article",
  evidenceSourceIds: ["src-1"],
  createdAt: new Date("2026-12-01T00:00:00.000Z"),
};

const source = {
  id: "src-1",
  provider: "reddit_serp",
  url: "https://forum.example/thread",
  title: "Thread",
  excerpt: "Un extrait.",
};

describe("platform research findings endpoint", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.site.findUnique.mockResolvedValue({ id: "s1" });
    mockDb.researchFinding.count.mockResolvedValue(1);
    mockDb.researchFinding.findMany.mockResolvedValue([finding]);
    mockDb.researchSource.findMany.mockResolvedValue([source]);
  });

  it("refuses a request without the platform token", async () => {
    const response = await findings(request(), { params: Promise.resolve({ siteId: "s1" }) });
    expect(response.status).toBe(401);
    expect(mockDb.researchFinding.findMany).not.toHaveBeenCalled();
  });

  it("refuses a wrong token", async () => {
    const response = await findings(request("nope"), { params: Promise.resolve({ siteId: "s1" }) });
    expect(response.status).toBe(401);
  });

  it("404s a site that does not exist", async () => {
    mockDb.site.findUnique.mockResolvedValue(null);
    const response = await findings(request("platform-secret"), { params: Promise.resolve({ siteId: "s1" }) });
    expect(response.status).toBe(404);
  });

  it("maps the stored finding and its sources, newest first", async () => {
    const response = await findings(request("platform-secret"), { params: Promise.resolve({ siteId: "s1" }) });
    const body = (await response.json()) as {
      total: number;
      items: Array<Record<string, unknown> & { sources: unknown[] }>;
      nextCursor: string | null;
    };
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body.total).toBe(1);
    expect(body.nextCursor).toBeNull();
    expect(body.items[0]).toMatchObject({
      id: "f1",
      runId: "run-1",
      type: "CONCERN",
      theme: "Entretien",
      primaryQuery: "entretien lampe",
      confidence: 70,
      sentiment: "neutral",
      urgency: "medium",
      suggestedActionKind: "article",
      createdAt: "2026-12-01T00:00:00.000Z",
    });
    expect(body.items[0].sources).toEqual([
      { provider: "reddit_serp", url: "https://forum.example/thread", title: "Thread", excerpt: "Un extrait." },
    ]);
    // The scope is the site's runs, not the project.
    expect(mockDb.researchFinding.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ run: { siteId: "s1" } }) }),
    );
  });

  it("returns a null field as null when the finding has no value", async () => {
    mockDb.researchFinding.findMany.mockResolvedValue([
      { ...finding, primaryQuery: null, sentiment: null, urgency: null, suggestedActionKind: null, evidenceSourceIds: null },
    ]);
    const response = await findings(request("platform-secret"), { params: Promise.resolve({ siteId: "s1" }) });
    const body = (await response.json()) as { items: Array<Record<string, unknown>> };
    expect(body.items[0].primaryQuery).toBeNull();
    expect(body.items[0].sentiment).toBeNull();
    expect(body.items[0].suggestedActionKind).toBeNull();
    expect(body.items[0].sources).toEqual([]);
  });

  it("pages newest-first with the cursor it issued", async () => {
    const older = { ...finding, id: "f0", createdAt: new Date("2026-11-01T00:00:00.000Z") };
    mockDb.researchFinding.findMany.mockResolvedValueOnce([finding, older]);
    const first = await findings(request("platform-secret", "?limit=1"), { params: Promise.resolve({ siteId: "s1" }) });
    const firstBody = (await first.json()) as { nextCursor: string | null; items: Array<{ id: string }> };
    expect(firstBody.items.map((item) => item.id)).toEqual(["f1"]);
    expect(firstBody.nextCursor).toBe("2026-12-01T00:00:00.000Z|f1");
    // One more row than the limit was read, so "more exist" is known.
    expect(mockDb.researchFinding.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 2 }));

    mockDb.researchFinding.findMany.mockResolvedValueOnce([older]);
    const second = await findings(request("platform-secret", `?limit=1&cursor=${encodeURIComponent(firstBody.nextCursor!)}`), {
      params: Promise.resolve({ siteId: "s1" }),
    });
    const secondBody = (await second.json()) as { items: Array<{ id: string }> };
    expect(secondBody.items.map((item) => item.id)).toEqual(["f0"]);
    // The cursor narrows with a tie-break on id, so equal timestamps cannot repeat a row.
    const secondWhere = mockDb.researchFinding.findMany.mock.calls.at(-1)?.[0]?.where as { OR?: unknown[] };
    expect(secondWhere.OR).toHaveLength(2);
  });

  it("rejects a cursor it did not issue", async () => {
    const response = await findings(request("platform-secret", "?cursor=garbage"), { params: Promise.resolve({ siteId: "s1" }) });
    expect(response.status).toBe(400);
  });

  it("filters by type and rejects a type outside the enum", async () => {
    const bad = await findings(request("platform-secret", "?type=NONSENSE"), { params: Promise.resolve({ siteId: "s1" }) });
    expect(bad.status).toBe(400);

    await findings(request("platform-secret", "?type=CONCERN"), { params: Promise.resolve({ siteId: "s1" }) });
    expect(mockDb.researchFinding.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ type: "CONCERN" }) }),
    );
    // `total` is the whole count for the filter, not the page.
    expect(mockDb.researchFinding.count).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ type: "CONCERN" }) }),
    );
  });

  it("caps the page at 100 rows and reports more with a cursor", async () => {
    const rows = Array.from({ length: 101 }, (_, index) => ({
      ...finding,
      id: `f${index}`,
      createdAt: new Date(Date.UTC(2026, 11, 1) - index * 1000),
    }));
    mockDb.researchFinding.findMany.mockResolvedValue(rows);
    mockDb.researchFinding.count.mockResolvedValue(500);
    const response = await findings(request("platform-secret", "?limit=1000"), { params: Promise.resolve({ siteId: "s1" }) });
    const body = (await response.json()) as { total: number; items: unknown[]; nextCursor: string | null };
    expect(body.items).toHaveLength(100);
    expect(body.total).toBe(500);
    expect(body.nextCursor).toBe(`${rows[99].createdAt.toISOString()}|f99`);
  });
});

afterAll(() => {
  process.env.PLATFORM_INTERNAL_TOKEN = original;
});
