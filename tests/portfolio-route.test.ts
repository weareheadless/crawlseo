import { beforeEach, describe, expect, it, vi } from "vitest";

import { GET } from "@/app/api/internal/portfolio/route";

/**
 * The marketing site's live portfolio.
 *
 * This route went missing in production and the home page silently dropped its
 * entire "The work, measured" section: `getPortfolio()` answers `null` on any
 * non-200, and `StudioLive` renders nothing for a null portfolio, so a 404 read
 * exactly like a studio with nothing to show. The data was never lost — the
 * endpoint was.
 *
 * The failure was a deploy-lineage split, not a code bug: the route landed on a
 * feature branch that was never merged, and production was later rebuilt from a
 * different branch that had never had it. A test on the route cannot stop that,
 * but it does stop the route from being edited into a 404 or into leaking
 * traffic volume, and it names the caller's contract in one place.
 */

const original = process.env.HELLOADA_PROVISIONING_TOKEN;
beforeEach(() => {
  process.env.HELLOADA_PROVISIONING_TOKEN = "provisioning-secret";
});

const mockDb = vi.hoisted(() => ({
  site: { findFirst: vi.fn() },
  crawl: { findMany: vi.fn() },
  vitalsReport: { findMany: vi.fn() },
  analyticsSnapshot: { findFirst: vi.fn() },
  opportunity: { groupBy: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ db: mockDb }));

function request(token?: string, query = "?domains=example.com"): Request {
  return new Request(`https://crawlseo.test/crawlseo/api/internal/portfolio${query}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

const siteRow = {
  id: "site_1",
  domain: "example.com",
  projectId: "proj_1",
  createdAt: new Date("2026-07-23T00:00:00.000Z"),
};

function completedCrawl(healthScore: number, daysAgo: number) {
  return {
    id: `crawl_${healthScore}`,
    healthScore,
    finishedAt: new Date(Date.now() - daysAgo * 86_400_000),
    pagesFound: 12,
  };
}

describe("the public portfolio endpoint", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.site.findFirst.mockResolvedValue(siteRow);
    mockDb.crawl.findMany.mockResolvedValue([completedCrawl(80, 0), completedCrawl(70, 7)]);
    mockDb.vitalsReport.findMany.mockResolvedValue([
      { date: new Date("2026-12-01T00:00:00.000Z"), perfScore: 90 },
      { date: new Date("2026-12-02T00:00:00.000Z"), perfScore: 94 },
    ]);
    /* 56 days of flat then doubled sessions: growth compares the last 28 days
       with the 28 before them, so a two-day fixture has nothing to compare. */
    const daily = Array.from({ length: 56 }, (_, index) => ({
      date: new Date(Date.UTC(2026, 9, 1) + index * 86_400_000).toISOString().slice(0, 10),
      sessions: index < 28 ? 10 : 20,
    }));
    mockDb.analyticsSnapshot.findFirst.mockResolvedValue({
      capturedAt: new Date("2026-12-04T00:00:00.000Z"),
      data: { history: { daily } },
    });
    mockDb.opportunity.groupBy.mockResolvedValue([
      { status: "delivered", _count: { _all: 3 } },
      { status: "accepted", _count: { _all: 1 } },
    ]);
  });

  it("answers the declared sites with percentages and dated series", async () => {
    const response = await GET(request("provisioning-secret"));
    expect(response.status).toBe(200);

    const body = await response.json();
    expect(body.schemaVersion).toBe("1.0");
    expect(body.sites).toHaveLength(1);

    const [site] = body.sites;
    expect(site.domain).toBe("example.com");
    expect(site.state).toBe("live");
    expect(site.health.score).toBe(80);
    expect(site.health.previous).toBe(70);
    expect(site.health.series.map((point: { value: number }) => point.value)).toEqual([70, 80]);
    expect(site.speed.score).toBe(94);
    // One PageSpeed run per day here, but several pages on the same day must
    // average, not stack: the line has to be comparable across runs.
    expect(site.speed.series).toEqual([
      { date: "2026-12-01", value: 90 },
      { date: "2026-12-02", value: 94 },
    ]);
    expect(site.growth.changePct).not.toBeNull();
    expect(site.growth.windowDays).toBe(28);
    expect(site.opportunities).toEqual({ deliveredPct: 75, accepted: 4, delivered: 3 });
  });

  it("never puts traffic volume or page URLs in the payload", async () => {
    const response = await GET(request("provisioning-secret"));
    const body = await response.json();
    const serialised = JSON.stringify(body);

    // Sessions are the client's private number. Growth is an index because of
    // it, so the count itself must never appear.
    expect(serialised).not.toContain('"sessions"')
    expect(serialised).not.toContain("2026-11-02\",\"sessions\"");
    expect(serialised).not.toMatch(/"url"\s*:/);
    expect(serialised).not.toMatch(/"pages"\s*:/);
  });

  it("reports a site with no completed crawl as new, with no invented trend", async () => {
    mockDb.crawl.findMany.mockResolvedValue([]);
    mockDb.vitalsReport.findMany.mockResolvedValue([]);
    mockDb.analyticsSnapshot.findFirst.mockResolvedValue(null);
    // No project means no opportunities to count. Leaving the previous test's
    // rows in place would have measured the fixture, not the rule.
    mockDb.site.findFirst.mockResolvedValue({ ...siteRow, projectId: null });
    mockDb.opportunity.groupBy.mockResolvedValue([]);

    const response = await GET(request("provisioning-secret"));
    const [site] = (await response.json()).sites;

    expect(site.state).toBe("new");
    expect(site.health).toBeNull();
    expect(site.speed).toBeNull();
    expect(site.growth).toBeNull();
    expect(site.opportunities).toBeNull();
  });

  it("marks a domain with no site row as new rather than failing the whole read", async () => {
    mockDb.site.findFirst.mockResolvedValue(null);

    const response = await GET(request("provisioning-secret"));
    expect(response.status).toBe(200);
    const [site] = (await response.json()).sites;
    expect(site.state).toBe("new");
    expect(site.domain).toBe("example.com");
  });

  it("matches a site whose stored domain carries www", async () => {
    mockDb.site.findFirst.mockResolvedValue({ ...siteRow, domain: "www.example.com" });
    const response = await GET(request("provisioning-secret"));
    expect(response.status).toBe(200);
    // The lookup has to try both spellings, or a www site silently reads as new.
    const where = mockDb.site.findFirst.mock.calls[0][0].where.OR as Array<Record<string, unknown>>;
    expect(where).toHaveLength(2);
    expect(JSON.stringify(where)).toContain("www.example.com");
  });

  it("refuses a request without the provisioning token", async () => {
    expect((await GET(request())).status).toBe(401);
    expect((await GET(request("wrong"))).status).toBe(401);
    // And fails closed when the server has no token configured at all.
    delete process.env.HELLOADA_PROVISIONING_TOKEN;
    expect((await GET(request("provisioning-secret"))).status).toBe(401);
  });

  it("requires a domain list", async () => {
    expect((await GET(request("provisioning-secret", ""))).status).toBe(400);
    expect((await GET(request("provisioning-secret", "?domains=,,,"))).status).toBe(400);
  });
});
