import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  topics: [] as string[],
  ensure: vi.fn(),
  enqueue: vi.fn(),
  createRun: vi.fn(),
  previewOutcomes: vi.fn(),
  sweepOutcomes: vi.fn(),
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
  runWeeklyRefresh: vi.fn(async () => ({ status: "completed", week: "2026-W45", news: { stored: 0 }, timely: { stored: 0, proposals: [] } })),
}));
vi.mock("@/lib/funnel/outcome-measurement", () => ({
  OUTCOME_MIN_DAYS: 28,
  previewDeliveredOutcomes: store.previewOutcomes,
  sweepDeliveredOutcomes: store.sweepOutcomes,
}));

import { runSiteCycle } from "@/lib/jobs/site-cycle";
import { runTopicMap } from "@/lib/research/topic-map-run";

function db() {
  return {
    site: {
      findMany: vi.fn(async () => [
        {
          id: "s1",
          domain: "new.example",
          projectId: "p1",
          userId: "u1",
          siteProfile: { topics: [], audience: null },
          researchPolicy: { enabled: true, cadence: "weekly" },
        },
      ]),
    },
    // A bundle that was refused before claiming a run leaves only a job row.
    job: {
      findUnique: vi.fn(async (): Promise<{ status: string; lastErrorCode: string | null } | null> => null),
      findFirst: vi.fn(async () => null),
    },
    crawl: { create: vi.fn(async () => ({ id: "crawl-1" })), findFirst: vi.fn(async () => ({ id: "crawl-1" })) },
    evidenceRecord: { count: vi.fn(async () => 12) },
    researchRun: { findFirst: vi.fn(async () => null) },
    monthlySiteReview: { findFirst: vi.fn(async () => null) },
    businessKnowledgeDocument: { findUnique: vi.fn(async () => null) },
    siteProfile: {
      findUnique: vi.fn(async () => ({ topics: store.topics, audience: null })),
    },
  };
}

beforeEach(() => {
  store.topics = [];
  store.ensure.mockReset();
  store.enqueue.mockReset();
  store.createRun.mockReset();
  store.previewOutcomes.mockReset();
  store.sweepOutcomes.mockReset();
  store.previewOutcomes.mockResolvedValue({ delivered: 0, alreadyMeasured: 0, withinWindow: 0, due: [] });
  store.sweepOutcomes.mockResolvedValue({
    measured: 0, waiting: 0, unmeasurable: 0, unbaselined: 0, alreadyMeasured: 0,
    inconclusive: 0, unjudged: 0, followUps: 0, tasks: [],
  });
  store.ensure.mockImplementation(async () => {
    store.topics = ["Fitted wardrobes"];
    return { siteId: "s1", domain: "new.example", projectId: "p1", ready: false, steps: [] };
  });
  store.createRun.mockResolvedValue({ id: "run-1", status: "PENDING" });
  store.enqueue.mockResolvedValue({});
});

describe("site cycle bootstrap", () => {
  it("bootstraps a new tenant before deciding research has no topics", async () => {
    const results = await runSiteCycle(db() as never, { now: new Date("2026-11-04T00:00:00.000Z") });
    expect(store.ensure).toHaveBeenCalledWith(
      expect.anything(),
      "s1",
      expect.objectContaining({ apply: true, bootstrapOnly: true, skipResearch: true })
    );
    expect(store.createRun).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({ topics: ["Fitted wardrobes"] }),
      "u1",
      expect.any(String)
    );
    expect(results[0].stages.find((stage) => stage.stage === "research")?.status).toBe("queued");
  });

  it("does not bootstrap during a dry run", async () => {
    await runSiteCycle(db() as never, { dryRun: true, now: new Date("2026-11-04T00:00:00.000Z") });
    expect(store.ensure).not.toHaveBeenCalled();
  });
});

function dbFor(site: Record<string, unknown>, monthResearch: { id: string; status: string; startedAt?: Date } | null = null) {
  return {
    site: { findMany: vi.fn(async () => [site]) },
    // A bundle that was refused before claiming a run leaves only a job row.
    job: {
      findUnique: vi.fn(async (): Promise<{ status: string; lastErrorCode: string | null } | null> => null),
      findFirst: vi.fn(async () => null),
    },
    crawl: { create: vi.fn(async () => ({ id: "crawl-1" })), findFirst: vi.fn(async () => ({ id: "crawl-1" })) },
    evidenceRecord: { count: vi.fn(async () => 12) },
    researchRun: {
      // The bundle's existence check asks by idempotency key; the dependency
      // checks ask by schedule or by month window.
      findFirst: vi.fn(async (args?: { where?: { idempotencyKey?: unknown } }) =>
        args?.where?.idempotencyKey ? null : monthResearch
      ),
      update: vi.fn(async () => ({})),
    },
    siteProfile: { findUnique: vi.fn(async () => ({ topics: store.topics, audience: null })) },
    monthlySiteReview: { findFirst: vi.fn(async () => null) },
    businessKnowledgeDocument: { findUnique: vi.fn(async () => null) },
  };
}

const activeSite = (over: Record<string, unknown> = {}) => ({
  id: "s1",
  domain: "new.example",
  projectId: "p1",
  userId: "u1",
  siteProfile: { topics: [], audience: null },
  researchPolicy: { enabled: true, cadence: "weekly" },
  project: { researchBudgetTimeZone: "UTC" },
  ...over,
});

describe("site cycle dependency order", () => {
  it("blocks research and the bundle when knowledge cannot be established", async () => {
    store.ensure.mockResolvedValue({
      steps: [{ step: "business-knowledge", status: "failed", detail: "no page could be read" }],
    });
    const results = await runSiteCycle(dbFor(activeSite()) as never, { now: new Date("2026-11-04T00:00:00.000Z") });
    const stages = results[0].stages;
    expect(stages.find((stage) => stage.stage === "research")?.status).toBe("blocked");
    expect(stages.find((stage) => stage.stage === "bundle")?.status).toBe("blocked");
    expect(store.createRun).not.toHaveBeenCalled();
  });

  it("queues the bundle only once the month's research run has finished", async () => {
    store.ensure.mockResolvedValue({ steps: [{ step: "business-knowledge", status: "ok", detail: "existing" }] });
    const results = await runSiteCycle(
      dbFor(activeSite(), { id: "run-1", status: "COMPLETED" }) as never,
      { now: new Date("2026-11-04T00:00:00.000Z") }
    );
    const bundle = results[0].stages.find((stage) => stage.stage === "bundle");
    expect(bundle?.status).toBe("queued");
    expect(store.enqueue).toHaveBeenCalledWith(expect.objectContaining({ kind: "BUNDLE" }));
    // The taxonomy is refreshed and approved automatically, before the bundle is
    // queued, and says so on the run.
    expect(runTopicMap).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      approval: expect.stringMatching(/^auto:site-cycle:/),
      mode: "execute",
      refreshJobMap: true,
    }));
  });

  it("reports a refused job-map refresh as a failed topic-map stage while the bundle and review still run", async () => {
    store.ensure.mockResolvedValue({ steps: [{ step: "business-knowledge", status: "ok", detail: "existing" }] });
    vi.mocked(runTopicMap).mockResolvedValueOnce({
      status: "completed",
      month: "2027-01",
      site: { id: "s1", domain: "new.example", projectId: "p1" },
      jobMap: null,
      taxonomy: { generatedAt: "2027-01-02T00:00:00.000Z", topics: [] },
      map: { clusters: [] },
      runId: "tm-1",
      report: null,
      stored: { created: 0, updated: 0, superseded: 0, memberships: 0 },
      approvalReference: "auto:site-cycle:2027-01",
      warnings: [],
      jobMapRefresh: {
        status: "refused",
        issues: [{ title: "job blog-section", reason: "a job is a need, never a blog, news or resources section" }],
      },
    } as never);
    const results = await runSiteCycle(
      dbFor(activeSite(), { id: "run-1", status: "COMPLETED" }) as never,
      { now: new Date("2027-01-02T12:00:00.000Z") }
    );
    const stages = results[0].stages;
    expect(stages.find((stage) => stage.stage === "topic-map")).toMatchObject({
      status: "failed",
      detail: "job map refresh refused (1 issues); topic map built from the stored job map",
    });
    expect(stages.find((stage) => stage.stage === "bundle")?.status).toBe("queued");
    expect(stages.find((stage) => stage.stage === "monthly-review")?.status).toBe("queued");
    expect(store.enqueue).toHaveBeenCalledWith(expect.objectContaining({ kind: "BUNDLE" }));
    expect(store.enqueue).toHaveBeenCalledWith(expect.objectContaining({ kind: "MONTHLY_REVIEW" }));
  });

  it("runs the bundle from first-party demand when research is disabled", async () => {
    store.ensure.mockResolvedValue({ steps: [{ step: "business-knowledge", status: "ok", detail: "existing" }] });
    const site = activeSite({ researchPolicy: { enabled: false, cadence: "weekly" } });
    const results = await runSiteCycle(dbFor(site) as never, { now: new Date("2026-11-04T00:00:00.000Z") });
    const stages = results[0].stages;
    expect(stages.find((stage) => stage.stage === "research")?.status).toBe("skipped");
    expect(stages.find((stage) => stage.stage === "research")?.detail).toContain("disabled");
    expect(stages.find((stage) => stage.stage === "bundle")?.status).toBe("queued");
  });
});

describe("failed research retry", () => {
  it("retries a failed scheduled run once instead of ending research for the window", async () => {
    store.ensure.mockResolvedValue({ steps: [{ step: "business-knowledge", status: "ok", detail: "existing" }] });
    const database = dbFor(activeSite(), { id: "run-failed", status: "FAILED" });
    const results = await runSiteCycle(database as never, { now: new Date("2026-11-04T00:00:00.000Z") });

    const research = results[0].stages.find((stage) => stage.stage === "research");
    expect(research?.status).toBe("queued");
    expect(research?.detail).toContain("retrying failed run run-failed");
    expect(store.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      kind: "RESEARCH_RUN",
      idempotencyKey: "research-run:run-failed:retry",
      payload: { researchRunId: "run-failed" },
    }));
  });

  it("retries a run a dead worker left RUNNING", async () => {
    store.ensure.mockResolvedValue({ steps: [{ step: "business-knowledge", status: "ok", detail: "existing" }] });
    const database = dbFor(activeSite(), { id: "run-lost", status: "RUNNING", startedAt: new Date("2026-11-04T04:00:00.000Z") });
    database.job.findFirst = vi.fn(async () => null) as never;

    const results = await runSiteCycle(database as never, { now: new Date("2026-11-04T09:00:00.000Z") });
    const research = results[0].stages.find((stage) => stage.stage === "research");
    expect(research?.detail).toContain("retrying failed run run-lost");
    expect(database.researchRun.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "run-lost" },
      data: expect.objectContaining({ status: "FAILED", errorCode: "WORKER_LOST" }),
    }));
  });

  it("leaves a young RUNNING run alone", async () => {
    store.ensure.mockResolvedValue({ steps: [{ step: "business-knowledge", status: "ok", detail: "existing" }] });
    const database = dbFor(activeSite(), { id: "run-live", status: "RUNNING", startedAt: new Date("2026-11-04T08:50:00.000Z") });

    const results = await runSiteCycle(database as never, { now: new Date("2026-11-04T09:00:00.000Z") });
    const research = results[0].stages.find((stage) => stage.stage === "research");
    expect(research?.detail).toContain("already running");
    expect(database.researchRun.update).not.toHaveBeenCalled();
  });
});

describe("bundle job reporting", () => {
  /**
   * A bundle that is refused before it can claim a run (no market, no
   * credentials, over cap) leaves no ResearchRun behind. The stage reported
   * "queued" every tick because the job row already existed, so a month could
   * look scheduled forever while nothing was measured and no reason was shown.
   */
  it("reports a refused bundle with its reason instead of queueing it again", async () => {
    store.ensure.mockResolvedValue({ steps: [{ step: "business-knowledge", status: "ok", detail: "existing" }] });
    const database = dbFor(activeSite(), { id: "run-1", status: "COMPLETED" });
    database.job.findUnique = vi.fn(async (args?: { where?: { siteId_kind_idempotencyKey?: { kind: string } } }) =>
      args?.where?.siteId_kind_idempotencyKey?.kind === "BUNDLE"
        ? { status: "FAILED", lastErrorCode: "BUNDLE_REFUSED_2: the site has no audience market or country" }
        : null
    ) as never;

    const results = await runSiteCycle(database as never, { now: new Date("2026-11-04T00:00:00.000Z") });
    const bundle = results[0].stages.find((stage) => stage.stage === "bundle");
    expect(bundle?.status).toBe("failed");
    expect(bundle?.detail).toContain("no audience market");
    expect(store.enqueue).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "BUNDLE" }));
  });

  it("does not re-queue a bundle job that is still pending", async () => {
    store.ensure.mockResolvedValue({ steps: [{ step: "business-knowledge", status: "ok", detail: "existing" }] });
    const database = dbFor(activeSite(), { id: "run-1", status: "COMPLETED" });
    database.job.findUnique = vi.fn(async (args?: { where?: { siteId_kind_idempotencyKey?: { kind: string } } }) =>
      args?.where?.siteId_kind_idempotencyKey?.kind === "BUNDLE" ? { status: "PENDING", lastErrorCode: null } : null
    ) as never;

    const results = await runSiteCycle(database as never, { now: new Date("2026-11-04T00:00:00.000Z") });
    const bundle = results[0].stages.find((stage) => stage.stage === "bundle");
    expect(bundle?.status).toBe("skipped");
    expect(bundle?.detail).toContain("already pending");
  });
});

describe("crawl cadence", () => {
  /**
   * A crawl costs nothing at the provider, so freshness is the reason to run it,
   * not price. The day is the key: the worker ticks every six hours and the
   * crawl must still happen once.
   */
  it("queues one crawl per site per day, keyed to the day", async () => {
    store.ensure.mockResolvedValue({ steps: [{ step: "business-knowledge", status: "ok", detail: "existing" }] });
    const database = dbFor(activeSite(), { id: "run-1", status: "COMPLETED" });
    database.crawl.findFirst = vi.fn(async () => null) as never;

    const results = await runSiteCycle(database as never, { now: new Date("2026-11-04T09:00:00.000Z") });
    const crawl = results[0].stages.find((stage) => stage.stage === "crawl");
    expect(crawl?.cadence).toBe("daily");
    expect(crawl?.status).toBe("queued");
    expect(store.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      kind: "CRAWL",
      idempotencyKey: "cycle:daily:2026-11-04:crawl",
    }));
  });

  it("does not queue a second crawl while one is still running", async () => {
    store.ensure.mockResolvedValue({ steps: [{ step: "business-knowledge", status: "ok", detail: "existing" }] });
    const database = dbFor(activeSite(), { id: "run-1", status: "COMPLETED" });
    database.crawl.findFirst = vi.fn(async () => ({ id: "crawl-running" })) as never;

    const results = await runSiteCycle(database as never, { now: new Date("2026-11-04T09:00:00.000Z") });
    const crawl = results[0].stages.find((stage) => stage.stage === "crawl");
    expect(crawl?.status).toBe("skipped");
    expect(crawl?.detail).toContain("queued or running");
    expect(store.enqueue).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "CRAWL" }));
  });
});

describe("outcome measurement stage", () => {
  it("sweeps delivered outcomes for the site's project and reports the result", async () => {
    store.ensure.mockResolvedValue({ steps: [{ step: "business-knowledge", status: "ok", detail: "existing" }] });
    store.sweepOutcomes.mockResolvedValue({
      measured: 1, waiting: 2, unmeasurable: 0, unbaselined: 1, alreadyMeasured: 3,
      inconclusive: 0, unjudged: 0, followUps: 1,
      tasks: [{ taskId: "t1", verdict: "waiting", reason: "5 days since delivery" }],
    });
    const now = new Date("2026-11-04T09:00:00.000Z");
    const results = await runSiteCycle(dbFor(activeSite()) as never, { now });
    expect(store.sweepOutcomes).toHaveBeenCalledWith(expect.anything(), { projectId: "p1", now });
    const stage = results[0].stages.find((entry) => entry.stage === "outcomes");
    expect(stage?.cadence).toBe("weekly");
    expect(stage?.status).toBe("completed");
    expect(stage?.detail).toContain("1 measured");
    expect(stage?.detail).toContain("2 waiting");
    expect(stage?.detail).toContain("1 follow-up");
  });

  it("previews delivered outcomes in a dry run without sweeping or writing", async () => {
    store.previewOutcomes.mockResolvedValue({
      delivered: 3,
      alreadyMeasured: 1,
      withinWindow: 1,
      due: [{ taskId: "task-due", title: "Due task", daysSinceDelivery: 40 }],
    });
    const now = new Date("2026-11-04T09:00:00.000Z");
    const results = await runSiteCycle(dbFor(activeSite()) as never, { dryRun: true, now });
    expect(store.sweepOutcomes).not.toHaveBeenCalled();
    expect(store.previewOutcomes).toHaveBeenCalledWith(expect.anything(), { projectId: "p1", now });
    const stage = results[0].stages.find((entry) => entry.stage === "outcomes");
    expect(stage?.status).toBe("queued");
    expect(stage?.detail).toContain("3 delivered task(s)");
    expect(stage?.detail).toContain("1 due");
    expect(stage?.detail).toContain("task-due (40d)");
  });

  it("sweeps a shared project once when it has several sites", async () => {
    store.ensure.mockResolvedValue({ steps: [{ step: "business-knowledge", status: "ok", detail: "existing" }] });
    store.sweepOutcomes.mockResolvedValue({
      measured: 0, waiting: 1, unmeasurable: 0, unbaselined: 0, alreadyMeasured: 0,
      inconclusive: 0, unjudged: 0, followUps: 0,
      tasks: [{ taskId: "t1", verdict: "waiting", reason: "5 days since delivery" }],
    });
    const database = dbFor(activeSite());
    database.site.findMany = vi.fn(async () => [
      activeSite(),
      activeSite({ id: "s2", domain: "second.example" }),
    ]) as never;
    const results = await runSiteCycle(database as never, { now: new Date("2026-11-04T09:00:00.000Z") });
    expect(store.sweepOutcomes).toHaveBeenCalledTimes(1);
    expect(results[0].stages.find((entry) => entry.stage === "outcomes")?.status).toBe("completed");
    expect(results[1].stages.find((entry) => entry.stage === "outcomes")?.status).toBe("skipped");
    expect(results[1].stages.find((entry) => entry.stage === "outcomes")?.detail).toContain("already swept");
  });
});
