import { describe, expect, it } from "vitest";

import { attributeStoryPages } from "@/lib/research/story-pages";
import type {
  Job,
  JobStage,
  JobVerdict,
  PageJobVerdict,
  StoryMapPageTypeRule,
} from "@/lib/research/job-map";
import type { PlanContext } from "@/lib/plan/context";
import { analyzeHoles, demandForItem, jobDemandQueries } from "@/lib/plan/holes";
import { buildHolePreviewRecords, buildPlanReadFromContext } from "@/lib/plan/view";
import { planKeyForUrl } from "@/lib/plan/identity";
import { storyMapPathKey } from "@/lib/research/job-map";

const WINDOW = { start: "2026-11-25", end: "2026-12-22" };
const CRAWL_WINDOW = { start: "2026-12-24", end: "2026-12-24" };
const ORIGIN = "https://example.test";

function url(path: string): string {
  return `${ORIGIN}${path}`;
}

function makeJob(input: {
  slug: string;
  stage?: JobStage;
  page?: string | null;
  segments?: string[];
  queries?: string[];
  fit?: Job["businessFit"];
}): Job {
  return {
    slug: input.slug,
    statement: `I want ${input.slug}`,
    who: "buyer",
    stage: input.stage ?? "buy",
    language: "en",
    market: { scope: "international", places: [] },
    businessFit: input.fit ?? "serves",
    topic: {
      name: input.slug,
      kind: "market",
      intent: "commercial",
      relevance: "high",
      coverageKind: "service",
      offerKey: "Offer",
      needTerms: [input.slug],
      localIntent: [],
      actionHint: "",
    },
    queries: input.queries ?? [],
    page: input.page ?? null,
    segments: input.segments ?? [],
    reason: "Grounded in a supplied page.",
  };
}

function verdict(query: string, job: string): JobVerdict {
  return { query, verdict: "demand", job, reason: "" };
}

function pageJob(path: string, job: string | null): PageJobVerdict {
  return { path, title: path, job, reason: job ? "answers the job" : "no_job", ...(job ? {} : { note: "Not covered." }) };
}

function makeContext(input: {
  jobs: Job[];
  verdicts?: JobVerdict[];
  pageJobs?: PageJobVerdict[];
  pageTypeRules: StoryMapPageTypeRule[];
  excludePaths?: Array<{ path: string; reason: string }>;
  pages: string[];
  localeCodes?: string[];
  canonicalPaths?: Record<string, string>;
  traffic?: Array<{ query: string; page: string; impressions: number }>;
  links?: Array<{ sourceUrl: string; targetUrl: string }>;
  internalLinks?: Record<string, number>;
  stats?: Record<string, { clicks?: number; impressions?: number }>;
  queryImpressions?: Record<string, number>;
  pageQueries?: Record<string, Record<string, number>>;
  crawledPages?: PlanContext["crawledPages"];
}): PlanContext {
  const segmentKeys = ["buyers"];
  const attribution = attributeStoryPages({
    jobMap: {
      jobs: input.jobs,
      verdicts: input.verdicts ?? [],
      pageTypeRules: input.pageTypeRules,
      excludePaths: input.excludePaths ?? [],
      pageJobs: input.pageJobs ?? [],
    },
    segmentKeys,
    pages: input.pages.map((path) => ({ url: url(path) })),
    traffic: (input.traffic ?? []).map((row) => ({
      query: row.query,
      page: url(row.page),
      impressions: row.impressions,
    })),
    localeCodes: input.localeCodes,
  });
  const canonicalPaths = new Map<string, string>(
    Object.entries(input.canonicalPaths ?? {}).map(([from, to]) => [from, to])
  );
  for (const path of input.pages) {
    const key = planKeyForUrl({ canonicalPaths, localeCodes: input.localeCodes }, url(path));
    if (!canonicalPaths.has(path)) canonicalPaths.set(path, key);
  }
  const getKey = (path: string) => planKeyForUrl({ canonicalPaths, localeCodes: input.localeCodes }, url(path));
  const storedTargets = new Map<string, Set<string>>();
  for (const link of input.links ?? []) {
    const source = getKey(link.sourceUrl);
    const set = storedTargets.get(source) ?? new Set<string>();
    set.add(link.targetUrl);
    storedTargets.set(source, set);
  }
  const linkCoverage = new Map<string, { internalLinks: number; storedTargets: number }>();
  for (const path of input.pages) {
    const key = getKey(path);
    const stored = [...(storedTargets.get(key) ?? [])].filter((target) => /^https?:/i.test(target) && target.startsWith(ORIGIN)).length;
    linkCoverage.set(key, {
      internalLinks: input.internalLinks?.[path] ?? stored,
      storedTargets: stored,
    });
  }
  const pageStatsCurrent = new Map<string, { clicks: number; impressions: number }>();
  for (const [path, stat] of Object.entries(input.stats ?? {})) {
    const key = getKey(path);
    const current = pageStatsCurrent.get(key) ?? { clicks: 0, impressions: 0 };
    current.clicks += stat.clicks ?? 0;
    current.impressions += stat.impressions ?? 0;
    pageStatsCurrent.set(key, current);
  }
  const queryImpressions28 = new Map<string, number>();
  for (const [query, impressions] of Object.entries(input.queryImpressions ?? {})) {
    queryImpressions28.set(query.toLowerCase(), impressions);
  }
  const pageQueries28 = new Map<string, Map<string, number>>();
  for (const [path, queries] of Object.entries(input.pageQueries ?? {})) {
    pageQueries28.set(getKey(path), new Map(Object.entries(queries).map(([query, value]) => [query.toLowerCase(), value])));
  }
  const localeVariants = new Map<string, Array<{ url: string; path: string }>>();
  for (const path of input.pages) {
    const key = getKey(path);
    const raw = storyMapPathKey(path);
    if (raw === key || path.includes("?")) continue;
    const bucket = localeVariants.get(key) ?? [];
    bucket.push({ url: url(path), path: raw });
    localeVariants.set(key, bucket);
  }
  return {
    siteId: "site-1",
    projectId: "project-1",
    storySegments: [{ key: "buyers", name: "Buyers" }],
    segmentKeys,
    segmentOrder: new Map([["buyers", 0]]),
    jobMap: {
      version: 1,
      proposedBy: "ai",
      model: "test-model",
      generatedAt: "2026-12-24T00:00:00.000Z",
      jobs: input.jobs,
      verdicts: input.verdicts ?? [],
      summary: null,
      pageTypeRules: input.pageTypeRules,
      excludePaths: input.excludePaths ?? [],
      pageJobs: input.pageJobs ?? [],
      retirements: [],
      newsQueries: [],
      counts: { queries: 0, sent: 0, assigned: 0, unassigned: 0, deferred: 0, judged: 0, carried: 0 },
    },
    crawl: { id: "crawl-1", window: CRAWL_WINDOW },
    attribution,
    attributionByPageIdentity: new Map(attribution.map((record) => [record.path, record])),
    links: (input.links ?? []).map((link) => ({
      sourceUrl: url(link.sourceUrl),
      targetUrl: /^[a-z][a-z0-9+.-]*:/i.test(link.targetUrl) ? link.targetUrl : url(link.targetUrl),
    })),
    linkCoverage,
    crawledPageIdentities: new Set(input.pages.map((path) => getKey(path))),
    redirects: new Map(),
    hasSearchConsole: true,
    window28: WINDOW,
    windowPrevious28: { start: "2026-10-28", end: "2026-11-24" },
    window90: { start: "2026-09-24", end: "2026-12-22" },
    pageStatsCurrent,
    pageStatsPrevious: new Map(),
    queryImpressions28,
    pageQueries28,
    volumes: new Map(),
    volumeWindow: null,
    localeCodes: input.localeCodes,
    canonicalPaths,
    crawledPages: input.crawledPages,
    localeVariants,
  };
}

describe("plan business shapes", () => {
  it("handles a real-estate listings site: query and canonical variants collapse, product pages need a hub link, action pages serve every segment despite exclusion, and landing demand joins job demand", () => {
    const jobs = [
      makeJob({ slug: "condos-sale", page: "/condos-sale", segments: ["buyers"], queries: [] }),
      makeJob({ slug: "named-project", page: "/project-x", segments: ["buyers"], queries: [] }),
    ];
    const ctx = makeContext({
      jobs,
      verdicts: [
        verdict("condo playa", "condos-sale"),
        verdict("condos for sale informacional - tofu", "condos-sale"),
      ],
      pageJobs: [
        pageJob("/listing/a", "condos-sale"),
        pageJob("/listing/b", "condos-sale"),
      ],
      pageTypeRules: [
        { type: "category", pattern: "/condos-sale" },
        { type: "product", pattern: "/listing/*" },
        { type: "action", pattern: "/contact" },
        { type: "blog", pattern: "/guide" },
      ],
      excludePaths: [{ path: "/contact", reason: "Contact is excluded from ranking analysis." }],
      pages: [
        "/condos-sale",
        "/es/condos-sale",
        "/listing/a",
        "/listing/a?from=card",
        "/listing/b",
        "/contact",
        "/guide",
      ],
      localeCodes: ["en", "es"],
      canonicalPaths: { "/listing/a?from=card": "/listing/a" },
      traffic: [
        { query: "condos for sale", page: "/condos-sale", impressions: 80 },
        { query: "condos for sale", page: "/es/condos-sale", impressions: 20 },
      ],
      stats: { "/condos-sale": { impressions: 100 }, "/es/condos-sale": { impressions: 20 } },
      links: [
        { sourceUrl: "/condos-sale", targetUrl: "/contact" },
        { sourceUrl: "/condos-sale", targetUrl: "/listing/a" },
        { sourceUrl: "/listing/a", targetUrl: "/contact" },
        { sourceUrl: "/listing/b", targetUrl: "/contact" },
        { sourceUrl: "/guide", targetUrl: "tel:+525512345678" },
      ],
      queryImpressions: {
        "condo playa": 30,
        "condos for sale": 80,
        "condos for sale informacional - tofu": 15,
        "project x": 50,
      },
      pageQueries: {
        "/condos-sale": { "condos for sale": 80, "condo playa": 30 },
        "/project-x": { "project x": 50 },
      },
    });

    const records = ctx.attribution;
    // Query variants and the Spanish route fold to one source page.
    expect(records.filter((record) => record.path === "/condos-sale")).toHaveLength(1);
    expect(records.find((record) => record.path === "/condos-sale")).toMatchObject({
      pageType: "category",
      segments: ["buyers"],
      impressions: 100,
    });
    expect(records.find((record) => record.path === "/listing/a")).toBeTruthy();
    // Excluded action page still serves every segment as the action role.
    expect(records.find((record) => record.path === "/contact")).toMatchObject({
      basis: "action",
      role: "action",
      segments: ["buyers"],
    });

    expect(jobDemandQueries(ctx, "condos-sale")).toEqual(
      expect.arrayContaining(["condo playa", "condos for sale", "condos for sale informacional - tofu".replace(/ informacional - tofu$/, "")])
    );
    expect(demandForItem(ctx, {
      key: "missing_page:job:condos-sale",
      hole: "missing_page",
      targetUrl: null,
      jobSlug: "condos-sale",
      newPage: true,
    })).toEqual({ value: 110, label: "measured", source: "search_console" });

    const analysis = analyzeHoles(ctx);
    // Product pages never get the ranking measure.
    const notRanking = analysis.holesByKey.get("not_ranking:job:condos-sale");
    expect(notRanking?.pages ?? []).not.toContain(url("/listing/a"));
    expect(notRanking?.pages ?? []).not.toContain(url("/listing/b"));
    // Hub links /listing/a; /listing/b is unlinked from the hub.
    expect(analysis.holesByKey.get("unlinked_product:job:condos-sale")).toMatchObject({
      hole: "unlinked_product",
      measure: "unlinked_product_pages",
      pages: [url("/listing/b")],
      value: 1,
    });
    expect(analysis.holesByKey.get("unlinked_product:job:condos-sale")?.pages).not.toContain(url("/listing/a"));
    // A direct contact link gives the guide its next step.
    expect(analysis.holesByKey.has(`no_next_step:job:condos-sale`)).toBe(false);
    // Landing-page demand alone gives a serves job with no answered page a missing_page hole.
    expect(analysis.holesByKey.get("missing_page:job:named-project")).toMatchObject({
      hole: "missing_page",
      value: 50,
      baseline: { value: 50, window: WINDOW, source: "search_console:keyword" },
    });
    // The source slot keeps its Spanish translation as a variant sub-row.
    const read = buildPlanReadFromContext(ctx, buildHolePreviewRecords(ctx, { projectId: "project-1", siteId: "site-1" }));
    const slot = read.slots.find((entry) => entry.path === "/condos-sale");
    expect(slot).toMatchObject({ variants: [{ path: "/es/condos-sale" }] });
    expect(read.slots.filter((entry) => entry.path === "/condos-sale")).toHaveLength(1);
  });

  it("handles a multilingual e-commerce site: translations fold under the source page and product pages linked from the hub need no ranking hole", () => {
    const jobs = [
      makeJob({ slug: "buy-lamp", page: "/lampes", segments: ["buyers"] }),
      makeJob({ slug: "buy-seat", page: "/sieges", segments: ["buyers"] }),
    ];
    const ctx = makeContext({
      jobs,
      verdicts: [verdict("lampes artisanales comercial - mofu", "buy-lamp")],
      pageJobs: [
        pageJob("/product-page/a", "buy-lamp"),
        pageJob("/en/product-page/a", "buy-lamp"),
        pageJob("/product-page/s", "buy-seat"),
      ],
      pageTypeRules: [
        { type: "category", pattern: "/lampes" },
        { type: "category", pattern: "/sieges" },
        { type: "product", pattern: "/product-page/*" },
        { type: "action", pattern: "/devis" },
      ],
      pages: [
        "/lampes",
        "/en/lampes",
        "/sieges",
        "/en/sieges",
        "/product-page/a",
        "/en/product-page/a",
        "/product-page/s",
        "/devis",
      ],
      localeCodes: ["fr", "en"],
      traffic: [
        { query: "lampes artisanales comercial - mofu", page: "/lampes", impressions: 40 },
        { query: "lampes artisanales comercial - mofu", page: "/en/lampes", impressions: 10 },
      ],
      stats: { "/lampes": { impressions: 40 }, "/en/lampes": { impressions: 10 } },
      links: [
        { sourceUrl: "/lampes", targetUrl: "/product-page/a" },
        { sourceUrl: "/en/lampes", targetUrl: "/en/product-page/a" },
        { sourceUrl: "/sieges", targetUrl: "/product-page/s" },
        { sourceUrl: "/product-page/a", targetUrl: "/devis" },
        { sourceUrl: "/product-page/s", targetUrl: "/devis" },
      ],
    });

    const att = ctx.attribution;
    expect(att.filter((record) => record.path === "/lampes")).toHaveLength(1);
    expect(att.find((record) => record.path === "/lampes")).toMatchObject({
      impressions: 50,
      status: "ranking",
      evidenceSegments: ["buyers"],
    });
    expect(att.filter((record) => record.path === "/product-page/a")).toHaveLength(1);
    expect(att.filter((record) => record.path === "/sieges")).toHaveLength(1);
    expect(ctx.pageStatsCurrent.get("/lampes")).toEqual({ clicks: 0, impressions: 50 });

    const analysis = analyzeHoles(ctx);
    expect(analysis.holesByKey.has("unlinked_product:job:buy-lamp")).toBe(false);
    expect(analysis.holesByKey.has("unlinked_product:job:buy-seat")).toBe(false);
    expect(analysis.holesByKey.has("not_ranking:job:buy-lamp")).toBe(false);
    // /sieges is not ranking because it earns no traffic; it is a hub/category, not a product.
    expect(analysis.holesByKey.get("not_ranking:job:buy-seat")?.pages).toEqual([url("/sieges")]);

    const read = buildPlanReadFromContext(ctx, buildHolePreviewRecords(ctx, { projectId: "project-1", siteId: "site-1" }));
    expect(read.slots.find((slot) => slot.path === "/lampes")?.variants).toEqual([
      { url: url("/en/lampes"), path: "/en/lampes" },
    ]);
    const sieges = read.slots.find((slot) => slot.path === "/sieges");
    expect(sieges?.variants).toEqual([{ url: url("/en/sieges"), path: "/en/sieges" }]);
    expect([...read.slots.map((slot) => slot.path)].sort()).toEqual([
      "/devis",
      "/lampes",
      "/product-page/a",
      "/product-page/s",
      "/sieges",
    ]);
  });

  it("handles a service-only single-language site: services keep the ranking measure, action pages are conversion steps, and a direct contact link counts", () => {
    const jobs = [
      makeJob({ slug: "plumbing", page: "/plumbing", segments: ["buyers"], stage: "buy" }),
      makeJob({ slug: "plumbing-guide", page: "/guide", segments: ["buyers"], stage: "compare" }),
      makeJob({ slug: "plumbing-leaflet", page: "/leaflet", segments: ["buyers"], stage: "compare" }),
    ];
    const ctx = makeContext({
      jobs,
      pageTypeRules: [
        { type: "service", pattern: "/plumbing" },
        { type: "blog", pattern: "/guide" },
        { type: "action", pattern: "/quote" },
      ],
      excludePaths: [{ path: "/quote", reason: "Quote page is excluded from ranking analysis." }],
      pages: ["/plumbing", "/guide", "/leaflet", "/quote"],
      links: [
        { sourceUrl: "/plumbing", targetUrl: "/quote" },
        { sourceUrl: "/guide", targetUrl: "mailto:hello@example.test" },
      ],
    });

    expect(ctx.attribution.find((record) => record.path === "/quote")).toMatchObject({
      basis: "action",
      role: "action",
      segments: ["buyers"],
    });
    const analysis = analyzeHoles(ctx);
    expect(analysis.holes.filter((hole) => hole.hole === "unlinked_product")).toEqual([]);
    expect(analysis.holesByKey.has("no_next_step:job:plumbing")).toBe(false);
    expect(analysis.holesByKey.has("no_next_step:job:plumbing-guide")).toBe(false);
    expect(analysis.holesByKey.get("not_ranking:job:plumbing")?.pages).toEqual([url("/plumbing")]);
    expect(analysis.holesByKey.get("not_ranking:job:plumbing-guide")?.pages).toEqual([url("/guide")]);
    expect(analysis.holesByKey.has("missing_page:segment:buyers")).toBe(false);
    // A page with no action, contact or later-role link is still a no_next_step hole.
    expect(analysis.holesByKey.get("no_next_step:job:plumbing-leaflet")).toMatchObject({
      hole: "no_next_step",
      pages: [url("/leaflet")],
    });
  });
});
