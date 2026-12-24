import { describe, expect, it } from "vitest";

import { pageIdentity } from "@/lib/opportunities/page-identity";
import { attributeStoryPages } from "@/lib/research/story-pages";
import type {
  Job,
  JobKind,
  JobStage,
  JobVerdict,
  PageJobVerdict,
  StoryMapPageTypeRule,
} from "@/lib/research/job-map";
import type { PlanContext } from "@/lib/plan/context";
import {
  analyzeHoles,
  currentMeasureForItem,
  demandForItem,
  urgencyForItem,
} from "@/lib/plan/holes";
import { buildPlanReadFromContext, buildPlanView, buildHolePreviewRecords } from "@/lib/plan/view";

const WINDOW_28 = { start: "2026-11-25", end: "2026-12-22" };
const WINDOW_90 = { start: "2026-09-24", end: "2026-12-22" };
const CRAWL_WINDOW = { start: "2026-12-24", end: "2026-12-24" };

function makeJob(input: {
  slug: string;
  stage?: JobStage;
  kind?: JobKind;
  fit?: Job["businessFit"];
  page?: string | null;
  segments?: string[];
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
      kind: input.kind ?? "market",
      intent: "commercial",
      relevance: "high",
      coverageKind: "product",
      offerKey: "Catalog",
      needTerms: [input.slug],
      localIntent: [],
      actionHint: "",
    },
    queries: [],
    page: input.page ?? null,
    segments: input.segments ?? [],
    reason: "Grounded in a supplied page.",
  };
}

function verdict(query: string, job: string | null, kind: JobVerdict["verdict"] = "demand"): JobVerdict {
  return { query, verdict: kind, job, reason: "" };
}

function pageJob(
  path: string,
  job: string | null,
  reason = "matches the job",
  note?: string
): PageJobVerdict {
  return { path, title: path, job, reason, ...(note ? { note } : {}) };
}

function url(path: string): string {
  return path.startsWith("http") ? path : `https://example.test${path}`;
}

type ContextInput = {
  segmentKeys?: string[];
  jobs: Job[];
  verdicts?: JobVerdict[];
  pageJobs?: PageJobVerdict[];
  pageTypeRules?: StoryMapPageTypeRule[];
  pages: string[];
  traffic?: Array<{ query: string; path: string; impressions: number }>;
  links?: Array<{ sourceUrl: string; targetUrl: string }>;
  /** Override AuditPage.internalLinks per path; defaults to the stored target count. */
  internalLinks?: Record<string, number>;
  redirects?: Array<{ from: string; to: string }>;
  clicksCurrent?: Record<string, number>;
  clicksPrevious?: Record<string, number>;
  impressionsCurrent?: Record<string, number>;
  queryImpressions?: Record<string, number>;
  volumes?: Record<string, number>;
  hasSearchConsole?: boolean;
};

function makeContext(input: ContextInput): PlanContext {
  const segmentKeys = input.segmentKeys ?? ["alpha", "beta"];
  const hasSearchConsole = input.hasSearchConsole !== false;
  const attribution = attributeStoryPages({
    jobMap: {
      jobs: input.jobs,
      verdicts: input.verdicts ?? [],
      pageTypeRules: input.pageTypeRules ?? [],
      excludePaths: [],
      pageJobs: input.pageJobs ?? [],
    },
    segmentKeys,
    pages: input.pages.map((path) => ({ url: url(path), path })),
    traffic: (input.traffic ?? []).map((row) => ({
      query: row.query,
      page: url(row.path),
      impressions: row.impressions,
    })),
  });
  const stats = (clicks: Record<string, number> | undefined, impressions: Record<string, number> | undefined) => {
    const map = new Map<string, { clicks: number; impressions: number }>();
    for (const [path, value] of Object.entries(clicks ?? {})) {
      map.set(pageIdentity(url(path)), { clicks: value, impressions: impressions?.[path] ?? 0 });
    }
    for (const [path, value] of Object.entries(impressions ?? {})) {
      const identity = pageIdentity(url(path));
      const current = map.get(identity) ?? { clicks: 0, impressions: 0 };
      current.impressions = value;
      map.set(identity, current);
    }
    return map;
  };
  const queryImpressions28 = new Map<string, number>();
  for (const [query, impressions] of Object.entries(input.queryImpressions ?? {})) {
    queryImpressions28.set(query.toLowerCase(), impressions);
  }
  const storedTargetsBySource = new Map<string, Set<string>>();
  for (const link of input.links ?? []) {
    const source = pageIdentity(url(link.sourceUrl));
    const targets = storedTargetsBySource.get(source) ?? new Set<string>();
    targets.add(url(link.targetUrl));
    storedTargetsBySource.set(source, targets);
  }
  const linkCoverage = new Map<string, { internalLinks: number; storedTargets: number }>();
  for (const path of input.pages) {
    const identity = pageIdentity(url(path));
    const storedTargets = storedTargetsBySource.get(identity)?.size ?? 0;
    linkCoverage.set(identity, {
      internalLinks: input.internalLinks?.[path] ?? storedTargets,
      storedTargets,
    });
  }
  return {
    siteId: "site-1",
    projectId: "project-1",
    storySegments: segmentKeys.map((key) => ({ key, name: key.toUpperCase() })),
    segmentKeys,
    segmentOrder: new Map(segmentKeys.map((key, index) => [key, index])),
    jobMap: {
      version: 1,
      proposedBy: "ai",
      model: "test-model",
      generatedAt: "2026-12-24T00:00:00.000Z",
      jobs: input.jobs,
      verdicts: input.verdicts ?? [],
      summary: null,
      pageTypeRules: input.pageTypeRules ?? [],
      excludePaths: [],
      pageJobs: input.pageJobs ?? [],
      retirements: [],
      newsQueries: [],
      counts: { queries: 0, sent: 0, assigned: 0, unassigned: 0, deferred: 0, judged: 0, carried: 0 },
    },
    crawl: { id: "crawl-1", window: CRAWL_WINDOW },
    attribution,
    attributionByPageIdentity: new Map(
      attribution.map((record) => [pageIdentity(record.url || record.path), record])
    ),
    links: (input.links ?? []).map((link) => ({
      sourceUrl: url(link.sourceUrl),
      targetUrl: url(link.targetUrl),
    })),
    linkCoverage,
    crawledPageIdentities: new Set(input.pages.map((path) => pageIdentity(url(path)))),
    redirects: new Map(
      (input.redirects ?? []).map((entry) => [pageIdentity(url(entry.from)), pageIdentity(url(entry.to))])
    ),
    hasSearchConsole,
    window28: hasSearchConsole ? WINDOW_28 : null,
    windowPrevious28: hasSearchConsole ? { start: "2026-10-28", end: "2026-11-24" } : null,
    window90: hasSearchConsole ? WINDOW_90 : null,
    pageStatsCurrent: hasSearchConsole ? stats(input.clicksCurrent, input.impressionsCurrent) : new Map(),
    pageStatsPrevious: hasSearchConsole ? stats(input.clicksPrevious, undefined) : new Map(),
    queryImpressions28: hasSearchConsole ? queryImpressions28 : new Map(),
    volumes: new Map(Object.entries(input.volumes ?? {}).map(([query, value]) => [query.toLowerCase(), value])),
    volumeWindow: hasSearchConsole ? null : { start: "2026-12-08", end: "2026-12-08" },
  };
}

describe("plan holes", () => {
  it("groups not_ranking pages by job, leaves action pages out, skips brand jobs and keeps a no-job page as its own item", () => {
    const jobs = [
      makeJob({ slug: "entry-job", stage: "compare", page: "/a", segments: ["beta", "alpha"] }),
      makeJob({ slug: "offer-alpha", stage: "buy", page: "/offer-a", segments: ["alpha"] }),
      makeJob({ slug: "offer-beta", stage: "buy", page: "/offer-b", segments: ["beta"] }),
      makeJob({ slug: "brand", kind: "brand", stage: "research", page: "/about", segments: ["alpha", "beta"] }),
    ];
    const ctx = makeContext({
      jobs,
      pageJobs: [pageJob("/a2", "entry-job")],
      pageTypeRules: [{ type: "action", pattern: "/contact" }],
      pages: ["/", "/a", "/a2", "/about", "/contact", "/offer-a", "/offer-b"],
      links: [
        { sourceUrl: "/about", targetUrl: "/offer-a" },
        { sourceUrl: "/", targetUrl: "/offer-a" },
      ],
    });
    const { holesByKey } = analyzeHoles(ctx);
    const jobItem = holesByKey.get("not_ranking:job:entry-job");
    expect(jobItem).toEqual({
      key: "not_ranking:job:entry-job",
      hole: "not_ranking",
      segment: "alpha",
      role: "guide",
      targetUrl: null,
      newPage: false,
      jobSlug: "entry-job",
      pages: ["https://example.test/a", "https://example.test/a2"],
      measure: "not_ranking_pages",
      value: 2,
      baseline: { value: 2, window: CRAWL_WINDOW, source: "crawl:crawl-1" },
      doneWhen: "0 not-ranking pages (action pages excluded)",
    });
    expect(holesByKey.get("not_ranking:https://example.test/")).toMatchObject({
      hole: "not_ranking",
      segment: "alpha",
      role: "entry",
      targetUrl: "https://example.test/",
      value: 1,
    });
    expect(holesByKey.has("not_ranking:job:brand")).toBe(false);
    // The action page is left out of the not_ranking measure entirely.
    expect([...holesByKey.keys()].some((key) => key.includes("/contact"))).toBe(false);
  });

  it("measures wrong_audience by the highest own-segment share and off_story by 28-day clicks with no segment", () => {
    const jobs = [
      makeJob({ slug: "alpha-job", stage: "compare", page: "/a", segments: ["alpha"] }),
      makeJob({ slug: "beta-job", stage: "buy", page: "/b", segments: ["beta"] }),
    ];
    const ctx = makeContext({
      jobs,
      verdicts: [verdict("alpha query", "alpha-job"), verdict("beta query", "beta-job")],
      pageJobs: [pageJob("/orphan", null, "no_job", "Travellers looking for a beach guide.")],
      pages: ["/a", "/b", "/orphan"],
      traffic: [
        { query: "alpha query", path: "/a", impressions: 2 },
        { query: "beta query", path: "/a", impressions: 8 },
      ],
      clicksCurrent: { "/orphan": 7 },
    });
    const analysis = analyzeHoles(ctx);
    expect(analysis.holesByKey.get("wrong_audience:https://example.test/a")).toMatchObject({
      hole: "wrong_audience",
      segment: "alpha",
      role: "guide",
      targetUrl: "https://example.test/a",
      measure: "wrong_audience_share",
      value: 0.2,
      baseline: { value: 0.2, window: WINDOW_90, source: "search_console:keyword" },
      doneWhen: "page status is ranking",
    });
    expect(analysis.holesByKey.get("off_story:https://example.test/orphan")).toMatchObject({
      hole: "off_story",
      segment: null,
      role: "entry",
      targetUrl: "https://example.test/orphan",
      measure: "off_story_clicks_28d",
      value: 7,
      baseline: { value: 7, window: WINDOW_28, source: "search_console:page" },
    });

    const records = buildHolePreviewRecords(ctx, { projectId: "project-1", siteId: "site-1" });
    const preview = buildPlanReadFromContext(ctx, records);
    const outside = preview.outside.find((item) => item.key === "off_story:https://example.test/orphan");
    expect(outside?.pages[0]?.reason).toBe("Travellers looking for a beach guide.");
  });

  it("finds missing_page jobs only for serves jobs with demand and a segment, and never for brand jobs", () => {
    const jobs = [
      makeJob({ slug: "missing-job", stage: "buy", page: null, segments: ["alpha"] }),
      makeJob({ slug: "covered-job", stage: "compare", page: "/c", segments: ["alpha"] }),
      makeJob({ slug: "no-demand", stage: "buy", page: null, segments: ["alpha"] }),
      makeJob({ slug: "brand", kind: "brand", stage: "research", page: null, segments: ["alpha", "beta"] }),
      makeJob({ slug: "offer-beta", stage: "buy", page: "/offer-b", segments: ["beta"] }),
      makeJob({ slug: "not-served", stage: "buy", fit: "does_not_serve", page: null, segments: ["alpha"] }),
    ];
    const ctx = makeContext({
      jobs,
      verdicts: [
        verdict("missing query", "missing-job"),
        verdict("covered query", "covered-job"),
        verdict("brand query", "brand"),
        verdict("not served query", "not-served"),
      ],
      pages: ["/c", "/offer-b"],
      queryImpressions: { "missing query": 30 },
    });
    const analysis = analyzeHoles(ctx);
    expect(analysis.holesByKey.get("missing_page:job:missing-job")).toMatchObject({
      hole: "missing_page",
      segment: "alpha",
      role: "offer",
      newPage: true,
      jobSlug: "missing-job",
      pages: [],
      measure: "demand_query_impressions_28d",
      value: 30,
      baseline: { value: 30, window: WINDOW_28, source: "search_console:keyword" },
      doneWhen: "an indexable page has the job in intentJobs",
    });
    expect(analysis.holesByKey.has("missing_page:job:covered-job")).toBe(false);
    expect(analysis.holesByKey.has("missing_page:job:no-demand")).toBe(false);
    expect(analysis.holesByKey.has("missing_page:job:brand")).toBe(false);
    expect(analysis.holesByKey.has("missing_page:job:not-served")).toBe(false);
    // Alpha has no offer page; beta is served by offer-beta.
    expect(analysis.holesByKey.get("missing_page:segment:alpha")).toMatchObject({
      hole: "missing_page",
      segment: "alpha",
      role: "offer",
      newPage: true,
      jobSlug: null,
      measure: "segment_offer_pages",
      value: 0,
      baseline: { value: 0, window: CRAWL_WINDOW, source: "crawl:crawl-1" },
      doneWhen: "at least 1 offer page serves the segment",
    });
    expect(analysis.holesByKey.has("missing_page:segment:beta")).toBe(false);
  });

  it("finds no_next_step through one redirect hop and page-identity matching, only for a shared segment and a later role", () => {
    const jobs = [
      makeJob({ slug: "entry-alpha", stage: "research", page: "/a", segments: ["alpha"] }),
      makeJob({ slug: "offer-alpha", stage: "buy", page: "/offer-a", segments: ["alpha"] }),
      makeJob({ slug: "offer-beta", stage: "buy", page: "/offer-b", segments: ["beta"] }),
    ];
    const ctx = makeContext({
      jobs,
      pageJobs: [pageJob("/a2", "entry-alpha")],
      pageTypeRules: [{ type: "action", pattern: "/contact" }],
      pages: ["/", "/a", "/a2", "/offer-a", "/offer-b", "/contact"],
      links: [
        // Different segment: does not count as a next step for alpha.
        { sourceUrl: "/a", targetUrl: "/offer-b" },
        // One redirect hop plus a trailing-slash URL spelling.
        { sourceUrl: "/a2", targetUrl: "/old-offer/" },
        { sourceUrl: "/", targetUrl: "/contact" },
      ],
      redirects: [{ from: "/old-offer", to: "/offer-a" }],
    });
    const analysis = analyzeHoles(ctx);
    expect(analysis.holesByKey.get("no_next_step:job:entry-alpha")).toMatchObject({
      hole: "no_next_step",
      segment: "alpha",
      role: "entry",
      jobSlug: "entry-alpha",
      pages: ["https://example.test/a"],
      measure: "no_next_step_pages",
      value: 1,
      baseline: { value: 1, window: CRAWL_WINDOW, source: "crawl:crawl-1" },
      doneWhen: "0 pages with no next step",
    });
    expect(analysis.holesByKey.has("no_next_step:https://example.test/")).toBe(false);
    expect(analysis.holesByKey.has("no_next_step:https://example.test/offer-a")).toBe(false);
    expect(analysis.holesByKey.has("no_next_step:https://example.test/contact")).toBe(false);
  });

  it("needs complete stored links for no_next_step; incomplete pages are unknown and get no item", () => {
    const jobs = [
      makeJob({ slug: "entry-alpha", stage: "research", page: "/complete", segments: ["alpha"] }),
      makeJob({ slug: "partial-job", stage: "research", page: "/partial", segments: ["alpha"] }),
      makeJob({ slug: "partial-with-step", stage: "research", page: "/partial-step", segments: ["alpha"] }),
      makeJob({ slug: "zero-links", stage: "research", page: "/zero", segments: ["alpha"] }),
      makeJob({ slug: "offer-alpha", stage: "buy", page: "/offer-a", segments: ["alpha"] }),
    ];
    const ctx = makeContext({
      jobs,
      pages: ["/complete", "/partial", "/partial-step", "/zero", "/offer-a"],
      links: [{ sourceUrl: "/partial-step", targetUrl: "/offer-a" }],
      internalLinks: {
        "/complete": 0,
        "/partial": 7,
        "/partial-step": 9,
        "/zero": 0,
        "/offer-a": 0,
      },
    });
    const analysis = analyzeHoles(ctx);
    expect(analysis.holesByKey.get("no_next_step:job:entry-alpha")).toMatchObject({
      pages: ["https://example.test/complete"],
      value: 1,
    });
    // Complete links and no next step, including internalLinks 0, is a hole.
    expect(analysis.holesByKey.get("no_next_step:job:zero-links")).toMatchObject({
      pages: ["https://example.test/zero"],
      value: 1,
    });
    // Incomplete stored links and no next step: unknown, so no item.
    expect(analysis.holesByKey.has("no_next_step:job:partial-job")).toBe(false);
    expect(
      analysis.unknownByIdentity.has(pageIdentity("https://example.test/partial"))
    ).toBe(true);
    // A stored next step counts even when links are incomplete.
    expect(analysis.holesByKey.has("no_next_step:job:partial-with-step")).toBe(false);
    expect(
      analysis.unknownByIdentity.has(pageIdentity("https://example.test/partial-step"))
    ).toBe(false);
    const read = buildPlanReadFromContext(ctx, buildHolePreviewRecords(ctx, { projectId: "project-1", siteId: "site-1" }));
    expect(read.linkCoverage).toEqual({
      pagesWithSegments: 5,
      complete: 3,
      linksNotStored: 2,
      linksOutsideCrawl: 0,
    });
  });

  it("treats complete links whose target is outside the crawl as unknown, while a crawled next step still counts", () => {
    const jobs = [
      makeJob({ slug: "entry-outside", stage: "research", page: "/a", segments: ["alpha"] }),
      makeJob({ slug: "entry-mixed", stage: "research", page: "/b", segments: ["alpha"] }),
      makeJob({ slug: "entry-inside", stage: "research", page: "/c", segments: ["alpha"] }),
      makeJob({ slug: "offer-alpha", stage: "buy", page: "/offer-a", segments: ["alpha"] }),
    ];
    const ctx = makeContext({
      jobs,
      pages: ["/a", "/b", "/c", "/offer-a"],
      links: [
        { sourceUrl: "/a", targetUrl: "/missing" },
        { sourceUrl: "/b", targetUrl: "/missing" },
        { sourceUrl: "/b", targetUrl: "/offer-a" },
        { sourceUrl: "/c", targetUrl: "/a" },
      ],
    });
    const analysis = analyzeHoles(ctx);
    // Complete links, but a target outside the crawl: unknown, so no item.
    expect(analysis.holesByKey.has("no_next_step:job:entry-outside")).toBe(false);
    expect(analysis.unknownByIdentity.has(pageIdentity("https://example.test/a"))).toBe(true);
    // A crawled next step still counts, even with another target outside the crawl.
    expect(analysis.holesByKey.has("no_next_step:job:entry-mixed")).toBe(false);
    expect(analysis.unknownByIdentity.has(pageIdentity("https://example.test/b"))).toBe(false);
    // Every target is in the crawl and no target is a later role: a hole.
    expect(analysis.holesByKey.get("no_next_step:job:entry-inside")).toMatchObject({
      pages: ["https://example.test/c"],
      value: 1,
    });
    expect(analysis.holesByKey.get("no_next_step:job:offer-alpha")).toMatchObject({
      pages: ["https://example.test/offer-a"],
      value: 1,
    });
    const read = buildPlanReadFromContext(ctx, buildHolePreviewRecords(ctx, { projectId: "project-1", siteId: "site-1" }));
    expect(read.linkCoverage).toEqual({
      pagesWithSegments: 4,
      complete: 2,
      linksNotStored: 0,
      linksOutsideCrawl: 2,
    });
  });

  it("labels demand measured, estimate or absent and computes urgency as floored click loss", () => {
    const withSc = makeContext({
      jobs: [makeJob({ slug: "buy-alpha", stage: "buy", page: "/offer-a", segments: ["alpha"] })],
      verdicts: [verdict("alpha query", "buy-alpha")],
      pages: ["/offer-a"],
      impressionsCurrent: { "/offer-a": 40 },
      clicksCurrent: { "/offer-a": 3 },
      clicksPrevious: { "/offer-a": 10 },
      queryImpressions: { "alpha query": 55 },
    });
    const jobDemand = demandForItem(withSc, {
      key: "missing_page:job:buy-alpha",
      hole: "missing_page",
      targetUrl: null,
      jobSlug: "buy-alpha",
      newPage: true,
    });
    expect(jobDemand).toEqual({ value: 55, label: "measured", source: "search_console" });
    expect(urgencyForItem(withSc, ["/offer-a"])).toBe(7);
    expect(
      demandForItem(withSc, {
        key: "not_ranking:https://example.test/offer-a",
        hole: "not_ranking",
        targetUrl: "https://example.test/offer-a",
        jobSlug: null,
        newPage: false,
      })
    ).toEqual({ value: 40, label: "measured", source: "search_console" });

    const withoutSc = makeContext({
      jobs: [makeJob({ slug: "buy-alpha", stage: "buy", page: "/offer-a", segments: ["alpha"] })],
      verdicts: [verdict("alpha query", "buy-alpha")],
      pages: ["/offer-a"],
      hasSearchConsole: false,
      volumes: { "alpha query": 90 },
    });
    expect(
      demandForItem(withoutSc, {
        key: "missing_page:job:buy-alpha",
        hole: "missing_page",
        targetUrl: null,
        jobSlug: "buy-alpha",
        newPage: true,
      })
    ).toEqual({ value: 90, label: "estimate", source: "keyword_volume" });
    expect(urgencyForItem(withoutSc, ["/offer-a"])).toBe(0);

    const absent = makeContext({
      jobs: [makeJob({ slug: "buy-alpha", stage: "buy", page: "/offer-a", segments: ["alpha"] })],
      verdicts: [verdict("alpha query", "buy-alpha")],
      pages: ["/offer-a"],
      hasSearchConsole: false,
      volumes: {},
    });
    expect(
      demandForItem(absent, {
        key: "missing_page:job:buy-alpha",
        hole: "missing_page",
        targetUrl: null,
        jobSlug: "buy-alpha",
        newPage: true,
      })
    ).toEqual({ value: null, label: "absent", source: "none" });
  });

  it("computes current measure for a stored item whose hole is gone", () => {
    const jobs = [makeJob({ slug: "entry-alpha", stage: "compare", page: "/a", segments: ["alpha"] })];
    const ctx = makeContext({
      jobs,
      pages: ["/a"],
      clicksCurrent: { "/a": 4 },
    });
    const analysis = analyzeHoles(ctx);
    expect(
      currentMeasureForItem(ctx, analysis, {
        key: "wrong_audience:https://example.test/a",
        hole: "wrong_audience",
        targetUrl: "https://example.test/a",
        jobSlug: null,
        newPage: false,
      })
    ).toBe(0);
    expect(
      currentMeasureForItem(ctx, analysis, {
        key: "off_story:https://example.test/a",
        hole: "off_story",
        targetUrl: "https://example.test/a",
        jobSlug: null,
        newPage: false,
      })
    ).toBe(4);
  });
});

describe("plan preview view", () => {
  it("builds proposed hole records with the current segment and baseline", () => {
    const jobs = [
      makeJob({ slug: "entry-alpha", stage: "compare", page: "/a", segments: ["beta", "alpha"] }),
      makeJob({ slug: "offer-alpha", stage: "buy", page: "/offer-a", segments: ["alpha"] }),
      makeJob({ slug: "offer-beta", stage: "buy", page: "/offer-b", segments: ["beta"] }),
    ];
    const ctx = makeContext({
      jobs,
      pages: ["/a", "/offer-a", "/offer-b"],
      links: [
        { sourceUrl: "/a", targetUrl: "/offer-a" },
        { sourceUrl: "/offer-a", targetUrl: "/a" },
        { sourceUrl: "/offer-b", targetUrl: "/a" },
      ],
    });
    const records = buildHolePreviewRecords(ctx, { projectId: "project-1", siteId: "site-1" });
    const views = buildPlanView(ctx, records);
    const item = views.find((view) => view.key === "not_ranking:job:entry-alpha");
    expect(item).toMatchObject({
      segment: "alpha",
      segmentName: "ALPHA",
      role: "guide",
      status: "proposed",
      baseline: { value: 1, window: CRAWL_WINDOW, source: "crawl:crawl-1" },
    });
    const read = buildPlanReadFromContext(ctx, records);
    expect(read.slots.find((slot) => slot.path === "/a")).toMatchObject({
      segment: "alpha",
      role: "guide",
      status: "not_ranking",
      newPage: false,
    });
  });
});
