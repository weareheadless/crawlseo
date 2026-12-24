import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  userId: vi.fn(async () => "user-1"),
  siteFindFirst: vi.fn(),
  crawlFindFirst: vi.fn(),
  auditLinkFindMany: vi.fn(),
  cachedBacklinksReport: vi.fn(() => null),
  getLatestResearchReport: vi.fn(async () => null),
}));

vi.mock("@/lib/session-helper", () => ({ getUserIdFromCookies: mocks.userId }));
vi.mock("@/lib/dataforseo/research", () => ({
  cachedBacklinksReport: mocks.cachedBacklinksReport,
  getLatestResearchReport: mocks.getLatestResearchReport,
}));
vi.mock("@/lib/db", () => ({
  db: {
    site: { findFirst: mocks.siteFindFirst },
    crawl: { findFirst: mocks.crawlFindFirst },
    auditLink: { findMany: mocks.auditLinkFindMany },
  },
}));

import { GET } from "@/app/api/sites/[siteId]/backlinks/route";

const rows = Array.from({ length: 5 }, (_, index) => ({
  id: `link-${index}`,
  sourceUrl: `https://example.test/page-${index}`,
  targetUrl: `https://partner.test/target-${index}`,
  anchorText: index === 0 ? null : `Anchor ${index}`,
  isNofollow: index % 2 === 1,
}));

function call(query: string) {
  return GET(
    new Request(`https://crawlseo.test/api/sites/site-1/backlinks${query}`),
    { params: Promise.resolve({ siteId: "site-1" }) }
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.siteFindFirst.mockResolvedValue({
    userId: "user-1",
    projectId: null,
    domain: "example.test",
  });
  mocks.crawlFindFirst.mockResolvedValue({ id: "crawl-1" });
  mocks.auditLinkFindMany.mockImplementation(
    async ({ skip = 0, take = 50 }: { skip?: number; take?: number }) =>
      rows.slice(skip, skip + take).map(({ id: _id, ...row }) => row)
  );
});

describe("backlinks route crawl fallback pagination", () => {
  it("pages external crawl links in a stable order without dropping or repeating rows", async () => {
    const pages = await Promise.all(
      ["?limit=2&offset=0", "?limit=2&offset=2", "?limit=2&offset=4"].map(call)
    );
    const bodies = await Promise.all(
      pages.map(async (response) => {
        expect(response.status).toBe(200);
        return (await response.json()) as {
          source: string;
          backlinks: Array<{ targetUrl: string; dofollow: boolean; anchorText: string }>;
        };
      })
    );
    const combined = bodies.flatMap((body) => body.backlinks);
    expect(bodies.every((body) => body.source === "crawl")).toBe(true);
    expect(combined.map((link) => link.targetUrl)).toEqual(
      rows.map((row) => row.targetUrl)
    );
    expect(combined.map((link) => link.dofollow)).toEqual(
      rows.map((row) => !row.isNofollow)
    );
    expect(combined[0]?.anchorText).toBe("");
    expect(mocks.auditLinkFindMany).toHaveBeenNthCalledWith(1, {
      where: { crawlId: "crawl-1", isInternal: false },
      orderBy: { id: "asc" },
      take: 2,
      skip: 0,
      select: {
        sourceUrl: true,
        targetUrl: true,
        anchorText: true,
        isNofollow: true,
      },
    });
    expect(mocks.auditLinkFindMany).toHaveBeenNthCalledWith(2, {
      where: { crawlId: "crawl-1", isInternal: false },
      orderBy: { id: "asc" },
      take: 2,
      skip: 2,
      select: {
        sourceUrl: true,
        targetUrl: true,
        anchorText: true,
        isNofollow: true,
      },
    });
  });
});
