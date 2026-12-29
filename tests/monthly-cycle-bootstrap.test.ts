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
  runTopicMap: vi.fn(async () => ({ status: "completed", runId: "tm-1", map: { clusters: [] }, taxonomy: { topics: [{}] } })),
}));
vi.mock("@/lib/research/topic-taxonomy", () => ({ loadTopicTaxonomy: vi.fn(async () => null) }));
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
import { loadTopicTaxonomy } from "@/lib/research/topic-taxonomy";
import { runWeeklyRefresh } from "@/lib/research/weekly-refresh";

beforeEach(() => {
  store.topics = [];
  store.ensure.mockReset();
  store.enqueue.mockReset();
  store.createRun.mockReset();
  store.previewOutcomes.mockReset();
  store.sweepOutcomes.mockReset();
  vi.mocked(runTopicMap).mockReset();
  vi.mocked(loadTopicTaxonomy).mockReset();
  vi.mocked(runWeeklyRefresh).mockClear();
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
  store.enqueue.mockResolvedValue({ status: "PENDING" });
});

describe("site cycle bootstrap", () => {
  it("bootstraps a new tenant before deciding research has no topics", async () => {
    const results = await runSiteCycle(dbFor(activeSite()) as never, { now: new Date("2026-11-04T00:00:00.000Z") });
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
    await runSiteCycle(dbFor(activeSite()) as never, { dryRun: true, now: new Date("2026-11-04T00:00:00.000Z") });
    expect(store.ensure).not.toHaveBeenCalled();
  });
});

type ResearchRow = {
  id: string;
  siteId: string;
  status: string;
  kind: string;
  trigger: string;
  scheduleKey: string | null;
  idempotencyKey?: string;
  createdAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
  errorCode: string | null;
};

function dbFor(site: Record<string, unknown>, research: (Partial<ResearchRow> & { id: string; status: string }) | Partial<ResearchRow>[] = []) {
  const rows: ResearchRow[] = (Array.isArray(research) ? research : [research]).map((row) => ({
    id: "market", status: "COMPLETED", siteId: "s1", kind: "MARKET", trigger: "SCHEDULED",
    scheduleKey: "weekly:2026-11-02", createdAt: new Date("2026-11-02T09:00:00Z"),
    startedAt: null, completedAt: null, errorCode: null, ...row,
  }));
  return {
    site: { findMany: vi.fn(async () => [site]) },
    // A bundle that was refused before claiming a run leaves only a job row.
    job: {
      findUnique: vi.fn<(args: { where: { siteId_kind_idempotencyKey: { idempotencyKey: string } } }) =>
        Promise<{ status: string; lastErrorCode: string | null } | null>>(async () => null),
      // The open crawl below is one its own crawl job is still running.
      findFirst: vi.fn(async (args?: { where?: { kind?: unknown } }) => (args?.where?.kind === "CRAWL" ? { id: "crawl-job-1" } : null)),
    },
    crawl: {
      create: vi.fn(async () => ({ id: "crawl-1" })),
      findFirst: vi.fn(async () => ({ id: "crawl-1" })),
      findMany: vi.fn(async () => []),
    },
    evidenceRecord: { count: vi.fn(async () => 12) },
    researchRun: {
      findFirst: vi.fn(async ({ where, orderBy }: {
        where: Partial<Omit<ResearchRow, "createdAt">> & { createdAt?: { gte: Date; lt: Date } };
        orderBy?: { createdAt: "desc" };
      }) => {
        const { createdAt, ...filters } = where;
        const matches = rows.filter((row) =>
          Object.entries(filters).every(([key, value]) => row[key as keyof ResearchRow] === value) &&
          (!createdAt || (row.createdAt >= createdAt.gte && row.createdAt < createdAt.lt))
        );
        if (orderBy?.createdAt === "desc") matches.sort((a, b) => +b.createdAt - +a.createdAt);
        return matches[0] ? { ...matches[0] } : null;
      }),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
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

  it("queues the bundle after the active window's MARKET research and topic map finish", async () => {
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
    const bundleCall = store.enqueue.mock.calls.findIndex(([job]) => job.kind === "BUNDLE");
    expect(vi.mocked(runTopicMap).mock.invocationCallOrder[0]).toBeLessThan(store.enqueue.mock.invocationCallOrder[bundleCall]);
  });

  it("reports a refused job-map refresh as a failed topic-map stage while the bundle and review still run", async () => {
    store.ensure.mockResolvedValue({ steps: [{ step: "business-knowledge", status: "ok", detail: "existing" }] });
    vi.mocked(runTopicMap).mockResolvedValueOnce({
      status: "completed",
      month: "2027-01",
      site: { id: "s1", domain: "new.example", projectId: "p1" },
      jobMap: null,
      taxonomy: { generatedAt: "2027-01-02T00:00:00.000Z", topics: [{}] },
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
      dbFor(activeSite(), { id: "run-1", status: "COMPLETED", scheduleKey: "weekly:2026-12-28" }) as never,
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

describe("monthly MARKET research gate", () => {
  const now = new Date("2026-11-04T09:00:00Z");
  const stage = (results: Awaited<ReturnType<typeof runSiteCycle>>, key: string) =>
    results[0].stages.find((entry) => entry.stage === key);

  it("ignores completed sweep, wrong site, old window, and manual/API work under a scheduled policy", async () => {
    const database = dbFor(activeSite(), [
      { id: "sweep", kind: "SEO", scheduleKey: null },
      { id: "other-site", siteId: "s2" },
      { id: "old-window", scheduleKey: "weekly:2026-10-26" },
      { id: "manual", trigger: "MANUAL", scheduleKey: null },
      { id: "api", trigger: "API", scheduleKey: null },
    ]);
    const results = await runSiteCycle(database as never, { now });
    for (const key of ["topic-map", "bundle"]) {
      expect(stage(results, key)).toMatchObject({
        status: "blocked", detail: "blocked: no scheduled MARKET research for weekly:2026-11-02",
      });
    }
    expect(runTopicMap).not.toHaveBeenCalled();
    expect(store.enqueue).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "BUNDLE" }));
    expect(store.createRun).toHaveBeenCalledWith(
      "s1", expect.objectContaining({ kind: "MARKET", trigger: "SCHEDULED" }), "u1", "weekly:2026-11-02"
    );
  });

  it.each([{ kind: "SEO" }, { trigger: "MANUAL" }])("does not adopt a nonqualifying row that holds the reserved key (%j)", async (wrongIdentity) => {
    const results = await runSiteCycle(dbFor(activeSite(), [wrongIdentity]) as never, { now });
    expect(stage(results, "research")).toMatchObject({ status: "failed", detail: expect.stringContaining("not scheduled MARKET research") });
    expect(stage(results, "topic-map")?.status).toBe("blocked");
    expect(stage(results, "bundle")?.status).toBe("blocked");
    expect(store.createRun).not.toHaveBeenCalled();
    expect(store.enqueue).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "RESEARCH_RUN" }));
  });

  it("accepts the operator backfill from the previous month of a cross-month week and ignores newer unrelated failures", async () => {
    const database = dbFor(activeSite(), [
      { id: "backfill", scheduleKey: "weekly:2026-11-30", createdAt: new Date("2026-11-30T10:00:00Z") },
      { id: "failed-sweep", kind: "SEO", status: "FAILED", scheduleKey: null, createdAt: new Date("2026-12-02T09:00:00Z") },
      { id: "failed-manual", trigger: "MANUAL", status: "FAILED", scheduleKey: null, createdAt: new Date("2026-12-02T10:00:00Z") },
    ]);
    const results = await runSiteCycle(database as never, { now: new Date("2026-12-02T12:00:00Z") });
    expect(stage(results, "research")?.detail).toContain("backfill already completed");
    expect(stage(results, "topic-map")?.status).toBe("completed");
    expect(stage(results, "bundle")?.status).toBe("queued");
    expect(store.createRun).not.toHaveBeenCalled();
    expect(database.researchRun.updateMany).not.toHaveBeenCalled();
  });

  it("uses the local monthly policy key and reports partial research in a dry run without spend or writes", async () => {
    const site = activeSite({
      researchPolicy: { enabled: true, cadence: "monthly" },
      project: { researchBudgetTimeZone: "America/Los_Angeles" },
    });
    const database = dbFor(site, [
      { id: "partial-market", scheduleKey: "monthly:2026-11-01", status: "PARTIAL", errorCode: "PARTIAL_SOURCE_FAILURES:news" },
      { id: "wrong-month", scheduleKey: "monthly:2026-12-01", status: "FAILED", createdAt: new Date("2026-12-01T01:00:00Z") },
    ]);
    const results = await runSiteCycle(database as never, { now: new Date("2026-12-01T03:00:00Z"), dryRun: true });
    expect(results[0].month).toBe("2026-12");
    expect(stage(results, "research")).toMatchObject({ cadence: "monthly", detail: expect.stringContaining("partial-market already partial") });
    expect(stage(results, "topic-map")).toMatchObject({ status: "queued", detail: expect.stringContaining("PARTIAL_SOURCE_FAILURES:news") });
    expect(stage(results, "bundle")).toMatchObject({ status: "queued", detail: expect.stringContaining("once a usable taxonomy is ready") });
    for (const writeOrSpend of [
      store.enqueue, store.createRun, store.ensure, store.sweepOutcomes, runTopicMap, runWeeklyRefresh,
      database.crawl.create, database.researchRun.update, database.researchRun.updateMany,
    ]) {
      expect(writeOrSpend).not.toHaveBeenCalled();
    }
  });

  it.each([false, true])("under manual cadence requires a manual MARKET run in this month (present: %s)", async (present) => {
    const site = activeSite({ researchPolicy: { enabled: true, cadence: "manual" } });
    const database = dbFor(site, [
      { id: "scheduled", trigger: "SCHEDULED" },
      { id: "old-manual", trigger: "MANUAL", scheduleKey: null, createdAt: new Date("2026-10-31T23:59:59Z") },
      { id: "manual-sweep", kind: "SEO", trigger: "MANUAL", scheduleKey: null, createdAt: now },
      { id: "api-market", trigger: "API", scheduleKey: null, createdAt: now },
      ...(present ? [{ id: "manual-market", trigger: "MANUAL", scheduleKey: null, status: "PARTIAL", errorCode: "news unavailable" }] : []),
    ]);
    const results = await runSiteCycle(database as never, { now });
    expect(stage(results, "research")).toMatchObject({ status: "skipped", detail: expect.stringContaining("no scheduled run") });
    expect(stage(results, "topic-map")?.status).toBe(present ? "completed" : "blocked");
    expect(stage(results, "bundle")).toMatchObject(present
      ? { status: "queued", detail: expect.stringContaining("manual-market is partial (news unavailable)") }
      : { status: "blocked", detail: "blocked: no manual MARKET research for 2026-11" });
    expect(store.createRun).not.toHaveBeenCalled();
    expect(store.enqueue).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "RESEARCH_RUN" }));
  });

  it.each(["no crawl", "no evidence", "hard failure", "empty taxonomy"])("does not queue a paid bundle with %s", async (failure) => {
    const database = dbFor(activeSite(), [{ id: "finished-market" }]);
    if (failure === "no crawl") database.crawl.findFirst = vi.fn(async () => null) as never;
    if (failure === "no evidence") database.evidenceRecord.count.mockResolvedValue(0);
    if (failure === "hard failure") vi.mocked(runTopicMap).mockRejectedValueOnce(new Error("job map could not be proposed"));
    if (failure === "empty taxonomy") vi.mocked(runTopicMap).mockResolvedValueOnce({
      status: "completed", taxonomy: { topics: [] },
    } as never);
    const results = await runSiteCycle(database as never, { now });
    expect(stage(results, "bundle")?.status).toBe("blocked");
    expect(store.enqueue).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "BUNDLE" }));
  });

  it.each([true, false])("reuses a completed map only if its stored taxonomy is usable (%s)", async (usable) => {
    const database = dbFor(activeSite(), [
      { id: "finished-market" },
      { id: "finished-map", kind: "SEO", scheduleKey: null, idempotencyKey: "topic-map:s1:2026-11" },
    ]);
    if (usable) vi.mocked(loadTopicTaxonomy).mockResolvedValueOnce({ topics: [{}] } as never);
    const results = await runSiteCycle(database as never, { now });
    expect(runTopicMap).not.toHaveBeenCalled();
    expect(stage(results, "topic-map")?.status).toBe(usable ? "skipped" : "failed");
    expect(stage(results, "bundle")?.status).toBe(usable ? "queued" : "blocked");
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
    expect(results[0].stages.find((stage) => stage.stage === "bundle")).toMatchObject({
      status: "blocked", detail: "blocked: MARKET research run run-failed is queued",
    });
  });

  it.each([false, true])("reports an exhausted retry without resetting or re-enqueueing the run (dry run: %s)", async (dryRun) => {
    const database = dbFor(activeSite(), { id: "run-failed", status: "FAILED" });
    database.job.findUnique = vi.fn(async ({ where }) =>
      where.siteId_kind_idempotencyKey.idempotencyKey === "research-run:run-failed:retry"
        ? { status: "FAILED", lastErrorCode: "STILL_REFUSED" }
        : null
    );
    const results = await runSiteCycle(database as never, { now: new Date("2026-11-04T00:00:00Z"), dryRun });
    expect(results[0].stages.find((stage) => stage.stage === "research")).toMatchObject({
      status: "failed", detail: expect.stringContaining("STILL_REFUSED"),
    });
    expect(database.researchRun.updateMany).not.toHaveBeenCalled();
    expect(store.enqueue).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "RESEARCH_RUN" }));
  });

  it("restores the failure if enqueue returns a terminal retry job after the preflight lookup", async () => {
    const completedAt = new Date("2026-11-03T22:00:00Z");
    const database = dbFor(activeSite(), { id: "run-failed", status: "FAILED", completedAt, errorCode: "REFUSED" });
    store.enqueue.mockImplementation(async (job) => ({ status: job.kind === "RESEARCH_RUN" ? "FAILED" : "PENDING" }));
    const results = await runSiteCycle(database as never, { now: new Date("2026-11-04T00:00:00Z") });
    expect(database.researchRun.updateMany).toHaveBeenLastCalledWith({
      where: { id: "run-failed", status: "QUEUED" },
      data: { status: "FAILED", completedAt, errorCode: "REFUSED", startedAt: null },
    });
    expect(results[0].stages.find((stage) => stage.stage === "research")?.status).toBe("failed");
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
    database.crawl.findFirst = vi.fn(async () => ({ id: "crawl-running", startedAt: new Date("2026-11-03T09:00:00.000Z") })) as never;

    const results = await runSiteCycle(database as never, { now: new Date("2026-11-04T09:00:00.000Z") });
    const crawl = results[0].stages.find((stage) => stage.stage === "crawl");
    expect(crawl?.status).toBe("skipped");
    expect(crawl?.detail).toContain("queued or running");
    expect(store.enqueue).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "CRAWL" }));
  });

  /**
   * A worker run ends at 12 h. A crawl it was running when it stopped stays
   * RUNNING once its job runs out of attempts, and used to keep the site from
   * ever being crawled again by the cycle.
   */
  it("leaves a crawl started without a job alone while it is younger than a worker run", async () => {
    store.ensure.mockResolvedValue({ steps: [{ step: "business-knowledge", status: "ok", detail: "existing" }] });
    const database = dbFor(activeSite(), { id: "run-1", status: "COMPLETED" });
    database.job.findFirst = vi.fn(async () => null) as never;
    database.crawl.findFirst = vi.fn(async () => ({ id: "crawl-by-hand", startedAt: new Date("2026-11-04T01:00:00.000Z") })) as never;
    const updateMany = vi.fn(async () => ({ count: 1 }));
    Object.assign(database.crawl, { updateMany });

    const results = await runSiteCycle(database as never, { now: new Date("2026-11-04T09:00:00.000Z") });
    const crawl = results[0].stages.find((stage) => stage.stage === "crawl");
    expect(crawl?.status).toBe("skipped");
    expect(updateMany).not.toHaveBeenCalled();
    expect(store.enqueue).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "CRAWL" }));
  });

  it("marks an older crawl no job runs failed and queues today's crawl", async () => {
    store.ensure.mockResolvedValue({ steps: [{ step: "business-knowledge", status: "ok", detail: "existing" }] });
    const database = dbFor(activeSite(), { id: "run-1", status: "COMPLETED" });
    database.job.findFirst = vi.fn(async () => null) as never;
    database.crawl.findFirst = vi.fn(async () => ({ id: "crawl-stuck", startedAt: new Date("2026-11-02T08:32:00.000Z") })) as never;
    const updateMany = vi.fn(async () => ({ count: 1 }));
    Object.assign(database.crawl, { updateMany });
    const now = new Date("2026-11-04T09:00:00.000Z");

    const results = await runSiteCycle(database as never, { now });
    const crawl = results[0].stages.find((stage) => stage.stage === "crawl");
    expect(crawl?.status).toBe("queued");
    expect(crawl?.detail).toContain("1 crawl(s) no job runs marked failed");
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        siteId: "s1",
        status: { in: ["PENDING", "RUNNING"] },
        OR: [{ startedAt: null }, { startedAt: { lt: new Date("2026-11-03T21:00:00.000Z") } }],
      },
      data: { status: "FAILED", finishedAt: now },
    });
    expect(store.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      kind: "CRAWL",
      idempotencyKey: "cycle:daily:2026-11-04:crawl",
    }));
  });

  it("only reports a crawl it would mark failed during a dry run", async () => {
    const database = dbFor(activeSite(), { id: "run-1", status: "COMPLETED" });
    database.job.findFirst = vi.fn(async () => null) as never;
    database.crawl.findFirst = vi.fn(async () => ({ id: "crawl-stuck", startedAt: null })) as never;
    const updateMany = vi.fn(async () => ({ count: 1 }));
    Object.assign(database.crawl, { updateMany });

    const results = await runSiteCycle(database as never, { dryRun: true, now: new Date("2026-11-04T09:00:00.000Z") });
    const crawl = results[0].stages.find((stage) => stage.stage === "crawl");
    expect(crawl?.detail).toContain("would mark crawl crawl-stuck failed");
    expect(updateMany).not.toHaveBeenCalled();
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

describe("crawl history stage", () => {
  // Three October crawls and one December crawl: on Dec 24 October is an older
  // month, so its middle crawl keeps only its summary row.
  const crawls = [
    { id: "oct-01", siteId: "s1", status: "COMPLETED", startedAt: null, finishedAt: new Date("2026-10-01T06:00:00Z") },
    { id: "oct-15", siteId: "s1", status: "COMPLETED", startedAt: null, finishedAt: new Date("2026-10-15T06:00:00Z") },
    { id: "oct-31", siteId: "s1", status: "COMPLETED", startedAt: null, finishedAt: new Date("2026-10-31T06:00:00Z") },
    { id: "dec-01", siteId: "s1", status: "COMPLETED", startedAt: null, finishedAt: new Date("2026-12-01T06:00:00Z") },
  ];
  function withHistory() {
    const deleted: string[] = [];
    const table = (name: string) => ({
      groupBy: vi.fn(async (args: { where: { crawlId: { in: string[] } } }) =>
        args.where.crawlId.in.map((crawlId) => ({ crawlId, _count: { _all: 2 } }))
      ),
      deleteMany: vi.fn(async (args: { where: { crawlId: string } }) => {
        deleted.push(`${name}:${args.where.crawlId}`);
        return { count: 2 };
      }),
    });
    const database = dbFor(activeSite());
    return {
      deleted,
      database: {
        ...database,
        crawl: { ...database.crawl, findMany: vi.fn(async () => crawls) },
        auditPage: table("pages"),
        auditLink: table("links"),
        crawlIssue: table("issues"),
      },
    };
  }

  it("reports what it would remove in a dry run and removes nothing", async () => {
    const { database, deleted } = withHistory();
    const results = await runSiteCycle(database as never, { dryRun: true, now: new Date("2026-12-24T09:00:00.000Z") });
    const stage = results[0].stages.find((entry) => entry.stage === "crawl-history");
    expect(stage).toMatchObject({ cadence: "daily", status: "queued" });
    expect(stage?.detail).toBe("would remove 2 pages, 2 links and 2 issues of 1 older crawls");
    expect(deleted).toEqual([]);
  });

  it("removes the rows of the crawls the history no longer keeps, right after the crawl stage", async () => {
    store.ensure.mockResolvedValue({ steps: [{ step: "business-knowledge", status: "ok", detail: "existing" }] });
    const { database, deleted } = withHistory();
    const results = await runSiteCycle(database as never, { now: new Date("2026-12-24T09:00:00.000Z") });
    const names = results[0].stages.map((entry) => entry.stage);
    expect(names.indexOf("crawl-history")).toBe(names.indexOf("crawl") + 1);
    const stage = results[0].stages.find((entry) => entry.stage === "crawl-history");
    expect(stage?.status).toBe("completed");
    expect(deleted.sort()).toEqual(["issues:oct-15", "links:oct-15", "pages:oct-15"]);
  });

  it("reports a failure without stopping the cycle", async () => {
    const database = dbFor(activeSite());
    const results = await runSiteCycle(
      { ...database, crawl: { ...database.crawl, findMany: vi.fn(async () => { throw new Error("db down"); }) } } as never,
      { now: new Date("2026-12-24T09:00:00.000Z") }
    );
    expect(results[0].stages.find((entry) => entry.stage === "crawl-history")).toMatchObject({ status: "failed", detail: "db down" });
    expect(results[0].stages.find((entry) => entry.stage === "search-console")).toBeDefined();
  });
});
