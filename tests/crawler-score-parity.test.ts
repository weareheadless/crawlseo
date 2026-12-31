import { afterEach, expect, it, vi } from "vitest";

import { runSiteCrawl } from "@/lib/crawler/engine";
import { buildIssuePriorities, computeHealthScore, type HealthIssue } from "@/lib/crawler/health";

vi.mock("dns/promises", () => ({
  lookup: vi.fn().mockResolvedValue({ address: "93.184.216.34", family: 4 }),
}));

const { store, persisted } = vi.hoisted(() => {
  const persisted: HealthIssue[] = [];
  const store = {
    crawl: { create: vi.fn().mockResolvedValue({ id: "crawl" }), update: vi.fn() },
    page: { groupBy: vi.fn().mockResolvedValue([]) },
    site: { findUnique: vi.fn().mockResolvedValue({ projectId: null }) },
    auditLink: { createMany: vi.fn(), deleteMany: vi.fn() },
    auditPage: { createMany: vi.fn(), deleteMany: vi.fn() },
    crawlIssue: {
      count: vi.fn(async () => persisted.length),
      create: vi.fn(async ({ data }: { data: HealthIssue }) => {
        persisted.push(structuredClone(data));
      }),
      createMany: vi.fn(async ({ data }: { data: HealthIssue[] }) => {
        persisted.push(...structuredClone(data));
        return { count: data.length };
      }),
      deleteMany: vi.fn(),
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
    },
  };
  return { store, persisted };
});

vi.mock("@/lib/db", () => ({ db: store }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("scores only persisted findings and keeps sitemap coverage separate from schema evidence", async () => {
  const home = "https://example.test/";
  const listedAlias = "https://www.example.test/";
  const unlisted = `${home}unlisted`;
  const htmlHeaders = { "content-type": "text/html" };
  const requests = new Map<string, () => Response>([
    [`${home}robots.txt`, () => new Response("User-agent: *\nAllow: /")],
    [`${home}sitemap.xml`, () => new Response(`<urlset><url><loc>${listedAlias}</loc></url></urlset>`)],
    [`${home}sitemap_index.xml`, () => new Response(null, { status: 404 })],
    [listedAlias, () => Response.redirect(home)],
    [home, () => new Response(`<html><head>
      <title>Example fixture home</title>
      <meta name="description" content="A fictional site for testing sitemap coverage.">
      <link rel="canonical" href="${home}">
      </head><body><h1>Example home</h1><a href="${unlisted}">Unlisted</a></body></html>`,
    { headers: htmlHeaders })],
    [unlisted, () => new Response(`<html><head>
      <title>Short</title>
      <link rel="canonical" href="${unlisted}">
      <script type="application/ld+json">{"@context":"https://schema.org","@type":"WebPage"}</script>
      </head><body><p>This short page has structured data.</p></body></html>`,
    { headers: htmlHeaders })],
  ]);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const respond = requests.get(url);
    if (!respond) throw new Error(`Unexpected fixture URL: ${url}`);
    return respond();
  }));
  vi.useFakeTimers();

  const crawl = runSiteCrawl("site", home);
  await vi.runAllTimersAsync();
  const result = await crawl;

  expect(result).toMatchObject({
    pagesFound: 2,
    sitemapUrls: 1,
    missingFromSitemap: 1,
    issuesFound: persisted.length,
  });
  expect(persisted.filter(({ type }) => type === "MISSING_SITEMAP")).toEqual([
    expect.objectContaining({ url: unlisted, severity: "INFO", details: expect.objectContaining({ kind: "not_in_sitemap" }) }),
  ]);
  expect(persisted).toEqual(expect.arrayContaining([
    expect.objectContaining({ url: home, type: "MISSING_SCHEMA", details: expect.objectContaining({ kind: "identity_jsonld_absence" }) }),
    expect.objectContaining({ url: unlisted, type: "MISSING_SCHEMA", details: expect.objectContaining({ kind: "business_schema_semantics", status: "unknown" }) }),
    expect.objectContaining({ url: unlisted, severity: "INFO", details: expect.objectContaining({ kind: "content_score" }) }),
  ]));
  expect(persisted).not.toContainEqual(expect.objectContaining({
    type: "MISSING_SCHEMA",
    details: expect.objectContaining({ kind: "sitemap_coverage" }),
  }));

  const expectedScore = computeHealthScore(persisted, result.pagesFound);
  const expectedBreakdown = buildIssuePriorities(persisted, result.pagesFound);
  expect.soft(result.healthScore).toBe(expectedScore);
  expect.soft(store.crawl.update).toHaveBeenLastCalledWith({
    where: { id: "crawl" },
    data: expect.objectContaining({ status: "COMPLETED", healthScore: expectedScore, issuesFound: persisted.length }),
  });
  expect(persisted.find(({ message }) => message === "Crawl summary")?.details).toMatchObject({
    sitemapUrls: 1,
    missingFromSitemap: 1,
    healthBreakdown: expectedBreakdown,
  });
});
