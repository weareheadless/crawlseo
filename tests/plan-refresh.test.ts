import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  loadPlanContext: vi.fn(),
}));

vi.mock("@/lib/plan/context", () => ({
  loadPlanContext: mocks.loadPlanContext,
}));

import { pageIdentity } from "@/lib/opportunities/page-identity";
import { attributeStoryPages } from "@/lib/research/story-pages";
import type { Job, JobMap } from "@/lib/research/job-map";
import type { PlanContext } from "@/lib/plan/context";
import { refreshPlanForSite } from "@/lib/plan/refresh";
import { readPlanForSite } from "@/lib/plan/read";

function job(slug: string, page: string, segment: string): Job {
  return {
    slug,
    statement: `I want ${slug}`,
    who: "buyer",
    stage: "buy",
    language: "en",
    market: { scope: "international", places: [] },
    businessFit: "serves",
    topic: {
      name: slug,
      kind: "market",
      intent: "commercial",
      relevance: "high",
      coverageKind: "product",
      offerKey: "Catalog",
      needTerms: [slug],
      localIntent: [],
      actionHint: "",
    },
    queries: [],
    page,
    segments: [segment],
    reason: "Grounded in a supplied page.",
  };
}

function context(): PlanContext {
  const jobs = [
    job("job-a", "/a", "alpha"),
    job("job-b", "/b", "beta"),
    job("job-d", "/d", "alpha"),
    job("job-e", "/e", "beta"),
  ];
  const jobMap: JobMap = {
    version: 1,
    proposedBy: "ai",
    model: "test-model",
    generatedAt: "2026-12-24T00:00:00.000Z",
    jobs,
    verdicts: [],
    summary: null,
    pageTypeRules: [{ type: "action", pattern: "/contact" }],
    excludePaths: [],
    pageJobs: [],
    newsQueries: [],
    counts: { queries: 0, sent: 0, assigned: 0, unassigned: 0, deferred: 0, judged: 0, carried: 0 },
  };
  const segmentKeys = ["alpha", "beta"];
  const pages = ["/a", "/b", "/d", "/e", "/contact"].map((path) => ({ url: `https://example.test${path}`, path }));
  const attribution = attributeStoryPages({ jobMap, segmentKeys, pages, traffic: [] });
  return {
    siteId: "site-1",
    projectId: "project-1",
    storySegments: segmentKeys.map((key) => ({ key, name: key })),
    segmentKeys,
    segmentOrder: new Map(segmentKeys.map((key, index) => [key, index])),
    jobMap,
    crawl: { id: "crawl-1", window: { start: "2026-12-24", end: "2026-12-24" } },
    attribution,
    attributionByPageIdentity: new Map(
      attribution.map((record) => [pageIdentity(record.url || record.path), record])
    ),
    links: ["/a", "/b", "/d", "/e"].map((path) => ({
      sourceUrl: `https://example.test${path}`,
      targetUrl: "https://example.test/contact",
    })),
    linkCoverage: new Map(
      pages.map((page) => [
        pageIdentity(page.url),
        {
          internalLinks: page.path === "/contact" ? 0 : 1,
          storedTargets: page.path === "/contact" ? 0 : 1,
        },
      ])
    ),
    crawledPageIdentities: new Set(pages.map((page) => pageIdentity(page.url))),
    redirects: new Map(),
    hasSearchConsole: true,
    window28: { start: "2026-11-25", end: "2026-12-22" },
    windowPrevious28: { start: "2026-10-28", end: "2026-11-24" },
    window90: { start: "2026-09-24", end: "2026-12-22" },
    pageStatsCurrent: new Map(),
    pageStatsPrevious: new Map(),
    queryImpressions28: new Map(),
    volumes: new Map(),
    volumeWindow: null,
  };
}

type StoredItem = {
  id: string;
  projectId: string;
  siteId: string;
  reviewId: string | null;
  key: string;
  segment: string | null;
  role: string;
  targetUrl: string | null;
  newPage: boolean;
  jobSlug: string | null;
  pages: unknown;
  source: string;
  hole: string | null;
  measure: string;
  baseline: unknown;
  doneWhen: string;
  status: string;
  decidedBy: string | null;
  decidedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

function item(overrides: Partial<StoredItem> & { id: string; key: string }): StoredItem {
  return {
    projectId: "project-1",
    siteId: "site-1",
    reviewId: null,
    segment: "alpha",
    role: "offer",
    targetUrl: null,
    newPage: false,
    jobSlug: null,
    pages: [],
    source: "hole",
    hole: "not_ranking",
    measure: "not_ranking_pages",
    baseline: { value: 1, window: { start: "2026-12-01", end: "2026-12-01" }, source: "crawl:old" },
    doneWhen: "0",
    status: "proposed",
    decidedBy: null,
    decidedAt: null,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-01T00:00:00Z"),
    ...overrides,
  };
}

function fakePlanDb(items: StoredItem[]) {
  const rows = [...items];
  const findMany = vi.fn(async () => [...rows]);
  const create = vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
    const row = {
      id: `new-${rows.length + 1}`,
      projectId: String(data.projectId),
      siteId: String(data.siteId),
      reviewId: null,
      key: String(data.key),
      segment: (data.segment as string | null) ?? null,
      role: String(data.role),
      targetUrl: (data.targetUrl as string | null) ?? null,
      newPage: Boolean(data.newPage),
      jobSlug: (data.jobSlug as string | null) ?? null,
      pages: data.pages,
      source: String(data.source),
      hole: (data.hole as string | null) ?? null,
      measure: String(data.measure),
      baseline: data.baseline,
      doneWhen: String(data.doneWhen),
      status: String(data.status),
      decidedBy: null,
      decidedAt: null,
      createdAt: new Date("2026-12-24T00:00:00Z"),
      updatedAt: new Date("2026-12-24T00:00:00Z"),
    } as StoredItem;
    rows.push(row);
    return row;
  });
  const update = vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
    const row = rows.find((entry) => entry.id === where.id);
    if (!row) throw new Error("missing row");
    Object.assign(row, data);
    return row;
  });
  return {
    db: {
      site: {
        findUnique: vi.fn(async () => ({ id: "site-1", projectId: "project-1" })),
      },
      planItem: { findMany, create, update },
    } as never,
    rows,
    findMany,
    create,
    update,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadPlanContext.mockResolvedValue({ ok: true, context: context() });
});

describe("plan refresh", () => {
  it("creates new hole items, updates open items without changing the baseline, and completes open items whose hole is gone", async () => {
    const existing = [
      item({
        id: "a",
        key: "not_ranking:job:job-a",
        segment: "beta",
        role: "entry",
        pages: ["old"],
        baseline: { value: 99, window: { start: "2026-01-01", end: "2026-01-01" }, source: "crawl:old" },
      }),
      item({ id: "b", key: "not_ranking:job:job-b", status: "dismissed", jobSlug: "job-b" }),
      item({ id: "g", key: "not_ranking:job:gone", status: "accepted", jobSlug: "gone" }),
      item({ id: "z", key: "not_ranking:job:job-e", status: "done", jobSlug: "job-e" }),
      item({
        id: "r",
        key: "missing_page:job:review-job",
        source: "review",
        hole: "missing_page",
        status: "proposed",
        jobSlug: "review-job",
      }),
    ];
    const fake = fakePlanDb(existing);
    const result = await refreshPlanForSite(fake.db, "site-1", { now: new Date("2026-12-24T00:00:00Z") });
    expect(result).toEqual({
      status: "refreshed",
      reason: null,
      holes: 4,
      created: 1,
      updated: 1,
      completed: 1,
      skippedDismissed: 1,
      skippedDone: 1,
    });
    expect(fake.create).toHaveBeenCalledTimes(1);
    const created = fake.rows.find((row) => row.key === "not_ranking:job:job-d");
    expect(created).toMatchObject({
      status: "proposed",
      source: "hole",
      segment: "alpha",
      role: "offer",
      pages: ["https://example.test/d"],
      baseline: { value: 1, window: { start: "2026-12-24", end: "2026-12-24" }, source: "crawl:crawl-1" },
    });

    const updatedA = fake.rows.find((row) => row.id === "a")!;
    expect(updatedA.segment).toBe("alpha");
    expect(updatedA.role).toBe("offer");
    expect(updatedA.pages).toEqual(["https://example.test/a"]);
    expect(updatedA.status).toBe("proposed");
    expect(updatedA.baseline).toEqual({
      value: 99,
      window: { start: "2026-01-01", end: "2026-01-01" },
      source: "crawl:old",
    });

    const dismissed = fake.rows.find((row) => row.id === "b")!;
    expect(dismissed.status).toBe("dismissed");
    expect(dismissed.segment).toBe("alpha");
    expect(dismissed.pages).toEqual([]);
    expect(dismissed.baseline).toEqual(existing[1]!.baseline);

    expect(fake.rows.find((row) => row.id === "g")!.status).toBe("done");
    expect(fake.rows.find((row) => row.id === "z")!.status).toBe("done");
    expect(fake.rows.find((row) => row.id === "r")!.status).toBe("proposed");
    expect(fake.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "g" }, data: { status: "done" } })
    );
  });

  it("never closes an open no_next_step item while its page's link evidence is unknown", async () => {
    const ctx = context();
    ctx.links = ctx.links.filter((link) => !link.sourceUrl.endsWith("/a"));
    ctx.linkCoverage.set(pageIdentity("https://example.test/a"), {
      internalLinks: 3,
      storedTargets: 0,
    });
    mocks.loadPlanContext.mockResolvedValue({ ok: true, context: ctx });
    const fake = fakePlanDb([
      item({
        id: "n",
        key: "no_next_step:job:job-a",
        hole: "no_next_step",
        jobSlug: "job-a",
        pages: ["https://example.test/a"],
      }),
    ]);
    const result = await refreshPlanForSite(fake.db, "site-1", { now: new Date("2026-12-24T00:00:00Z") });
    expect(result.status).toBe("refreshed");
    expect(result.completed).toBe(0);
    expect(fake.rows[0]!.status).toBe("proposed");
    expect(fake.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "n" }, data: { status: "done" } })
    );
  });

  it("never closes an open no_next_step item while a target is outside the crawl", async () => {
    const ctx = context();
    ctx.links = ctx.links.filter((link) => !link.sourceUrl.endsWith("/a"));
    ctx.links.push({
      sourceUrl: "https://example.test/a",
      targetUrl: "https://example.test/outside-action",
    });
    mocks.loadPlanContext.mockResolvedValue({ ok: true, context: ctx });
    const fake = fakePlanDb([
      item({
        id: "n",
        key: "no_next_step:job:job-a",
        hole: "no_next_step",
        jobSlug: "job-a",
        pages: ["https://example.test/a"],
      }),
    ]);
    const result = await refreshPlanForSite(fake.db, "site-1", { now: new Date("2026-12-24T00:00:00Z") });
    expect(result.status).toBe("refreshed");
    expect(result.completed).toBe(0);
    expect(fake.rows[0]!.status).toBe("proposed");
  });

  it("leaves existing open items alone when there is no trusted story or story map", async () => {
    mocks.loadPlanContext.mockResolvedValue({
      ok: false,
      code: "no_trusted_story",
      reason: "No trusted story.",
    });
    const fake = fakePlanDb([item({ id: "a", key: "not_ranking:job:job-a", status: "accepted" })]);
    const result = await refreshPlanForSite(fake.db, "site-1");
    expect(result.status).toBe("no_trusted_story");
    expect(result.reason).toContain("No trusted story");
    expect(fake.findMany).not.toHaveBeenCalled();
    expect(fake.create).not.toHaveBeenCalled();
    expect(fake.update).not.toHaveBeenCalled();
  });
});

describe("plan read", () => {
  it("returns an empty plan with the reason and does not query items when there is no trusted story", async () => {
    mocks.loadPlanContext.mockResolvedValue({
      ok: false,
      code: "no_trusted_story",
      reason: "No trusted story.",
    });
    const fake = fakePlanDb([item({ id: "a", key: "not_ranking:job:job-a" })]);
    const result = await readPlanForSite(fake.db, "site-1", { now: new Date("2026-12-24T00:00:00Z") });
    expect(result.reasonCode).toBe("no_trusted_story");
    expect(result.reason).toBe("No trusted story.");
    expect(result.items).toEqual([]);
    expect(result.plan).toEqual([]);
    expect(result.outside).toEqual([]);
    expect(fake.findMany).not.toHaveBeenCalled();
  });

  it("reads stored items in plan order and keeps off_story items outside the plan", async () => {
    const fake = fakePlanDb([
      item({
        id: "offer",
        key: "not_ranking:job:job-a",
        jobSlug: "job-a",
        pages: ["https://example.test/a"],
      }),
      item({
        id: "off",
        key: "off_story:https://example.test/off",
        hole: "off_story",
        segment: null,
        role: "entry",
        targetUrl: "https://example.test/off",
        pages: ["https://example.test/off"],
      }),
    ]);
    const result = await readPlanForSite(fake.db, "site-1", { now: new Date("2026-12-24T00:00:00Z") });
    expect(result.reason).toBeNull();
    expect(result.plan.map((row) => row.key)).toEqual(["not_ranking:job:job-a"]);
    expect(result.outside.map((row) => row.key)).toEqual(["off_story:https://example.test/off"]);
    expect(result.items.map((row) => row.key)).toEqual([
      "not_ranking:job:job-a",
      "off_story:https://example.test/off",
    ]);
  });
});
