import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GET as pages } from "@/app/api/internal/platform/sites/[siteId]/pages/route";

const original = process.env.PLATFORM_INTERNAL_TOKEN;
beforeEach(() => {
  process.env.PLATFORM_INTERNAL_TOKEN = "platform-secret";
});
afterEach(() => {
  if (original === undefined) delete process.env.PLATFORM_INTERNAL_TOKEN;
  else process.env.PLATFORM_INTERNAL_TOKEN = original;
});

const mockDb = vi.hoisted(() => ({
  site: { findUnique: vi.fn() },
  crawl: { findFirst: vi.fn() },
  auditPage: { findMany: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ db: mockDb }));

function request(token?: string, query = ""): Request {
  return new Request(`https://crawlseo.test/api/internal/platform/sites/site_1/pages${query}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

function call(token = "platform-secret", query = "") {
  return pages(request(token, query), { params: Promise.resolve({ siteId: "site_1" }) });
}

const site = {
  id: "site_1",
  domain: "costa.test",
  retiredAt: null,
  siteProfile: { language: "en" },
};

const crawl = {
  id: "crawl_1",
  status: "COMPLETED",
  startedAt: new Date("2026-12-01T10:00:00Z"),
  finishedAt: new Date("2026-12-01T10:20:00Z"),
  pagesFound: 3,
  issuesFound: 1,
  healthScore: 88,
};

function page(overrides: Record<string, unknown> = {}) {
  return {
    id: "page_1",
    url: "https://costa.test/diving",
    title: "Reef diving",
    statusCode: 200,
    wordCount: 420,
    contentHash: "a".repeat(64),
    contentText: "We run guided reef dives from the marina every morning.",
    ...overrides,
  };
}

describe("platform crawl pages endpoint", () => {
  it("refuses a request without the platform token", async () => {
    const response = await pages(request(), { params: Promise.resolve({ siteId: "site_1" }) });
    expect(response.status).toBe(401);
    expect(mockDb.site.findUnique).not.toHaveBeenCalled();
  });

  it("refuses a wrong token", async () => {
    const response = await call("nope");
    expect(response.status).toBe(401);
  });

  it("answers 404 for a site that does not exist", async () => {
    mockDb.site.findUnique.mockResolvedValue(null);
    const response = await call();
    expect(response.status).toBe(404);
    expect(mockDb.crawl.findFirst).not.toHaveBeenCalled();
  });

  it("serves an empty page set when the site has no completed crawl", async () => {
    mockDb.site.findUnique.mockResolvedValue(site);
    mockDb.crawl.findFirst.mockResolvedValue(null);
    const response = await call();
    const body = (await response.json()) as { crawl: null; pages: unknown[]; counts: { pages: number } };
    expect(response.status).toBe(200);
    expect(body.crawl).toBeNull();
    expect(body.pages).toEqual([]);
    expect(body.counts.pages).toBe(0);
    expect(mockDb.auditPage.findMany).not.toHaveBeenCalled();
  });

  it("projects the latest completed crawl and its text as crawl records", async () => {
    mockDb.site.findUnique.mockResolvedValue(site);
    mockDb.crawl.findFirst.mockResolvedValue(crawl);
    mockDb.auditPage.findMany.mockResolvedValue([page()]);
    const response = await call();
    const body = (await response.json()) as {
      language: string;
      crawl: { id: string; finishedAt: string; healthScore: number };
      pages: {
        pageId: string;
        fetchedAt: string;
        contentHash: string;
        contentHashBasis: string;
        excerpt: string;
        excerptTruncated: boolean;
      }[];
      nextCursor: string | null;
    };

    expect(response.status).toBe(200);
    expect(body.language).toBe("en");
    expect(body.crawl.id).toBe("crawl_1");
    expect(body.crawl.finishedAt).toBe("2026-12-01T10:20:00.000Z");
    expect(body.pages).toHaveLength(1);
    expect(body.pages[0]?.fetchedAt).toBe("2026-12-01T10:20:00.000Z");
    // The crawl's own digest is served as `sha256:…`, the shape a manifest pins.
    expect(body.pages[0]?.contentHash).toBe(`sha256:${"a".repeat(64)}`);
    expect(body.pages[0]?.contentHashBasis).toBe("fetched_body");
    expect(body.pages[0]?.excerpt).toContain("guided reef dives");
    expect(body.pages[0]?.excerptTruncated).toBe(false);
    expect(body.nextCursor).toBeNull();
  });

  it("hashes the stored text when the crawl recorded no body hash, and says so", async () => {
    mockDb.site.findUnique.mockResolvedValue(site);
    mockDb.crawl.findFirst.mockResolvedValue(crawl);
    mockDb.auditPage.findMany.mockResolvedValue([page({ contentHash: null })]);
    const body = (await (await call()).json()) as {
      pages: { contentHash: string; contentHashBasis: string }[];
    };
    expect(body.pages[0]?.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(body.pages[0]?.contentHash).not.toBe(`sha256:${"a".repeat(64)}`);
    expect(body.pages[0]?.contentHashBasis).toBe("stored_text");
  });

  it("drops pages with no text, because a record without a quote is not a passage", async () => {
    mockDb.site.findUnique.mockResolvedValue(site);
    mockDb.crawl.findFirst.mockResolvedValue(crawl);
    mockDb.auditPage.findMany.mockResolvedValue([
      page(),
      page({ id: "page_2", url: "https://costa.test/empty", contentText: "   " }),
    ]);
    const body = (await (await call()).json()) as { pages: { pageId: string }[] };
    expect(body.pages.map((item) => item.pageId)).toEqual(["page_1"]);
  });

  it("caps one excerpt without splitting a character", async () => {
    mockDb.site.findUnique.mockResolvedValue(site);
    mockDb.crawl.findFirst.mockResolvedValue(crawl);
    mockDb.auditPage.findMany.mockResolvedValue([
      page({ contentText: `${"a".repeat(1999)}🙂tail` }),
    ]);
    const body = (await (await call()).json()) as {
      pages: { excerpt: string; excerptTruncated: boolean }[];
    };
    expect(body.pages[0]?.excerpt.length).toBe(1999);
    expect(body.pages[0]?.excerptTruncated).toBe(true);
  });

  it("pages with the cursor it issued instead of re-reading the first page", async () => {
    mockDb.site.findUnique.mockResolvedValue(site);
    mockDb.crawl.findFirst.mockResolvedValue(crawl);
    mockDb.auditPage.findMany.mockResolvedValueOnce([page(), page({ id: "page_2" })]);

    const first = (await (await call("platform-secret", "?limit=1")).json()) as {
      nextCursor: string | null;
    };
    expect(first.nextCursor).toBe("page_1");

    mockDb.auditPage.findMany.mockResolvedValueOnce([page({ id: "page_2" })]);
    const second = (await (await call("platform-secret", "?limit=1&cursor=page_1")).json()) as {
      pages: { pageId: string }[];
      nextCursor: string | null;
    };
    expect(second.pages.map((item) => item.pageId)).toEqual(["page_2"]);
    expect(second.nextCursor).toBeNull();
    // The second read starts after the cursor; it never re-serves page 1.
    expect(mockDb.auditPage.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor: { id: "page_1" }, skip: 1 }),
    );
  });
});
