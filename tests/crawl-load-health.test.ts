import { expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { computeHealthScore } from "@/lib/crawler/health";
import { loadCrawlHealth } from "@/lib/crawler/load-health";
import { readHealthIssues, RAW_ISSUE_BATCH } from "@/lib/crawler/issue-pages";
import { REMEDIATION } from "@/lib/crawler/remediation";

const { findIssues } = vi.hoisted(() => ({
  findIssues: vi.fn<(args?: Prisma.CrawlIssueFindManyArgs) => Promise<unknown[]>>(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    site: { findUnique: vi.fn() },
    crawl: { findFirst: vi.fn() },
    crawlIssue: { findMany: findIssues },
    auditPage: { groupBy: vi.fn(), findMany: vi.fn() },
  },
}));

it("reads and compacts every legacy issue in bounded id pages, preserving health and coverage", async () => {
  // Each large legacy row contains more than 154k chars; put its anchor last
  // in id order to verify that followers do not depend on having read it.
  const large = Array.from({ length: 1100 }, (_, i) =>
    `https://example.test/${"p".repeat(120)}-${String(i).padStart(4, "0")}`);
  const small = ["https://example.test/first", "https://example.test/second"];
  const single = "https://example.test/multiple-tags";
  const blocked = "https://example.test/rate-limited";
  const multipleTags = { titleCount: 2, titles: ["One", "Two"] };
  const unrelated = { kind: "link_evidence", title: "Not cross-page metadata", statusCode: 404, urls: small };
  const summary = { kind: "crawl_summary", sitemapUrls: 1234, missingFromSitemap: 5, rateLimited: [blocked] };
  const legacy = (type: "DUPLICATE_TITLE" | "DUPLICATE_DESCRIPTION", urls: string[], value: string) =>
    urls.slice().reverse().map((url) => ({
      url,
      type,
      severity: type === "DUPLICATE_TITLE" ? "WARNING" as const : "INFO" as const,
      message: type === "DUPLICATE_TITLE"
        ? `Duplicate title shared by ${urls.length} pages`
        : `Duplicate meta description on ${urls.length} pages`,
      details: {
        [type === "DUPLICATE_TITLE" ? "title" : "description"]: value,
        urls,
        howToFix: REMEDIATION[type].howToFix,
      },
    }));
  const rows = [
    ...legacy("DUPLICATE_TITLE", large, "Même titre"),
    ...legacy("DUPLICATE_DESCRIPTION", large, "Même description"),
    ...legacy("DUPLICATE_TITLE", small, "Another title"),
    { url: single, type: "DUPLICATE_TITLE", severity: "WARNING", message: "2 <title> tags on this page", details: multipleTags },
    { url: blocked, type: "BROKEN_LINK", severity: "CRITICAL", message: "Rate limited", details: { statusCode: 429 } },
    { url: small[1], type: "BROKEN_LINK", severity: "CRITICAL", message: "Broken", details: unrelated },
    { url: small[1], type: "BROKEN_LINK", severity: "CRITICAL", message: "Another broken link", details: unrelated },
    { url: "https://example.test/", type: "MISSING_SCHEMA", severity: "INFO", message: "Summary", details: summary },
  ].map((row, index) => ({ ...row, id: `i${String(index).padStart(5, "0")}`, crawlId: "crawl" }));
  const pagesFound = rows.length;
  const legacyScore = computeHealthScore(rows, pagesFound);
  vi.mocked(db.site.findUnique).mockResolvedValue({ id: "site", domain: "example.test" } as never);
  vi.mocked(db.crawl.findFirst).mockResolvedValueOnce(null).mockResolvedValueOnce({
    id: "crawl", status: "COMPLETED", startedAt: null, finishedAt: null, pagesFound,
    issuesFound: rows.length, healthScore: legacyScore, maxPages: pagesFound,
  } as never);
  vi.mocked(db.auditPage.groupBy).mockResolvedValue([
    { statusCode: 429, _count: { _all: 1 } },
    { statusCode: 200, _count: { _all: pagesFound - 1 } },
  ] as never);
  vi.mocked(db.auditPage.findMany).mockResolvedValue([]);

  const readIds: string[] = [];
  findIssues.mockImplementation(async (args) => {
    expect(args?.where?.crawlId).toBe("crawl");
    expect(args?.orderBy).toEqual({ id: "asc" });
    expect(args?.select?.id).toBe(true);
    expect(args?.take).toBeGreaterThan(0);
    expect(args?.take).toBeLessThanOrEqual(32);
    expect(args?.skip).toBeUndefined();
    const after = readIds.at(-1);
    expect(args?.where?.id).toEqual(after ? { gt: after } : undefined);
    const start = readIds.length;
    const batch = rows.slice(start, start + args!.take!);
    readIds.push(...batch.map((row) => row.id));
    // Prisma deserializes each repeated array independently; clone arrays but
    // reuse the fixture strings so the test need not allocate gigabytes.
    return batch.map((row) => ({
      ...row,
      details: "urls" in row.details ? { ...row.details, urls: [...row.details.urls] } : row.details,
    }));
  });

  expect(JSON.stringify(rows[0].details).length).toBeGreaterThan(154_000);
  const brief = (await loadCrawlHealth("site"))!.brief;
  expect(findIssues.mock.calls.length).toBeGreaterThan(2);
  expect(readIds).toEqual(rows.map((row) => row.id));
  expect(brief.crawl.issuesFound).toBe(rows.length);
  expect(brief.score).toMatchObject({ stored: legacyScore, computed: legacyScore, reconciled: true });
  expect(brief.coverage).toEqual({
    byStatus: [{ statusCode: 200, count: pagesFound - 1 }, { statusCode: 429, count: 1 }],
    rateLimited: [blocked], sitemapUrls: 1234, missingFromSitemap: 5,
  });

  const titles = brief.fixes.find((group) => group.type === "DUPLICATE_TITLE")!;
  const descriptions = brief.fixes.find((group) => group.type === "DUPLICATE_DESCRIPTION")!;
  const broken = brief.fixes.find((group) => group.type === "BROKEN_LINK")!;
  expect(titles.occurrences).toBe(large.length + small.length + 1);
  expect(titles.pages.map((page) => page.url)).toEqual([...large.toReversed(), ...small.toReversed(), single]);
  expect(descriptions.occurrences).toBe(large.length);
  expect(descriptions.pages.map((page) => page.url)).toEqual(large.toReversed());
  expect(broken.occurrences).toBe(3);
  expect(broken.pages[0].details).toEqual(unrelated);
  expect(titles.pages.at(-1)?.details).toEqual(multipleTags);
  expect(descriptions.pages[0].message).toBe(`Duplicate meta description on ${large.length} pages`);
  expect(titles.pages.filter((page) => page.details?.urls).map((page) => page.details?.urls)).toEqual([large, small]);
  expect(descriptions.pages.filter((page) => page.details?.urls).map((page) => page.details?.urls)).toEqual([large]);
  expect(titles.pages[0].details).toEqual({ title: "Même titre", groupFirstUrl: large[0], groupSize: large.length });
  expect(descriptions.pages[0].details).toEqual({ description: "Même description", groupFirstUrl: large[0], groupSize: large.length });
  expect(Buffer.byteLength(JSON.stringify(brief))).toBeLessThan(2_000_000);
  expect(rows[0].details).toMatchObject({ urls: large });
});

it("refuses a repeated full page instead of reporting a partial or doubled score", async () => {
  const rows = Array.from({ length: RAW_ISSUE_BATCH }, (_, id) => ({
    id: String(id), url: `https://example.test/${id}`, type: "BROKEN_LINK", severity: "CRITICAL",
  }));
  findIssues.mockReset().mockResolvedValueOnce(rows).mockResolvedValueOnce(rows).mockResolvedValue([]);
  await expect(readHealthIssues(db, "crawl")).rejects.toThrow("pagination did not advance");
  expect(findIssues).toHaveBeenCalledTimes(2);
});
