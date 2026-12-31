import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  ensure: vi.fn(),
  enqueue: vi.fn(),
  createRun: vi.fn(),
}));

vi.mock("@/lib/tenants/analysis", () => ({
  ensureTenantAnalysis: store.ensure,
}));
vi.mock("@/lib/jobs/queue", () => ({ enqueueJob: store.enqueue }));
vi.mock("@/lib/research/service", () => ({ createResearchRun: store.createRun }));
vi.mock("@/lib/site/context", () => ({
  resolveSiteContext: vi.fn(async () => ({ language: "en", market: null })),
}));
vi.mock("@/lib/research/topic-map", () => ({
  topicMapKey: (siteId: string, month: string) => `topic-map:${siteId}:${month}`,
}));
vi.mock("@/lib/research/topic-map-run", () => ({
  runTopicMap: vi.fn(async () => ({ status: "completed", runId: "tm-1", map: { clusters: [] }, taxonomy: { topics: [] } })),
}));
vi.mock("@/lib/research/weekly-refresh", () => ({
  runWeeklyRefresh: vi.fn(async () => ({
    status: "completed",
    week: "2027-W01",
    news: { stored: 0 },
    timely: { stored: 0, proposals: [] },
  })),
}));

import { runSiteCycle } from "@/lib/jobs/site-cycle";

type JobRow = { status: string; lastErrorCode?: string | null };
type ReviewRow = { id: string; cutoff: Date };

function makeDb(options: {
  review?: ReviewRow | null;
  jobs?: Record<string, JobRow>;
  completedCrawl?: boolean;
  timeZone?: string;
  knowledge?: string;
} = {}) {
  const jobs = options.jobs ?? {};
  return {
    site: {
      findUnique: vi.fn(async () => ({ id: "s1" })),
      findMany: vi.fn(async () => [
        {
          id: "s1",
          domain: "new.example",
          projectId: "p1",
          userId: "u1",
          siteProfile: { topics: [], audience: null },
          researchPolicy: { enabled: true, cadence: "weekly" },
          project: { researchBudgetTimeZone: options.timeZone ?? "UTC" },
        },
      ]),
    },
    job: {
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async (args: { where?: { idempotencyKey?: string; kind?: string } }) => {
        // The open crawl below is one its own crawl job is still running.
        if (args?.where?.kind === "CRAWL") return { id: "crawl-job-1" };
        const key = args?.where?.idempotencyKey;
        if (!key) return null;
        return jobs[`MONTHLY_REVIEW:${key}`] ?? null;
      }),
    },
    crawl: {
      create: vi.fn(async () => ({ id: "crawl-1" })),
      findFirst: vi.fn(async () => (options.completedCrawl === false ? null : { id: "crawl-1" })),
    },
    evidenceRecord: { count: vi.fn(async () => 12) },
    researchRun: {
      findFirst: vi.fn(async () => null),
      update: vi.fn(async () => ({})),
    },
    siteProfile: { findUnique: vi.fn(async () => ({ topics: [], audience: null })) },
    businessKnowledgeDocument: { findUnique: vi.fn(async () => null) },
    monthlySiteReview: { findFirst: vi.fn(async () => options.review ?? null) },
  };
}

beforeEach(() => {
  store.ensure.mockReset();
  store.enqueue.mockReset();
  store.createRun.mockReset();
  store.ensure.mockImplementation(async () => ({
    siteId: "s1", domain: "new.example", projectId: "p1",
    steps: [{ step: "business-knowledge", status: "ok", detail: "existing" }],
  }));
  store.enqueue.mockResolvedValue({});
  store.createRun.mockResolvedValue({ id: "run-1", status: "PENDING" });
});

function monthlyReviewStage(results: Array<{ stages: Array<{ stage: string; status: string; detail: string }> }>) {
  return results[0]!.stages.find((stage) => stage.stage === "monthly-review");
}

function monthlyReviewEnqueues() {
  return store.enqueue.mock.calls.filter(([input]) => (input as { kind?: string }).kind === "MONTHLY_REVIEW");
}

describe("monthly site review stage", () => {
  it("does not queue on the 1st and queues on the 2nd for the previous month", async () => {
    const first = await runSiteCycle(makeDb() as never, { now: new Date("2027-01-01T12:00:00.000Z") });
    expect(monthlyReviewStage(first)?.status).toBe("skipped");
    expect(monthlyReviewStage(first)?.detail).toContain("on or after the 2nd");
    expect(monthlyReviewEnqueues()).toHaveLength(0);

    store.enqueue.mockClear();
    const second = await runSiteCycle(makeDb() as never, { now: new Date("2027-01-02T12:00:00.000Z") });
    const stage = monthlyReviewStage(second);
    for (const name of ["topic-map", "bundle"]) {
      expect(second[0].stages.find((entry) => entry.stage === name)).toMatchObject({
        status: "blocked", detail: expect.stringContaining("no scheduled MARKET research"),
      });
    }
    expect(stage?.status).toBe("queued");
    expect(stage?.detail).toContain("2026-12");
    expect(monthlyReviewEnqueues()).toHaveLength(1);
    expect(monthlyReviewEnqueues()[0]?.[0]).toEqual(
      expect.objectContaining({
        siteId: "s1",
        kind: "MONTHLY_REVIEW",
        idempotencyKey: "cycle:2027-01:monthly-review",
        maxAttempts: 1,
        payload: expect.objectContaining({
          month: "2027-01",
          reviewedMonth: "2026-12",
          cutoff: "2026-12-31T23:59:59.999Z",
        }),
      })
    );
  });

  it("uses the site timezone for the 2nd-of-month boundary", async () => {
    const results = await runSiteCycle(
      makeDb({ timeZone: "America/Los_Angeles" }) as never,
      // 03:00 UTC on Jan 2 is still 19:00 on Jan 1 in Los Angeles.
      { now: new Date("2027-01-02T03:00:00.000Z") }
    );
    expect(monthlyReviewStage(results)?.status).toBe("skipped");
    expect(monthlyReviewEnqueues()).toHaveLength(0);
  });

  it("is idempotent per month once the job exists", async () => {
    const results = await runSiteCycle(
      makeDb({
        jobs: {
          "MONTHLY_REVIEW:cycle:2027-01:monthly-review": { status: "PENDING", lastErrorCode: null },
        },
      }) as never,
      { now: new Date("2027-01-02T12:00:00.000Z") }
    );
    const stage = monthlyReviewStage(results);
    expect(stage?.status).toBe("skipped");
    expect(stage?.detail).toContain("already pending");
    expect(monthlyReviewEnqueues()).toHaveLength(0);
  });

  it("skips when a valid review covering the whole reviewed month exists", async () => {
    const db = makeDb({ review: { id: "review-dec", cutoff: new Date("2026-12-31T00:00:00.000Z") } });
    const results = await runSiteCycle(db as never, { now: new Date("2027-01-02T12:00:00.000Z") });
    const stage = monthlyReviewStage(results);
    expect(stage?.status).toBe("skipped");
    expect(stage?.detail).toContain("already valid for 2026-12");
    expect(stage?.detail).toContain("cutoff 2026-12-31");
    expect(monthlyReviewEnqueues()).toHaveLength(0);
  });

  it("only lets a review reaching the month's last day stand for that month", async () => {
    // A mid-month re-run (cutoff 2026-12-22) does not cover December, so the
    // lookup must ask for a cutoff on or after the 31st, not the 1st.
    const db = makeDb();
    await runSiteCycle(db as never, { now: new Date("2027-01-02T12:00:00.000Z") });
    const where = (db.monthlySiteReview.findFirst as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]?.where;
    expect(where?.cutoff).toEqual({ gte: new Date("2026-12-31T00:00:00.000Z") });
    expect(monthlyReviewEnqueues()).toHaveLength(1);
  });

  it("retries a failed review once on the next cycle", async () => {
    const results = await runSiteCycle(
      makeDb({
        jobs: {
          "MONTHLY_REVIEW:cycle:2027-01:monthly-review": {
            status: "FAILED",
            lastErrorCode: "MONTHLY_REVIEW_INVALID: citations missing",
          },
        },
      }) as never,
      { now: new Date("2027-01-02T12:00:00.000Z") }
    );
    const stage = monthlyReviewStage(results);
    expect(stage?.status).toBe("queued");
    expect(stage?.detail).toContain("retrying failed review");
    expect(monthlyReviewEnqueues()).toHaveLength(1);
    expect(monthlyReviewEnqueues()[0]?.[0]).toEqual(
      expect.objectContaining({
        kind: "MONTHLY_REVIEW",
        idempotencyKey: "cycle:2027-01:monthly-review:retry",
        maxAttempts: 1,
      })
    );
  });

  it("reports a failed retry instead of retrying forever", async () => {
    const results = await runSiteCycle(
      makeDb({
        jobs: {
          "MONTHLY_REVIEW:cycle:2027-01:monthly-review": { status: "FAILED", lastErrorCode: "first" },
          "MONTHLY_REVIEW:cycle:2027-01:monthly-review:retry": { status: "FAILED", lastErrorCode: "second" },
        },
      }) as never,
      { now: new Date("2027-01-02T12:00:00.000Z") }
    );
    const stage = monthlyReviewStage(results);
    expect(stage?.status).toBe("failed");
    expect(stage?.detail).toContain("second");
    expect(monthlyReviewEnqueues()).toHaveLength(0);
  });

  it("blocks when knowledge is unusable", async () => {
    store.ensure.mockResolvedValue({
      siteId: "s1", domain: "new.example", projectId: "p1",
      steps: [{ step: "business-knowledge", status: "failed", detail: "no page could be read" }],
    });
    const results = await runSiteCycle(makeDb() as never, { now: new Date("2027-01-02T12:00:00.000Z") });
    expect(monthlyReviewStage(results)?.status).toBe("blocked");
    expect(monthlyReviewStage(results)?.detail).toContain("knowledge");
    expect(monthlyReviewEnqueues()).toHaveLength(0);
  });

  it("blocks when there is no completed crawl", async () => {
    const results = await runSiteCycle(
      makeDb({ completedCrawl: false }) as never,
      { now: new Date("2027-01-02T12:00:00.000Z") }
    );
    expect(monthlyReviewStage(results)?.status).toBe("blocked");
    expect(monthlyReviewStage(results)?.detail).toContain("no completed crawl");
    expect(monthlyReviewEnqueues()).toHaveLength(0);
  });

  it("cuts off at the last day of the previous month", async () => {
    await runSiteCycle(makeDb() as never, { now: new Date("2027-03-02T12:00:00.000Z") });
    const call = monthlyReviewEnqueues()[0]?.[0] as { payload?: { cutoff?: string } };
    expect(call?.payload?.cutoff).toBe("2027-02-28T23:59:59.999Z");
  });
});
