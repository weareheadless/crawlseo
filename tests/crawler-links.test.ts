import { describe, expect, it, vi } from "vitest";

import { pageIdentity } from "@/lib/opportunities/page-identity";
import {
  parseHtml,
  persistCrawlLinks,
  type LinkInfo,
} from "@/lib/crawler/engine";

function parse(html: string) {
  return parseHtml(
    "https://example.test/source",
    html,
    200,
    100,
    html.length,
    null,
    "https://example.test/",
  );
}

describe("crawler link storage", () => {
  it("dedupes within a page by (targetUrl, isNofollow) and keeps the first anchor text", () => {
    const page = parse(
      [
        '<a href="/a">First A</a>',
        '<a href="/a">Second A</a>',
        '<a href="/a" rel="nofollow">Nofollow A</a>',
        '<a href="/b" rel="nofollow">Nofollow B</a>',
        '<a href="/b" rel="nofollow">Nofollow B again</a>',
        '<a href="https://other.test/x">External</a>',
        '<a href="https://other.test/x">External again</a>',
      ].join("")
    );
    expect(
      page.links.map((link) => [
        link.targetUrl,
        link.isInternal,
        link.isNofollow,
        link.anchorText,
      ])
    ).toEqual([
      ["https://example.test/a", true, false, "First A"],
      ["https://example.test/a", true, true, "Nofollow A"],
      ["https://example.test/b", true, true, "Nofollow B"],
      ["https://other.test/x", false, false, "External"],
    ]);
    expect(page.internalOutlinks).toEqual([
      "https://example.test/a",
      "https://example.test/b",
    ]);
    expect(page.externalOutlinks).toEqual(["https://other.test/x"]);
  });

  it("decodes HTML entities in href before normalizing the URL", () => {
    const page = parse(
      '<a href="/es/contact?from=listing&amp;reference=abc">Contact</a>'
    );
    expect(page.links).toHaveLength(1);
    expect(page.links[0]?.targetUrl).toBe(
      "https://example.test/es/contact?from=listing&reference=abc"
    );
    expect(page.internalOutlinks).toEqual([
      "https://example.test/es/contact?from=listing&reference=abc",
    ]);
    expect(pageIdentity(page.links[0]!.targetUrl)).toBe(
      "/es/contact?from=listing&reference=abc"
    );
  });

  it("does not cap links on one page", () => {
    const count = 10_001;
    const html = Array.from(
      { length: count },
      (_, index) => `<a href="/page-${index}">Page ${index}</a>`
    ).join("");
    const page = parse(html);
    expect(page.links).toHaveLength(count);
    expect(page.links[count - 1]?.targetUrl).toBe("https://example.test/page-10000");
  });

  it("persists every link with no crawl-wide cap, in batches", async () => {
    const links: LinkInfo[] = Array.from({ length: 10_001 }, (_, index) => ({
      sourceUrl: `https://example.test/source-${index % 500}`,
      targetUrl: `https://example.test/target-${index}`,
      anchorText: `Link ${index}`,
      isInternal: true,
      isNofollow: index % 7 === 0,
      statusCode: null,
    }));
    const batches: Array<Array<Record<string, unknown>>> = [];
    const createMany = vi.fn(async ({ data }: { data: Array<Record<string, unknown>> }) => {
      batches.push(data);
      return { count: data.length };
    });
    await persistCrawlLinks(
      { auditLink: { createMany } } as never,
      "crawl-1",
      links,
      200
    );
    expect(createMany).toHaveBeenCalledTimes(51);
    expect(batches.reduce((sum, batch) => sum + batch.length, 0)).toBe(10_001);
    const stored = batches.flat();
    expect(stored[0]).toMatchObject({
      crawlId: "crawl-1",
      sourceUrl: "https://example.test/source-0",
      targetUrl: "https://example.test/target-0",
      anchorText: "Link 0",
      isInternal: true,
      isNofollow: true,
    });
    expect(stored[10_000]?.targetUrl).toBe("https://example.test/target-10000");
  });
});
