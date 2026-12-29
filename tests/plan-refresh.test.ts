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
import { formatPlanCollision, refreshPlanForSite } from "@/lib/plan/refresh";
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
    retirements: [],
    newsQueries: [],
    counts: { queries: 0, sent: 0, assigned: 0, unassigned: 0, deferred: 0, judged: 0, carried: 0 },
  };
  const segmentKeys = ["alpha", "beta"];
  const pages = ["/a", "/b", "/d", "/e", "/contact", "/u"].map((path) => ({ url: `https://example.test${path}`, path }));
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
          internalLinks: page.path === "/contact" || page.path === "/u" ? 0 : 1,
          storedTargets: page.path === "/contact" || page.path === "/u" ? 0 : 1,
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

function fakePlanDb(
  items: StoredItem[],
  site: {
    id: string;
    projectId: string | null;
    domain?: string;
    retiredAt?: Date | null;
    project?: { retiredAt: Date | null } | null;
  } = { id: "site-1", projectId: "project-1" }
) {
  const rows = [...items];
  const findMany = vi.fn(async ({ where }: { where: { projectId?: string; siteId: string } }) =>
    rows.filter((row) =>
      row.siteId === where.siteId && (!where.projectId || row.projectId === where.projectId)
    )
  );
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
  const update = vi.fn(async ({
    where,
    data,
  }: {
    where: { id: string; projectId: string; siteId: string };
    data: Record<string, unknown>;
  }) => {
    const row = rows.find((entry) =>
      entry.id === where.id && entry.projectId === where.projectId && entry.siteId === where.siteId
    );
    if (!row) throw new Error("missing row");
    Object.assign(row, data);
    return row;
  });
  const remove = vi.fn(async ({ where }: { where: { id: string; projectId: string; siteId: string } }) => {
    const index = rows.findIndex((entry) =>
      entry.id === where.id && entry.projectId === where.projectId && entry.siteId === where.siteId
    );
    if (index === -1) throw new Error("missing row");
    const [row] = rows.splice(index, 1);
    return row;
  });
  return {
    db: {
      site: {
        findUnique: vi.fn(async () => site),
      },
      planItem: { findMany, create, update, delete: remove },
    } as never,
    rows,
    findMany,
    create,
    update,
    remove,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadPlanContext.mockResolvedValue({ ok: true, context: context() });
});

describe("plan refresh", () => {
  it("creates new hole items, updates open items without changing the baseline, completes accepted items whose hole is gone and reopens a recurring hole", async () => {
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
      closed: 0,
      reopened: 1,
      skippedDismissed: 1,
      skippedDone: 0,
      collisions: [],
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
    // The legacy done row without an accepted decision reopens as proposed
    // when its hole recurs.
    expect(fake.rows.find((row) => row.id === "z")!.status).toBe("proposed");
    expect(fake.rows.find((row) => row.id === "r")!.status).toBe("proposed");
    expect(fake.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "g", projectId: "project-1", siteId: "site-1" },
        data: { status: "done" },
      })
    );
    expect(fake.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "z", projectId: "project-1", siteId: "site-1" },
        data: expect.objectContaining({ status: "proposed", decidedBy: null, decidedAt: null }),
      })
    );
  });

  it("closes a proposed item whose hole is gone as no longer detected, never done; accepted items whose hole is gone become done", async () => {
    const fake = fakePlanDb([
      item({
        id: "proposed-gone",
        key: "not_ranking:job:gone",
        status: "proposed",
        jobSlug: "gone",
      }),
      item({
        id: "accepted-gone",
        key: "missing_page:job:gone-review",
        hole: "missing_page",
        status: "accepted",
        decidedBy: "Alice",
        decidedAt: new Date("2026-12-03T10:00:00Z"),
        jobSlug: "gone-review",
      }),
      item({
        id: "legacy-done-gone",
        key: "not_ranking:job:gone-legacy",
        status: "done",
        decidedBy: null,
        jobSlug: "gone-legacy",
      }),
      item({
        id: "accepted-done-gone",
        key: "not_ranking:job:gone-done",
        status: "done",
        decidedBy: "Bob",
        decidedAt: new Date("2026-11-20T10:00:00Z"),
        jobSlug: "gone-done",
      }),
      item({
        id: "proposed-gone-review",
        key: "missing_page:job:gone-review-two",
        hole: "missing_page",
        status: "proposed",
        jobSlug: "gone-review-two",
      }),
    ]);
    const result = await refreshPlanForSite(fake.db, "site-1", { now: new Date("2026-12-24T00:00:00Z") });
    expect(result.status).toBe("refreshed");
    expect(fake.rows.find((row) => row.id === "proposed-gone")!.status).toBe("closed");
    expect(fake.rows.find((row) => row.id === "proposed-gone-review")!.status).toBe("closed");
    expect(fake.rows.find((row) => row.id === "accepted-gone")!.status).toBe("done");
    // A legacy done row nobody accepted is closed as no longer detected.
    expect(fake.rows.find((row) => row.id === "legacy-done-gone")!.status).toBe("closed");
    // An accepted item whose check still passes stays done.
    expect(fake.rows.find((row) => row.id === "accepted-done-gone")!.status).toBe("done");
    expect(result.closed).toBe(3);
    expect(result.completed).toBe(1);
    expect(result.skippedDone).toBe(1);
  });

  it("reopens a done accepted item as accepted and a closed item as proposed when the hole recurs", async () => {
    const fake = fakePlanDb([
      item({
        id: "done-accepted-recurring",
        key: "not_ranking:job:job-a",
        status: "done",
        decidedBy: "Alice",
        decidedAt: new Date("2026-12-03T10:00:00Z"),
        jobSlug: "job-a",
      }),
      item({
        id: "closed-recurring",
        key: "not_ranking:job:job-b",
        status: "closed",
        decidedBy: null,
        jobSlug: "job-b",
      }),
    ]);
    const result = await refreshPlanForSite(fake.db, "site-1", { now: new Date("2026-12-24T00:00:00Z") });
    expect(result.status).toBe("refreshed");
    const done = fake.rows.find((row) => row.id === "done-accepted-recurring")!;
    expect(done.status).toBe("accepted");
    expect(done.decidedBy).toBe("Alice");
    const closed = fake.rows.find((row) => row.id === "closed-recurring")!;
    expect(closed.status).toBe("proposed");
    expect(result.reopened).toBe(2);
    expect(result.completed).toBe(0);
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

  it("moves open items through a retirement chain to the job that exists now, keeping status, decision and baseline", async () => {
    const ctx = context();
    ctx.jobMap.jobs = ctx.jobMap.jobs.filter((entry) => entry.slug !== "job-a");
    ctx.jobMap.retirements = [
      { slug: "oldest-job", successor: "job-a", retiredAt: "2026-11-01T00:00:00.000Z", reason: "First merge." },
      { slug: "job-a", successor: "job-b", retiredAt: "2026-12-24T00:00:00.000Z", reason: "Second merge." },
    ];
    mocks.loadPlanContext.mockResolvedValue({ ok: true, context: ctx });
    const acceptedBaseline = { value: 7, window: { start: "2026-11-01", end: "2026-11-01" }, source: "crawl:old" };
    const proposedBaseline = { value: 3, window: { start: "2026-12-01", end: "2026-12-01" }, source: "crawl:old-2" };
    const fake = fakePlanDb([
      item({
        id: "accepted-item",
        key: "missing_page:job:oldest-job",
        hole: "missing_page",
        jobSlug: "oldest-job",
        status: "accepted",
        decidedBy: "Alice",
        decidedAt: new Date("2026-12-02T10:00:00.000Z"),
        baseline: acceptedBaseline,
      }),
      item({
        id: "not-ranking-item",
        key: "not_ranking:job:oldest-job",
        hole: "not_ranking",
        jobSlug: "oldest-job",
        status: "proposed",
        baseline: proposedBaseline,
      }),
    ]);
    const result = await refreshPlanForSite(fake.db, "site-1", { now: new Date("2026-12-24T12:00:00Z") });
    expect(result.status).toBe("refreshed");
    expect(fake.remove).not.toHaveBeenCalled();

    const accepted = fake.rows.find((row) => row.id === "accepted-item")!;
    expect(accepted.key).toBe("missing_page:job:job-b");
    expect(accepted.jobSlug).toBe("job-b");
    expect(accepted.status).toBe("accepted");
    expect(accepted.decidedBy).toBe("Alice");
    expect(accepted.decidedAt).toEqual(new Date("2026-12-02T10:00:00.000Z"));
    expect(accepted.baseline).toEqual(acceptedBaseline);

    const notRanking = fake.rows.find((row) => row.id === "not-ranking-item")!;
    expect(notRanking.key).toBe("not_ranking:job:job-b");
    expect(notRanking.jobSlug).toBe("job-b");
    expect(notRanking.status).toBe("proposed");
    expect(notRanking.baseline).toEqual(proposedBaseline);
  });

  it("keeps the stronger decision when a retired job's item and the successor's item share a key", async () => {
    const ctx = context();
    ctx.jobMap.jobs = ctx.jobMap.jobs.filter((entry) => entry.slug !== "job-a");
    ctx.jobMap.retirements = [
      { slug: "job-a", successor: "job-b", retiredAt: "2026-12-24T00:00:00.000Z", reason: "Same need." },
    ];
    mocks.loadPlanContext.mockResolvedValue({ ok: true, context: ctx });
    const retiredBaseline = { value: 9, window: { start: "2026-12-01", end: "2026-12-01" }, source: "crawl:retired" };
    const successorBaseline = { value: 2, window: { start: "2026-11-01", end: "2026-11-01" }, source: "crawl:successor" };
    const fake = fakePlanDb([
      item({
        id: "retired",
        key: "not_ranking:job:job-a",
        jobSlug: "job-a",
        status: "accepted",
        decidedBy: "Alice",
        decidedAt: new Date("2026-12-03T10:00:00.000Z"),
        baseline: retiredBaseline,
        createdAt: new Date("2026-12-03T00:00:00Z"),
      }),
      item({
        id: "successor",
        key: "not_ranking:job:job-b",
        jobSlug: "job-b",
        status: "proposed",
        baseline: successorBaseline,
        createdAt: new Date("2026-11-01T00:00:00Z"),
      }),
    ]);
    const result = await refreshPlanForSite(fake.db, "site-1", { now: new Date("2026-12-24T12:00:00Z") });
    expect(result.status).toBe("refreshed");
    expect(fake.remove).toHaveBeenCalledWith({
      where: { id: "successor", projectId: "project-1", siteId: "site-1" },
    });
    expect(fake.rows.some((row) => row.id === "successor")).toBe(false);
    const sameKey = fake.rows.filter((row) => row.key === "not_ranking:job:job-b");
    expect(sameKey).toHaveLength(1);
    const survivor = sameKey[0]!;
    expect(survivor.id).toBe("retired");
    expect(survivor.jobSlug).toBe("job-b");
    expect(survivor.status).toBe("accepted");
    expect(survivor.decidedBy).toBe("Alice");
    expect(survivor.baseline).toEqual(retiredBaseline);
  });

  it("keeps a dismissed successor item and discards the retired item's accepted decision and baseline", async () => {
    const ctx = context();
    ctx.jobMap.jobs = ctx.jobMap.jobs.filter((entry) => entry.slug !== "job-a");
    ctx.jobMap.retirements = [
      { slug: "job-a", successor: "job-b", retiredAt: "2026-12-24T00:00:00.000Z", reason: "Same need." },
    ];
    mocks.loadPlanContext.mockResolvedValue({ ok: true, context: ctx });
    const successorBaseline = { value: 2, window: { start: "2026-11-01", end: "2026-11-01" }, source: "crawl:successor" };
    const fake = fakePlanDb([
      item({
        id: "retired",
        key: "not_ranking:job:job-a",
        jobSlug: "job-a",
        status: "accepted",
        decidedBy: "Alice",
        decidedAt: new Date("2026-12-03T10:00:00.000Z"),
        baseline: { value: 9, window: { start: "2026-12-01", end: "2026-12-01" }, source: "crawl:retired" },
      }),
      item({
        id: "successor",
        key: "not_ranking:job:job-b",
        jobSlug: "job-b",
        status: "dismissed",
        decidedBy: "Bob",
        baseline: successorBaseline,
      }),
    ]);
    const result = await refreshPlanForSite(fake.db, "site-1", { now: new Date("2026-12-24T12:00:00Z") });
    expect(result.status).toBe("refreshed");
    expect(fake.remove).toHaveBeenCalledWith({
      where: { id: "retired", projectId: "project-1", siteId: "site-1" },
    });
    expect(fake.rows.some((row) => row.id === "retired")).toBe(false);
    const sameKey = fake.rows.filter((row) => row.key === "not_ranking:job:job-b");
    expect(sameKey).toHaveLength(1);
    const survivor = sameKey[0]!;
    expect(survivor.id).toBe("successor");
    expect(survivor.status).toBe("dismissed");
    expect(survivor.decidedBy).toBe("Bob");
    expect(survivor.baseline).toEqual(successorBaseline);
    expect(result.collisions).toEqual([{
      successorKey: "not_ranking:job:job-b",
      kept: { id: "successor", status: "dismissed" },
      discarded: [{
        id: "retired",
        oldKey: "not_ranking:job:job-a",
        status: "accepted",
        decidedBy: "Alice",
        decidedAt: "2026-12-03T10:00:00.000Z",
      }],
    }]);
    const report = formatPlanCollision(result.collisions[0]!);
    expect(report).toContain("successor key not_ranking:job:job-b");
    expect(report).toContain("kept successor (dismissed)");
    expect(report).toContain("retired (old key not_ranking:job:job-a, status accepted, decidedBy Alice, decidedAt 2026-12-03T10:00:00.000Z)");
  });

  it("proposes no item for an unjudged page and never closes its open item", async () => {
    const ctx = context();
    const unjudged = ctx.attributionByPageIdentity.get(pageIdentity("https://example.test/u"));
    expect(unjudged).toMatchObject({ status: "unjudged", basis: "unjudged", segments: [] });
    mocks.loadPlanContext.mockResolvedValue({ ok: true, context: ctx });
    const fake = fakePlanDb([
      item({
        id: "unjudged-open",
        key: "off_story:https://example.test/u",
        hole: "off_story",
        targetUrl: "https://example.test/u",
        pages: ["https://example.test/u"],
        status: "accepted",
        decidedBy: "Alice",
        decidedAt: new Date("2026-12-03T10:00:00.000Z"),
        baseline: { value: 4, window: { start: "2026-12-01", end: "2026-12-01" }, source: "crawl:old" },
      }),
    ]);
    const result = await refreshPlanForSite(fake.db, "site-1", { now: new Date("2026-12-24T12:00:00Z") });
    expect(result.status).toBe("refreshed");
    expect(result.holes).toBe(4);
    expect(result.created).toBe(4);
    expect(result.completed).toBe(0);
    expect(fake.rows.some((row) => row.key.includes("https://example.test/u"))).toBe(true);
    expect(fake.create.mock.calls.some((call) => String(call[0]?.data?.key).includes("/u"))).toBe(false);
    const kept = fake.rows.find((row) => row.id === "unjudged-open")!;
    expect(kept.status).toBe("accepted");
    expect(kept.decidedBy).toBe("Alice");
    expect(kept.baseline).toEqual({ value: 4, window: { start: "2026-12-01", end: "2026-12-01" }, source: "crawl:old" });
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

  it("rejects a scheduled refresh when the site is inactive or no longer has its expected owner and domain", async () => {
    const expectedSite = { projectId: "project-1", domain: "example.test" };
    for (const site of [
      { id: "site-1", projectId: "project-1", domain: "example.test", retiredAt: new Date(), project: { retiredAt: null } },
      { id: "site-1", projectId: "project-1", domain: "example.test", retiredAt: null, project: { retiredAt: new Date() } },
      { id: "site-1", projectId: "project-1", domain: "example.test", retiredAt: null, project: null },
      { id: "site-1", projectId: "project-2", domain: "example.test", retiredAt: null, project: { retiredAt: null } },
      { id: "site-1", projectId: "project-1", domain: "other.test", retiredAt: null, project: { retiredAt: null } },
    ]) {
      const fake = fakePlanDb([], site);
      await expect(refreshPlanForSite(fake.db, "site-1", { expectedSite })).rejects.toThrow(
        /inactive or no longer matches/
      );
      expect(mocks.loadPlanContext).not.toHaveBeenCalled();
      expect(fake.findMany).not.toHaveBeenCalled();
      expect(fake.create).not.toHaveBeenCalled();
      expect(fake.update).not.toHaveBeenCalled();
      expect(fake.remove).not.toHaveBeenCalled();
    }
  });

  it("scopes scheduled plan reads and mutations to the active project and site", async () => {
    const fake = fakePlanDb([
      item({ id: "owned", key: "not_ranking:job:job-a", status: "accepted", projectId: "project-1" }),
      item({ id: "foreign", key: "not_ranking:job:job-a", status: "accepted", projectId: "project-2" }),
    ], {
      id: "site-1",
      projectId: "project-1",
      domain: "example.test",
      retiredAt: null,
      project: { retiredAt: null },
    });

    const result = await refreshPlanForSite(fake.db, "site-1", {
      expectedSite: { projectId: "project-1", domain: "example.test" },
    });

    expect(result.status).toBe("refreshed");
    expect(fake.findMany).toHaveBeenCalledWith({ where: { projectId: "project-1", siteId: "site-1" } });
    for (const [args] of fake.update.mock.calls) {
      expect(args.where).toMatchObject({ projectId: "project-1", siteId: "site-1" });
    }
    expect(fake.rows.find((row) => row.id === "foreign")?.status).toBe("accepted");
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
