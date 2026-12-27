import { describe, expect, it } from "vitest";

import {
  buildMonthlyReviewPack,
  citationAddressHint,
  citationIndex,
  citationLabels,
  finalizePack,
  readCitation,
  trendMonths,
  type PackDb,
} from "@/lib/reports/monthly-site-review-pack";
import { ATELIER_TAXONOMY } from "./fixtures/atelier-taxonomy";

const SITE_ID = "site-1";
const PROJECT_ID = "project-1";
const CUTOFF = new Date("2026-12-17T12:00:00.000Z");

const A = "https://example.com/blog/a";
const B = "https://example.com/blog/b";
const C = "https://example.com/blog/c";
const HOME = "https://example.com/";
const CONTACT = "https://example.com/contact";

type KeywordRow = {
  query: string;
  date: Date;
  clicks: number;
  impressions: number;
  position: number;
  page: string;
};

type PageRow = { url: string; date: Date; clicks: number; impressions: number; position: number };

/** A payload read loosely: these assertions poke at shapes the pack builds dynamically. */
// Stored payloads are read loosely in these fixtures: the shapes are built
// dynamically, and every field the test depends on is asserted by name.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

/**
 * Two November query rows for the same query prove the monthly totals sum the
 * daily rows (15 clicks is not two rows), and weighted position decides top10:
 * (5*100 + 8*50) / 150 = 6.
 */
const KEYWORD_ROWS: KeywordRow[] = [
  { query: "condos maya", date: new Date("2026-11-03T00:00:00Z"), clicks: 10, impressions: 100, position: 5, page: A },
  { query: "condos maya", date: new Date("2026-11-20T00:00:00Z"), clicks: 5, impressions: 50, position: 8, page: A },
  { query: "playa safety", date: new Date("2026-11-10T00:00:00Z"), clicks: 2, impressions: 40, position: 12, page: B },
  { query: "susi macdonald", date: new Date("2026-11-18T00:00:00Z"), clicks: 4, impressions: 80, position: 3, page: HOME },
  { query: "condos maya", date: new Date("2026-12-05T00:00:00Z"), clicks: 3, impressions: 20, position: 3, page: A },
];

/**
 * `A` earned 10 clicks in June and 2 in the last 90 days: a loser whose
 * baseline is a real window. `B` earned nothing before the current window: a
 * winner with no baseline window to name. `C` had impressions and no clicks on
 * both sides and must not appear as a mover at all.
 */
const PAGE_ROWS: PageRow[] = [
  { url: A, date: new Date("2026-06-01T00:00:00Z"), clicks: 10, impressions: 200, position: 4 },
  { url: A, date: new Date("2026-11-10T00:00:00Z"), clicks: 2, impressions: 30, position: 9 },
  { url: B, date: new Date("2026-11-15T00:00:00Z"), clicks: 5, impressions: 60, position: 6 },
  { url: C, date: new Date("2026-11-15T00:00:00Z"), clicks: 0, impressions: 25, position: 20 },
  { url: HOME, date: new Date("2026-11-15T00:00:00Z"), clicks: 4, impressions: 80, position: 3 },
  { url: CONTACT, date: new Date("2026-11-15T00:00:00Z"), clicks: 1, impressions: 5, position: 30 },
];

const D = "https://example.com/blog/d";
const E = "https://example.com/blog/e";

/**
 * Three crawls bracketing the cutoff. Between the first pair a page appears, a
 * page disappears and the template fingerprint moves (hreflang appears, robots
 * meta vanishes); between the second pair a URL starts redirecting and one
 * page's body changes. Nothing here is capped, so the URL sets are comparable.
 */
const CRAWLS = [
  { id: "crawl-nov", finishedAt: new Date("2026-11-15T05:00:00Z"), pagesFound: 5, maxPages: 500 },
  { id: "crawl-dec-01", finishedAt: new Date("2026-12-01T05:00:00Z"), pagesFound: 5, maxPages: 500 },
  { id: "crawl-dec-16", finishedAt: new Date("2026-12-16T05:00:00Z"), pagesFound: 6, maxPages: 500 },
];

type CrawlPageFixture = {
  crawlId: string;
  url: string;
  statusCode: number;
  redirectUrl: string | null;
  contentHash: string;
  hreflangTags: unknown;
  robotsMeta: string | null;
  description: string | null;
  canonical: string | null;
  indexable: boolean;
  h1Count: number;
  hasSchema: boolean;
  wordCount: number;
  byteSize: number;
  internalLinks: number;
  imageCount: number;
  imagesMissingAlt: number;
  responseTimeMs: number;
  title: string | null;
};

function crawlPage(
  crawlId: string,
  url: string,
  overrides: Partial<CrawlPageFixture> = {}
): CrawlPageFixture {
  return {
    crawlId,
    url,
    statusCode: 200,
    redirectUrl: null,
    contentHash: `hash ${url}`,
    hreflangTags: null,
    robotsMeta: "index,follow",
    description: `description ${url}`,
    canonical: url,
    indexable: true,
    h1Count: 1,
    hasSchema: false,
    wordCount: 400,
    byteSize: 80_000,
    internalLinks: 30,
    imageCount: 4,
    imagesMissingAlt: 0,
    responseTimeMs: 120,
    title: `title ${url}`,
    ...overrides,
  };
}

const CRAWL_PAGES: CrawlPageFixture[] = [
  // 2026-11-15: the old template, no hreflang, robots meta on every page.
  crawlPage("crawl-nov", A),
  crawlPage("crawl-nov", B),
  crawlPage("crawl-nov", C),
  crawlPage("crawl-nov", HOME),
  crawlPage("crawl-nov", CONTACT),
  // 2026-12-01: C gone, D new, hreflang on every page, robots meta gone.
  crawlPage("crawl-dec-01", A, { hreflangTags: [{ hreflang: "en", href: A }], robotsMeta: null }),
  crawlPage("crawl-dec-01", B, { hreflangTags: [{ hreflang: "en", href: B }], robotsMeta: null }),
  crawlPage("crawl-dec-01", HOME, { hreflangTags: [{ hreflang: "en", href: HOME }], robotsMeta: null }),
  crawlPage("crawl-dec-01", CONTACT, { hreflangTags: [{ hreflang: "en", href: CONTACT }], robotsMeta: null }),
  crawlPage("crawl-dec-01", D, {
    hreflangTags: [{ hreflang: "en", href: D }],
    robotsMeta: null,
    contentHash: "hash d first",
  }),
  // 2026-12-16: A starts redirecting, D's body changed, E is new.
  crawlPage("crawl-dec-16", A, {
    statusCode: 301,
    redirectUrl: D,
    hreflangTags: [{ hreflang: "en", href: A }],
    robotsMeta: null,
  }),
  crawlPage("crawl-dec-16", B, { hreflangTags: [{ hreflang: "en", href: B }], robotsMeta: null }),
  crawlPage("crawl-dec-16", HOME, { hreflangTags: [{ hreflang: "en", href: HOME }], robotsMeta: null }),
  crawlPage("crawl-dec-16", CONTACT, { hreflangTags: [{ hreflang: "en", href: CONTACT }], robotsMeta: null }),
  crawlPage("crawl-dec-16", D, {
    hreflangTags: [{ hreflang: "en", href: D }],
    robotsMeta: null,
    contentHash: "hash d second",
  }),
  crawlPage("crawl-dec-16", E, {
    hreflangTags: [{ hreflang: "en", href: E }],
    robotsMeta: null,
    contentHash: "hash e first",
  }),
];

function inRange(date: Date, where: unknown): boolean {
  const range = (where as { date?: { gte?: Date; lte?: Date } } | undefined)?.date;
  if (!range) return true;
  if (range.gte && date < range.gte) return false;
  if (range.lte && date > range.lte) return false;
  return true;
}

function makeDb(): PackDb {
  return {
    site: {
      findUnique: async () => ({
        id: SITE_ID,
        domain: "example.com",
        projectId: PROJECT_ID,
        gscProperty: "https://example.com/",
      }),
    },
    siteProfile: {
      // One real topic keeps the taxonomy loadable; its page-type rules are the
      // only thing this test cares about.
      findUnique: async () => ({
        constraints: {
          topicTaxonomy: {
            version: 1,
            proposedBy: "ai",
            model: "test-model",
            generatedAt: "2026-12-01T00:00:00.000Z",
            topics: ATELIER_TAXONOMY.slice(0, 1),
            pageTypeRules: [{ type: "blog", pattern: "/blog" }],
            excludePaths: [],
            newsQueries: [],
            summary: null,
          },
        },
      }),
    },
    keyword: {
      findMany: async (args) => {
        const where = (args as { where?: unknown }).where;
        return KEYWORD_ROWS.filter((row) => inRange(row.date, where));
      },
    },
    page: {
      findMany: async (args) => {
        const where = (args as { where?: unknown }).where;
        return PAGE_ROWS.filter((row) => inRange(row.date, where));
      },
    },
    crawl: {
      findFirst: async () => ({ id: "crawl-1", finishedAt: new Date("2026-12-16T05:00:00Z"), pagesFound: 5 }),
      findMany: async () => CRAWLS,
    },
    auditPage: {
      findMany: async (args) => {
        const where = (args as { where?: { url?: { in?: string[] }; crawlId?: { in?: string[] } } }).where;
        if (where?.crawlId?.in) {
          return CRAWL_PAGES.filter((page) => where.crawlId!.in!.includes(page.crawlId));
        }
        const urls = where?.url?.in ?? [];
        const text: Record<string, string> = {
          [A]: "x".repeat(6_000),
          [B]: "b text",
          [C]: "c text",
          [HOME]: "home text",
          [CONTACT]: "contact text",
        };
        return urls
          .filter((url) => url in text)
          .map((url) => ({
            url,
            title: `title ${url}`,
            h1s: [`h1 ${url}`],
            wordCount: 400,
            contentText: text[url],
            contentHash: `hash ${url}`,
          }));
      },
    },
    evidenceRecord: {
      findMany: async () => [
        {
          id: "obs-1",
          observedAt: new Date("2026-12-10T00:00:00Z"),
          dimensions: { question: "is puerto aventuras safe", surface: "google_ai_overview" },
          metrics: {},
          rawResponse: {
            payload: {
              brandPresent: true,
              citations: [A],
              answerText: "Susi Macdonald writes about Puerto Aventuras safety.",
              referencedDomains: ["example.com"],
            },
          },
        },
        {
          id: "obs-2",
          observedAt: new Date("2026-12-11T00:00:00Z"),
          dimensions: { question: "condos under 200k" },
          metrics: {},
          rawResponse: { payload: { answerText: "No brand named.", citations: [] } },
        },
      ],
    },
  };
}

async function buildPack(overrides: Partial<Parameters<typeof buildMonthlyReviewPack>[0]> = {}) {
  return buildMonthlyReviewPack({
    projectId: PROJECT_ID,
    siteId: SITE_ID,
    cutoff: CUTOFF,
    db: makeDb(),
    // The pack reads Search Console live by default; a test is not allowed to
    // reach the network, so it names the stored rows explicitly.
    gsc: { source: "stored" },
    ga4: {
      keyEventPages: async () => [
        { pagePath: "/blog/a", eventName: "generate_lead", keyEvents: 3, eventCount: 3 },
        { pagePath: "/contact", eventName: "generate_lead", keyEvents: 2, eventCount: 2 },
      ],
      channelSources: async () =>
        Array.from({ length: 13 }, (_, index) => ({
          channel: "Organic Search",
          source: index === 0 ? "chatgpt.com" : `source-${index}`,
          sessions: 10,
          users: 8,
        })),
    },
    ...overrides,
  });
}

describe("trendMonths", () => {
  it("ends at the cutoff month and walks back exactly the requested count", () => {
    const months = trendMonths(CUTOFF, 16);
    expect(months).toHaveLength(16);
    expect(months[months.length - 1]).toBe("2026-12");
    expect(months[0]).toBe("2025-09");
  });

  it("crosses a year boundary without skipping a month", () => {
    expect(trendMonths(new Date("2026-01-15T00:00:00Z"), 4)).toEqual(["2025-10", "2025-11", "2025-12", "2026-01"]);
  });
});

describe("citationIndex and readCitation", () => {
  it("indexes numbers, short strings and booleans by dotted path and ignores the rest", () => {
    const index = citationIndex({
      a: 1,
      b: { c: "path", d: [2, 3] },
      long: "y".repeat(200),
      flag: true,
      absent: false,
      missing: null,
      infinite: Number.POSITIVE_INFINITY,
    });
    expect(index["a"]).toBe(1);
    expect(index["b.c"]).toBe("path");
    expect(index["b.d.0"]).toBe(2);
    expect(index["b.d.1"]).toBe(3);
    expect(index["flag"]).toBe(true);
    expect(index["absent"]).toBe(false);
    expect(readCitation(index, "flag")).toBe(true);
    expect(readCitation(index, "absent")).toBe(false);
    expect("long" in index).toBe(false);
    expect("missing" in index).toBe(false);
    expect("infinite" in index).toBe(false);
  });

  it("resolves a canonical mover URL when the stored label carries escaped UTM query parameters", () => {
    const rows = [
      { path: "/a", url: "https://example.com/a?utm_source=one", clicks: 2 },
      { path: "/a", url: "https://example.com/a?utm_source=two", clicks: 3 },
      { path: "/b", url: "https://example.com/b?utm_source=google&amp;utm_medium=wix", clicks: 1 },
      { path: "/c", url: "https://example.com/c", clicks: 7 },
    ];
    const index = citationIndex({ movers: { losers: rows } });
    expect(citationLabels({ movers: { losers: rows } })).toEqual({ "movers.losers": "url" });
    expect(readCitation(index, "movers.losers[url=https://example.com/b].clicks")).toBe(1);
    // A query re-typed without the stored HTML escaping is the same page too.
    expect(
      readCitation(index, "movers.losers[url=https://example.com/b?utm_source=google&utm_medium=wix].clicks")
    ).toBe(1);
    // An exact stored address still wins over the canonical fallback.
    expect(readCitation(index, "movers.losers[url=https://example.com/a?utm_source=one].clicks")).toBe(2);
    expect(readCitation(index, "movers.losers[url=https://example.com/c].clicks")).toBe(7);
    expect(readCitation(index, "movers.losers[url=https://example.com/missing].clicks")).toBeUndefined();
  });

  it("does not guess between rows that share a canonical URL", () => {
    const rows = [
      { path: "/a", url: "https://example.com/a?utm_source=one", clicks: 2 },
      { path: "/a", url: "https://example.com/a?utm_source=two", clicks: 3 },
    ];
    const index = citationIndex({ movers: { losers: rows } });
    expect(readCitation(index, "movers.losers[url=https://example.com/a?utm_source=one].clicks")).toBe(2);
    expect(readCitation(index, "movers.losers[url=https://example.com/a].clicks")).toBeUndefined();
  });

  it("distinguishes a missing path from a falsey value", () => {
    const index = citationIndex({ zero: 0, empty: "" });
    expect(readCitation(index, "zero")).toBe(0);
    expect(readCitation(index, "empty")).toBe("");
    expect(readCitation(index, "nope")).toBeUndefined();
    expect(readCitation(index, "constructor")).toBeUndefined();
  });

  it("falls back to url when two rows share a path, and publishes that choice", () => {
    const first = { path: "/a", url: "https://example.com/a", clicks: 1 };
    const second = { path: "/a", url: "https://example.com/a?page=2", clicks: 2 };
    const pack = { movers: { losers: [first, second] } };
    const index = citationIndex(pack);
    expect(readCitation(index, "movers.losers[url=https://example.com/a].clicks")).toBe(1);
    expect(readCitation(index, "movers.losers[url=https://example.com/a?page=2].clicks")).toBe(2);
    // The path is no longer unique, so it cannot name the row any more.
    expect(readCitation(index, "movers.losers[path=/a].clicks")).toBeUndefined();
    expect(citationLabels(pack)).toEqual({ "movers.losers": "url" });
  });

  it("names with the fixed preference, not whichever key happens to be unique", () => {
    // `url` sorts first in the object here, and still `path` is the name: a
    // reviewer copying an address should not have to guess per list.
    const rows = [{ url: "https://example.com/a", path: "/a", clicks: 1 }];
    expect(citationLabels({ movers: { losers: rows } })).toEqual({ "movers.losers": "path" });
  });

  it("addresses a row of an unnamed array by a field whose value picks out the value cited", () => {
    // Demand trends arrive from several providers: `query` repeats across them
    // and `product` differs, so no single field names the array. A value both
    // providers agree on is still citable through the query that identifies it.
    const rows = [
      { query: "freediving record", product: "keyword_suggestions", recentVolume: 3600 },
      { query: "freediving record", product: "keyword_related", recentVolume: 3600 },
      { query: "freediving course near me", product: "keyword_suggestions", recentVolume: 480 },
    ];
    const pack = { market_evidence: { demand_trends: { rising: rows } } };
    const index = citationIndex(pack);
    expect(citationLabels(pack)).toEqual({});
    expect(readCitation(index, "market_evidence.demand_trends.rising[query=freediving record].recentVolume")).toBe(3600);
    expect(readCitation(index, "market_evidence.demand_trends.rising[query=freediving course near me].recentVolume")).toBe(
      480,
    );
    // The providers disagree on `product`, so the shared query cannot address it.
    expect(readCitation(index, "market_evidence.demand_trends.rising[query=freediving record].product")).toBeUndefined();
    // The positional address is still what it always was.
    expect(readCitation(index, "market_evidence.demand_trends.rising.1.product")).toBe("keyword_related");
  });

  it("points an unnamed array's failed address at the rows that carry it", () => {
    const rows = [
      { query: "freediving record", product: "keyword_suggestions", recentVolume: 3600 },
      { query: "freediving record", product: "keyword_related", recentVolume: 3600 },
    ];
    const pack = { market_evidence: { demand_trends: { rising: rows } } };
    const index = citationIndex(pack);
    // `product` is not agreed between the two providers, so the alias cannot
    // carry it; the repair message says where the row actually is.
    expect(
      citationAddressHint("market_evidence.demand_trends.rising[query=freediving record].product", index, {})
    ).toBe(
      "this pack names no rows of market_evidence.demand_trends.rising (the `query` value repeats), " +
        "so cite the row by position: `market_evidence.demand_trends.rising.0.product`, " +
        "`market_evidence.demand_trends.rising.1.product`",
    );
    // A label no row carries names nothing to point at.
    expect(citationAddressHint("market_evidence.demand_trends.rising[query=missing].product", index, {})).toBeNull();
  });

  it("attaches citations and labels without indexing either", () => {
    const pack = finalizePack({ movers: { losers: [{ path: "/a", clicks: 4 }] } });
    expect(readCitation(pack.citations, "movers.losers[path=/a].clicks")).toBe(4);
    expect(pack.citation_labels).toEqual({ "movers.losers": "path" });
    expect(readCitation(pack.citations, "citation_labels")).toBeUndefined();
    expect(readCitation(pack.citations, "citations")).toBeUndefined();
  });
});

describe("buildMonthlyReviewPack", () => {
  it("takes clicks and impressions from page rows and top-10 counts from query rows", async () => {
    const pack = await buildPack();
    const november = pack.trends.site.find((month) => month.month === "2026-11");
    const december = pack.trends.site.find((month) => month.month === "2026-12");
    // Page rows for November sum to 12 clicks / 200 impressions (A 2, B 5, C 0,
    // home 4, contact 1). The query rows for the same month sum to 21 clicks:
    // query rows drop anonymized queries, so they are not a site total and must
    // not be used as one. December has query rows and no page rows.
    expect(november).toEqual({ month: "2026-11", clicks: 12, impressions: 200, top10_queries: 2 });
    expect(december).toEqual({ month: "2026-12", clicks: 0, impressions: 0, top10_queries: 1 });
  });

  it("builds segments from the model's page-type rules and counts the rest as unassigned", async () => {
    const pack = await buildPack();
    const blog = pack.trends.segments.find((segment) => segment.segment === "blog");
    const home = pack.trends.segments.find((segment) => segment.segment === "home");
    const other = pack.trends.segments.find((segment) => segment.segment === "other");
    expect(blog).toBeDefined();
    // Three blog pages; two produced clicks (A: 2 in November, B: 5).
    expect(blog!.assigned_pages).toBe(3);
    expect(blog!.pages_with_clicks).toBe(2);
    expect(blog!.months.find((month) => month.month === "2026-11")!.clicks).toBe(7);
    expect(home!.assigned_pages).toBe(1);
    expect(other!.assigned_pages).toBe(1);
    expect(pack.trends.unassigned.pages).toBe(1);
    expect(pack.trends.unassigned.share_of_pages).toBe(0.25);
    expect(pack.trends.unassigned.rules_stored).toBe(1);
  });

  it("sums each leading path segment as a fact the analyst can cite", async () => {
    const pack = await buildPack();
    const blog = pack.trends.path_groups.find((group) => group.group === "/blog")!;
    const root = pack.trends.path_groups.find((group) => group.group === "/")!;
    const contact = pack.trends.path_groups.find((group) => group.group === "/contact")!;
    expect(blog.pages).toBe(3);
    expect(blog.pages_with_clicks).toBe(2);
    // `/` and `/contact` are their own one-page groups, not a guess about type.
    expect(root.pages).toBe(1);
    expect(contact.pages).toBe(1);
    expect(blog.months.find((month) => month.month === "2026-11")!.clicks).toBe(7);
    // Ordered by clicks over the window, so the biggest section comes first.
    expect(pack.trends.path_groups[0]!.group).toBe("/blog");
  });

  it("reports the month a core update rolled out in, and nothing in a month it did not", async () => {
    const pack = await buildPack();
    const months = pack.trends.google_updates.map((entry) => entry.month);
    expect(months).toContain("2026-11");
    expect(months).not.toContain("2026-12");
    const november = pack.trends.google_updates.find((entry) => entry.month === "2026-11")!;
    expect(november.updates.map((update) => update.name)).toContain("November 2026 core update");
  });

  it("compares each page's last 90 days with its best earlier 90 days, and says when there is none", async () => {
    const pack = await buildPack();
    const loser = pack.movers.losers.find((mover) => mover.url === A)!;
    expect(loser.baseline_clicks).toBe(10);
    expect(loser.current_clicks).toBe(2);
    expect(loser.delta_clicks).toBe(-8);
    expect(loser.baseline_window).not.toBeNull();
    expect(loser.current_window).toEqual({ start: "2026-09-19", end: "2026-12-17" });

    const winner = pack.movers.winners.find((mover) => mover.url === B)!;
    expect(winner.baseline_clicks).toBe(0);
    expect(winner.current_clicks).toBe(5);
    // No earlier clicks means no window to name; the pack must not invent one.
    expect(winner.baseline_window).toBeNull();
    expect(winner.top_queries_then).toEqual([]);

    expect(pack.movers.losers.map((mover) => mover.url)).not.toContain(C);
    expect(pack.movers.winners.map((mover) => mover.url)).not.toContain(C);
  });

  it("reports concentration and names the pages Google showed but nobody clicked", async () => {
    const pack = await buildPack();
    expect(pack.concentration.total_clicks).toBe(22);
    expect(pack.concentration.top10_share_of_clicks).toBe(1);
    expect(pack.concentration.pages_with_impressions).toBe(5);
    expect(pack.concentration.pages_without_clicks).toBe(1);
    // The count alone is not an archive decision; the page has to be named.
    expect(pack.concentration.zero_click_pages).toEqual([
      { url: C, path: "/blog/c", segment: "blog", impressions: 25 },
    ]);
  });

  it("reads the whole trend from the injected live slice and says so", async () => {
    const pack = await buildPack({
      gsc: {
        source: "live",
        pageRows: async () => [
          { url: A, date: new Date("2026-03-04T00:00:00Z"), clicks: 40, impressions: 400, position: 5 },
          { url: A, date: new Date("2026-11-04T00:00:00Z"), clicks: 2, impressions: 20, position: 12 },
        ],
        queryRows: async () => [
          { query: "condos maya", page: A, date: new Date("2026-03-04T00:00:00Z"), clicks: 40, impressions: 400, position: 4 },
        ],
      },
    });
    expect(pack.coverage.gsc_source).toBe("live");
    expect(pack.coverage.gsc_error).toBeNull();
    expect(pack.coverage.gsc_first_day).toBe("2026-03-04");
    // A month only the live read has is reachable, which stored rows could not do.
    expect(pack.trends.site.find((month) => month.month === "2026-03")).toEqual({
      month: "2026-03",
      clicks: 40,
      impressions: 400,
      top10_queries: 1,
    });
    expect(pack.trends.site.find((month) => month.month === "2026-11")!.clicks).toBe(2);
  });

  it("falls back to the stored rows and reports the error when the live read fails", async () => {
    const pack = await buildPack({
      gsc: {
        source: "live",
        pageRows: async () => {
          throw new Error("Search Console is not connected for this project");
        },
        queryRows: async () => [],
      },
    });
    expect(pack.coverage.gsc_source).toBe("stored");
    expect(pack.coverage.gsc_error).toContain("not connected");
    // The fallback is the same stored data the offline path uses, not an empty pack.
    expect(pack.trends.site.find((month) => month.month === "2026-11")!.clicks).toBe(12);
  });

  it("carries the monthly history of every inventory page", async () => {
    const pack = await buildPack();
    const a = pack.pages.inventory.find((page) => page.url === A)!;
    expect(a.segment).toBe("blog");
    expect(a.months.find((month) => month.month === "2026-06")!.clicks).toBe(10);
    expect(a.months.find((month) => month.month === "2026-11")!.clicks).toBe(2);
  });

  it("reads GA4 lead pages and AI referrers from the injected slice", async () => {
    const pack = await buildPack();
    const ga4 = pack.ga4 as {
      status: string;
      key_events_total: number;
      lead_pages: Array<{ page: string; key_events: number }>;
      ai_referrers: Array<{ source: string }>;
      channels: unknown[];
    };
    expect(ga4.status).toBe("ready");
    expect(ga4.key_events_total).toBe(5);
    expect(ga4.lead_pages[0]).toMatchObject({ page: "/blog/a", key_events: 3 });
    expect(ga4.ai_referrers.map((row) => row.source)).toEqual(["chatgpt.com"]);
    expect(ga4.channels).toHaveLength(12);
  });

  it("summarises AEO observations and says when the brand was not named", async () => {
    const pack = await buildPack();
    expect(pack.aeo.observations).toBe(2);
    expect(pack.aeo.questions).toBe(2);
    expect(pack.aeo.brand_named_count).toBe(1);
    expect(pack.aeo.cited_count).toBe(1);
    expect(pack.aeo.note).toContain("brand_present");
  });

  it("attaches stored page text and records every list it shortened", async () => {
    const pack = await buildPack();
    const textPage = pack.page_text.pages.find((page) => page.url === A)!;
    expect(textPage.status).toBe("stored");
    expect(textPage.text).toHaveLength(3_500);
    expect(pack.page_text.crawl_id).toBe("crawl-1");

    // One channel list over the kept limit, one page text over the character
    // limit: both must be named, with the amount that was left out.
    expect(pack.truncations).toEqual([
      { what: "ga4.channels", kept: 12, dropped: 1 },
      { what: "page_text:/blog/a", kept: 3_500, dropped: 2_500 },
    ]);
  });

  it("looks up stored page text by shared page identity and keeps only 2xx copies", async () => {
    const frenchUrl = "https://example.com/fr/actualités";
    const encodedUrl = "https://example.com/fr/actualit%C3%A9s";
    const db = makeDb();
    const pack = await buildPack({
      db: {
        ...db,
        page: {
          findMany: async (args) => [
            { url: frenchUrl, date: new Date("2026-11-10T00:00:00Z"), clicks: 7, impressions: 70, position: 4 },
          ].filter((row) => inRange(row.date, (args as { where?: unknown }).where)),
        },
        keyword: { findMany: async () => [] },
        auditPage: {
          findMany: async (args) => {
            const where = (args as { where?: { url?: { in?: string[] } } }).where;
            if (!where?.url?.in) return [];
            return [{ url: encodedUrl, statusCode: 200, title: "Actualités", h1s: ["Actualités"], wordCount: 200, contentText: "stored French copy", contentHash: "hash-fr" }];
          },
        },
      },
    });
    const frenchText = pack.page_text.pages.find((page) => page.url === frenchUrl)!;
    expect(frenchText.status).toBe("stored");
    expect(frenchText.text).toBe("stored French copy");

    const redirectDb = makeDb();
    const redirectPack = await buildPack({
      db: {
        ...redirectDb,
        auditPage: {
          findMany: async () => [
            { url: A, statusCode: 301, title: "Moved", h1s: [], wordCount: 0, contentText: "redirect body must not qualify", contentHash: null },
          ],
        },
      },
    });
    const redirectText = redirectPack.page_text.pages.find((page) => page.url === A)!;
    expect(redirectText.status).toBe("not_in_crawl");
    expect(redirectText.text).toBeNull();
  });

  it("reads one stored copy of a page the crawl stored twice, so its word count and text agree", async () => {
    // A retried crawl job appended a second copy of every page before
    // executeCrawl cleared its children: the two rows of one page differ.
    const base = makeDb();
    const pack = await buildPack({
      db: {
        ...base,
        auditPage: {
          findMany: async (args) => {
            const rows = (await base.auditPage.findMany(args as never)) as Array<{
              url: string;
              title: string | null;
              h1s: unknown;
              wordCount: number;
              contentText: string | null;
              contentHash: string | null;
            }>;
            const where = (args as { where?: { url?: { in?: string[] } } }).where;
            if (!where?.url?.in) return rows;
            const full = rows.find((row) => row.url === A);
            if (!full) return rows;
            // The stub is the later row and the shortest text: last-wins (the
            // old rule) would have reported this page as 100 words with a
            // navigation-only body.
            return [
              { ...full, id: "cmy42t0ca0003oyy55orns0wm" },
              ...rows.filter((row) => row.url !== A),
              {
                id: "cmy4a11ol1cw3oy774ky0bf38",
                url: A,
                title: "stub",
                h1s: [],
                wordCount: 100,
                contentText: "nav and footer only",
                contentHash: "hash-stub",
              },
            ];
          },
        },
      },
    });
    const textPage = pack.page_text.pages.find((page) => page.url === A)!;
    expect(textPage.status).toBe("stored");
    expect(textPage.word_count).toBe(400);
    expect(textPage.content_hash).toBe(`hash ${A}`);
    expect(textPage.text).toBe("x".repeat(3_500));
  });

  it("derives site changes from consecutive crawls and never dates the deploy", async () => {
    const pack = await buildPack();
    const changes = pack.site_changes;
    expect(changes.status).toBe("ready");
    expect(changes.crawls_in_window).toBe(3);
    expect(changes.pairs).toHaveLength(2);

    const [first, second] = changes.pairs as Array<{
      from: { date: string | null };
      to: { date: string | null };
      added: number;
      removed: number;
      added_sample: string[];
      removed_sample: string[];
      url_set_comparable: boolean;
      fingerprint_changes: Array<{ attribute: string; from: number; to: number; unit: string }>;
      status_changed_sample: Array<{ path: string; was: number; now: number }>;
      redirect_sample: Array<{ path: string; redirects_to: string | null }>;
      content_changed: number;
      content_changed_sample: string[];
    }>;
    // The dates are the crawls' own; there is no deploy event to date.
    expect(first!.from.date).toBe("2026-11-15");
    expect(first!.to.date).toBe("2026-12-01");
    expect(first!.added).toBe(1);
    expect(first!.removed).toBe(1);
    expect(first!.added_sample).toEqual(["/blog/d"]);
    expect(first!.removed_sample).toEqual(["/blog/c"]);
    expect(first!.url_set_comparable).toBe(true);
    // hreflang appearing and robots meta vanishing is the template move.
    const attributes = first!.fingerprint_changes.map((change) => change.attribute);
    expect(attributes).toContain("hreflang");
    expect(attributes).toContain("robots_meta");
    expect(first!.fingerprint_changes.every((change) => change.unit === "share_of_pages")).toBe(true);

    expect(second!.from.date).toBe("2026-12-01");
    expect(second!.to.date).toBe("2026-12-16");
    expect(second!.status_changed_sample).toEqual([{ path: "/blog/a", was: 200, now: 301 }]);
    expect(second!.redirect_sample).toEqual([{ path: "/blog/a", redirects_to: D }]);
    expect(second!.content_changed).toBe(1);
    expect(second!.content_changed_sample).toEqual(["/blog/d"]);
  });

  it("says which attributes it cannot read and when the period start has no baseline", async () => {
    const pack = await buildPack();
    const changes = pack.site_changes as {
      covers_period_start: boolean;
      unavailable: Array<{ what: string }>;
      note: string;
      basis: string;
    };
    const unavailable = changes.unavailable.map((entry) => entry.what);
    // No raw HTML, headers or generator meta is stored, so the pack must not
    // claim to know the platform or the deploy.
    expect(unavailable).toContain("raw_html");
    expect(unavailable).toContain("response_headers");
    expect(unavailable).toContain("generator_meta");
    expect(unavailable).toContain("deploy_or_release_events");
    // Susi-shaped history: the first crawl is well after the 16-month window opens.
    expect(changes.covers_period_start).toBe(false);
    expect(changes.note).toContain("no baseline");
    expect(changes.basis).toContain("do not date the deploy");
  });

  it("marks a URL set comparison unreliable when either crawl hit its page cap", async () => {
    const db = makeDb();
    const cappedCrawls = CRAWLS.map((crawl) =>
      crawl.id === "crawl-dec-01" ? { ...crawl, maxPages: 5 } : crawl
    );
    const pack = await buildPack({
      db: {
        ...db,
        crawl: { ...db.crawl, findMany: async () => cappedCrawls },
      },
    });
    const changes = pack.site_changes as {
      pairs: Array<{ url_set_comparable: boolean; url_set_note: string | null }>;
    };
    expect(changes.pairs[0]!.url_set_comparable).toBe(false);
    expect(changes.pairs[0]!.url_set_note).toContain("page cap");
  });

  it("compares only the crawls the history keeps, so a prune leaves the section unchanged", async () => {
    const middle = { id: "crawl-dec-08", finishedAt: new Date("2026-12-08T05:00:00Z"), pagesFound: 5, maxPages: 500 };
    const crawls = [CRAWLS[0]!, CRAWLS[1]!, middle, CRAWLS[2]!];
    const middlePages = CRAWL_PAGES.filter((page) => page.crawlId === "crawl-dec-01").map((page) => ({
      ...page,
      crawlId: middle.id,
    }));
    const base = makeDb();
    const dbWith = (pages: typeof CRAWL_PAGES) => ({
      ...base,
      crawl: { ...base.crawl, findMany: async () => crawls },
      auditPage: {
        findMany: async (args: unknown) => {
          const where = (args as { where?: { crawlId?: { in?: string[] } } }).where;
          if (where?.crawlId?.in) return pages.filter((page) => where.crawlId!.in!.includes(page.crawlId));
          return base.auditPage.findMany(args as never);
        },
      },
    });
    type Changes = {
      crawls_in_window: number;
      crawls_with_pages: number;
      crawl_selection_note: string;
      pairs: Array<{ from: { crawl_id: string }; to: { crawl_id: string } }>;
    };

    // February: December is an older month, so its middle crawl keeps no pages.
    const february = new Date("2027-02-10T00:00:00Z");
    const beforePrune = await buildPack({ db: dbWith([...CRAWL_PAGES, ...middlePages]), now: february });
    const afterPrune = await buildPack({ db: dbWith(CRAWL_PAGES), now: february });
    expect(afterPrune.site_changes).toEqual(beforePrune.site_changes);
    const changes = beforePrune.site_changes as unknown as Changes;
    expect(changes.crawls_in_window).toBe(4);
    expect(changes.crawls_with_pages).toBe(3);
    expect(changes.pairs.map((pair) => pair.to.crawl_id)).toEqual(["crawl-dec-01", "crawl-dec-16"]);
    expect(changes.crawl_selection_note).toContain("summary row");

    // In the month after the cutoff the reviewed month still keeps every crawl.
    const january = await buildPack({
      db: dbWith([...CRAWL_PAGES, ...middlePages]),
      now: new Date("2027-01-02T12:00:00Z"),
    });
    const januaryChanges = january.site_changes as unknown as Changes;
    expect(januaryChanges.crawls_with_pages).toBe(4);
    expect(januaryChanges.pairs.map((pair) => pair.to.crawl_id)).toEqual([
      "crawl-dec-01",
      "crawl-dec-08",
      "crawl-dec-16",
    ]);
  });

  it("leaves last month empty when no earlier review exists", async () => {
    const pack = await buildPack();
    expect(pack.last_month).toMatchObject({ status: "empty", initiatives: [] });
  });

  describe("last month", () => {
    // A's rows bracket the acceptance month so the measured window and the
    // window before it are both non-empty and comparable.
    const LAST_MONTH_PAGE_ROWS: PageRow[] = [
      { url: A, date: new Date("2026-10-05T00:00:00Z"), clicks: 5, impressions: 50, position: 8 },
      { url: A, date: new Date("2026-11-10T00:00:00Z"), clicks: 2, impressions: 30, position: 9 },
      { url: A, date: new Date("2026-12-05T00:00:00Z"), clicks: 3, impressions: 20, position: 7 },
      { url: B, date: new Date("2026-11-15T00:00:00Z"), clicks: 5, impressions: 60, position: 6 },
    ];

    function previousReview(overrides: Partial<Row> = {}): Row {
      return {
        cutoff: new Date("2026-11-20T00:00:00Z"),
        review: { card_placements: [] },
        initiatives: [
          {
            key: "recover-commercial-pages",
            title: "Recover the commercial pages",
            outcome: "Each buying page answers its own query.",
            pages: ["/blog/a"],
            doneWhen: "The guide answers its query in the first two paragraphs.",
            successMeasure: "Non-brand clicks to the guide rise.",
            reviewDate: new Date("2027-01-15T00:00:00Z"),
            size: "medium",
            decision: "accepted",
            decidedAt: new Date("2026-11-15T00:00:00Z"),
            opportunities: [
              { id: "card-1", status: "accepted", decidedAt: new Date("2026-11-15T00:00:00Z") },
              { id: "card-2", status: "detected", decidedAt: null },
            ],
          },
          {
            key: "listing-truth",
            title: "Make the listings tell the truth",
            outcome: "Every listing states what is verified.",
            pages: ["/blog/b"],
            doneWhen: "No listing asserts an unverified figure.",
            successMeasure: "Enquiries name a real listing.",
            reviewDate: new Date("2027-01-15T00:00:00Z"),
            size: "large",
            decision: "pending",
            decidedAt: null,
            opportunities: [],
          },
        ],
        ...overrides,
      };
    }

    async function buildWith(review: Row) {
      const db = makeDb();
      return buildPack({
        db: {
          ...db,
          page: {
            findMany: async (args) =>
              LAST_MONTH_PAGE_ROWS.filter((row) => inRange(row.date, (args as { where?: unknown }).where)),
          },
          monthlySiteReview: { findFirst: async () => review },
        },
      });
    }

    it("measures each accepted initiative from the month it was accepted", async () => {
      const pack = await buildWith(previousReview());
      const lastMonth = pack.last_month as Row;

      expect(lastMonth).toMatchObject({ status: "available", review_cutoff: "2026-11-20" });
      const measured = (lastMonth.initiatives as Row[]).find((row) => row.key === "recover-commercial-pages")!;
      expect(measured).toMatchObject({
        decision: "accepted",
        decided_at: "2026-11-15",
        pages: 1,
        pages_with_rows: 1,
        // Every card of the initiative is counted, accepted or not: the cards
        // are the work, and how many the owner has accepted is the second fact.
        attached_cards: 2,
        accepted_cards: 1,
      });
      const measure = measured.measure as Row;
      expect(measure).toMatchObject({
        status: "measured",
        from_month: "2026-11",
        months_measured: 2,
        window_clipped: false,
      });
      expect(measure.months.map((month: Row) => month.month)).toEqual(["2026-11", "2026-12"]);
      expect(measure.totals).toEqual({ clicks: 5, impressions: 50 });
      // The same number of months immediately preceding, so a verdict compares
      // like with like instead of against the site's whole history.
      expect(measure.before).toMatchObject({ from_month: "2026-09", months_measured: 2 });
      expect(measure.before.totals).toEqual({ clicks: 5, impressions: 50 });
    });

    it("joins percent-encoded and literal page URLs for last month's measure", async () => {
      const review = previousReview();
      review.initiatives[0].pages = ["/fr/actualités"];
      const frenchRows: PageRow[] = [
        { url: "https://example.com/fr/actualit%C3%A9s", date: new Date("2026-11-10T00:00:00Z"), clicks: 2, impressions: 20, position: 9 },
        { url: "https://example.com/fr/actualit%C3%A9s", date: new Date("2026-12-05T00:00:00Z"), clicks: 3, impressions: 30, position: 7 },
      ];
      const pack = await buildPack({
        db: {
          ...makeDb(),
          page: {
            findMany: async (args) =>
              frenchRows.filter((row) => inRange(row.date, (args as { where?: unknown }).where)),
          },
          monthlySiteReview: { findFirst: async () => review },
        },
      });
      const measured = ((pack.last_month as Row).initiatives as Row[]).find(
        (row) => row.key === "recover-commercial-pages"
      )!;
      expect(measured.pages_with_rows).toBe(1);
      expect((measured.measure as Row).totals).toEqual({ clicks: 5, impressions: 50 });
    });

    it("leaves an initiative the owner has not accepted without a measure", async () => {
      const pack = await buildWith(previousReview());
      const pending = ((pack.last_month as Row).initiatives as Row[]).find((row) => row.key === "listing-truth")!;

      // It is still named, so the review can see what was proposed and never
      // taken up; there is no delivery to measure.
      expect(pending).toMatchObject({ decision: "pending", decided_at: null, measure: null });
    });

    it("measures the whole window when the acceptance predates it, and says the window was clipped", async () => {
      const review = previousReview();
      review.initiatives[0].decidedAt = new Date("2025-06-01T00:00:00Z");
      const pack = await buildWith(review);
      const measure = ((pack.last_month as Row).initiatives as Row[])[0].measure as Row;

      expect(measure).toMatchObject({ status: "measured", from_month: "2025-09", months_measured: 16, window_clipped: true });
      // October and November and December of A, which is all the pack holds.
      expect(measure.totals).toEqual({ clicks: 10, impressions: 100 });
      expect(measure.before).toBeNull();
    });

    it("says the measure is unavailable when the previous review cannot be read", async () => {
      const db = makeDb();
      const pack = await buildPack({
        db: {
          ...db,
          monthlySiteReview: {
            findFirst: async () => {
              throw new Error("connection reset");
            },
          },
        },
      });

      expect(pack.last_month).toMatchObject({ status: "unavailable", initiatives: [] });
      expect((pack.last_month as Row).note).toContain("connection reset");
    });
  });

  it("indexes its own numbers so a citation can be resolved exactly", async () => {
    const pack = await buildPack();
    const citations = pack.citations;
    expect(readCitation(citations, "trends.site.14.impressions")).toBe(200);
    expect(readCitation(citations, "trends.path_groups.0.months.14.clicks")).toBe(7);
    expect(readCitation(citations, "movers.losers.0.baseline_clicks")).toBe(10);
    expect(readCitation(citations, "pages.inventory.0.path")).toBe("/blog/a");
    // Long page text is not a citable number and must not be in the index.
    expect(readCitation(citations, "page_text.pages.0.text")).toBeUndefined();
  });

  it("addresses a named array element without making the analyst count positions", async () => {
    const pack = await buildPack();
    const citations = pack.citations;
    // Same stored value under both addresses; the named one is what the prompt asks for.
    expect(readCitation(citations, "trends.path_groups[group=/blog].months.14.clicks")).toBe(7);
    expect(readCitation(citations, "trends.path_groups[group=/blog].totals.clicks")).toBe(17);
    expect(readCitation(citations, "trends.segments[segment=blog].assigned_pages")).toBe(3);
    expect(readCitation(citations, "pages.inventory[path=/blog/a].clicks")).toBe(
      readCitation(citations, "pages.inventory.0.clicks")
    );
    expect(readCitation(citations, "movers.losers[path=/blog/a].baseline_clicks")).toBe(10);
    // `path` is the name even when `url` is unique: mixed preferences per list would make the address unpredictable.
    expect(readCitation(citations, "movers.losers[url=https://example.com/blog/a].baseline_clicks")).toBeUndefined();
    expect(readCitation(citations, "trends[group=/blog].clicks")).toBeUndefined();
  });

  it("publishes which field names each named array, because the field is data-dependent", async () => {
    const pack = await buildPack();
    expect(pack.citation_labels).toMatchObject({
      "trends.path_groups": "group",
      "trends.segments": "segment",
      "pages.inventory": "path",
      "movers.losers": "path",
      "page_text.pages": "path",
    });
    // The map describes the pack's arrays, never itself.
    expect(pack.citation_labels.citations).toBeUndefined();
    expect(pack.citation_labels.citation_labels).toBeUndefined();
  });

  it("adds the months up once so a period total is a number the pack holds", async () => {
    const pack = await buildPack();
    const blog = pack.trends.path_groups.find((group) => group.group === "/blog")!;
    const summed = blog.months.reduce((total, month) => total + month.clicks, 0);
    expect(blog.totals.clicks).toBe(summed);
    expect(pack.trends.totals).toEqual({
      clicks: pack.trends.site.reduce((total, month) => total + month.clicks, 0),
      impressions: pack.trends.site.reduce((total, month) => total + month.impressions, 0),
    });
    const blogSegment = pack.trends.segments.find((segment) => segment.segment === "blog")!;
    expect(blogSegment.totals.clicks).toBe(blog.totals.clicks);
  });
});

describe("buildMonthlyReviewPack brandscript trust state", () => {
  const provenance = (kind: string, status: string) => ({
    kind,
    sourceId: "fixture",
    originSystem: kind === "owner_input" ? "weareheadless" : "crawlseo",
    originRecordId: "record-1",
    originRevision: null,
    actor: { type: kind === "owner_input" ? "owner" : "model", id: "actor-1" },
    status,
    recordedAt: "2026-12-22T10:00:00.000Z",
    observedAt: "2026-12-22T10:00:00.000Z",
    evidenceUri: null,
  });
  const value = {
    oneLiner: "Handmade lamps for calm rooms.",
    segments: [
      {
        key: "design-led-homeowners",
        name: "Design-led homeowners",
        desire: "A lamp made for the room",
        problem: { external: "Rooms look flat", internal: "I worry it will look generic", philosophical: "A home should feel personal" },
        empathy: "We understand a room should feel like yours.",
        proof: ["Every shade is hand-sewn in the studio [ownerStatements:0]"],
        plan: ["Tell us the room", "Choose the clay and shade", "Receive the lamp"],
        directCta: "Book a studio call",
        stakes: "A forgettable room",
        success: "A room that feels finished",
      },
    ],
  };
  const withBrandscript = (fact: Record<string, unknown>, acceptedRevision: number | null) => ({
    ...makeDb(),
    businessKnowledgeDocument: {
      findUnique: async () => ({
        id: "doc-1",
        logicalId: "business-project-1",
        revision: 1,
        acceptedRevision,
        revisions: [{ revision: 1, fields: { brandscript: fact } }],
      }),
    },
  });

  it("carries an owner-accepted brandscript as trusted", async () => {
    const pack = await buildPack({
      db: withBrandscript(
        { value, provenance: provenance("owner_input", "owner_confirmed"), publicationUse: "approved" },
        1,
      ),
    });
    expect(pack.brandscript).toMatchObject({
      status: "trusted",
      source: "owner_accepted",
      label: "owner-accepted brandscript (trusted)",
      trusted: true,
      value,
    });
  });

  it("carries an AI draft only as draft story, unconfirmed", async () => {
    const pack = await buildPack({
      db: withBrandscript(
        { value, provenance: provenance("ai_observation", "assumed"), publicationUse: "internal_only" },
        null,
      ),
    });
    expect(pack.brandscript).toMatchObject({
      status: "unconfirmed",
      source: "ai_draft",
      label: "draft story, unconfirmed",
      trusted: false,
    });
    expect(pack.brandscript.note).toContain("never state it as confirmed");
  });

  it("says no brandscript exists rather than inventing one", async () => {
    const pack = await buildPack();
    expect(pack.brandscript).toMatchObject({
      status: "none",
      trusted: false,
      value: null,
    });
  });
});
describe("pack determinism", () => {
  it("produces the same pack when the same stored rows arrive in reverse order", async () => {
    const forwardDb = makeDb();
    const reversedDb: PackDb = {
      ...forwardDb,
      keyword: {
        findMany: async (args) => {
          const rows = await (forwardDb.keyword.findMany as (input: unknown) => Promise<KeywordRow[]>)(args);
          return [...rows].reverse();
        },
      },
      page: {
        findMany: async (args) => {
          const rows = await (forwardDb.page.findMany as (input: unknown) => Promise<PageRow[]>)(args);
          return [...rows].reverse();
        },
      },
    };
    const first = await buildPack();
    const second = await buildPack({ db: reversedDb });
    const strip = (pack: Record<string, unknown>) => {
      const copy = { ...pack };
      delete copy.generated_at;
      return copy;
    };
    expect(strip(second as unknown as Row)).toEqual(strip(first as unknown as Row));
    expect((second as unknown as Row).movers.losers[0].top_queries_now.map((row: Row) => row.query)).toEqual(
      (first as unknown as Row).movers.losers[0].top_queries_now.map((row: Row) => row.query),
    );
  });
});
