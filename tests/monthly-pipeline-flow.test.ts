import { beforeEach, describe, expect, it, vi } from "vitest";

const stages = vi.hoisted(() => ({
  purchase: vi.fn(),
  topicMap: vi.fn(),
  opportunities: vi.fn(),
  detect: vi.fn(),
  rescore: vi.fn(),
  enqueue: vi.fn(),
  ensure: vi.fn(),
  previewOutcomes: vi.fn(),
  sweepOutcomes: vi.fn(),
  loadTaxonomy: vi.fn(),
  weeklyRefresh: vi.fn(),
}));

vi.mock("@/lib/research/monthly-bundle", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/research/monthly-bundle")>();
  return { ...actual, runMonthlyBundle: stages.purchase };
});
vi.mock("@/lib/research/topic-map-stage", () => ({ runTopicMapStage: stages.topicMap }));
vi.mock("@/lib/research/opportunities-stage", () => ({ runOpportunitiesStage: stages.opportunities }));
vi.mock("@/lib/funnel/backfill", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/funnel/backfill")>()),
  refreshFunnelForSite: stages.detect,
}));
vi.mock("@/lib/funnel/rescore", () => ({ rescoreProjectOpportunities: stages.rescore }));
vi.mock("@/lib/jobs/queue", () => ({ enqueueJob: stages.enqueue }));
vi.mock("@/lib/tenants/analysis", () => ({ ensureTenantAnalysis: stages.ensure }));
vi.mock("@/lib/site/context", () => ({
  resolveSiteContext: vi.fn(async () => ({ language: "en", market: null })),
}));
vi.mock("@/lib/research/topic-map-run", () => ({ runTopicMap: vi.fn() }));
vi.mock("@/lib/research/topic-taxonomy", () => ({ loadTopicTaxonomy: stages.loadTaxonomy }));
vi.mock("@/lib/research/weekly-refresh", () => ({ runWeeklyRefresh: stages.weeklyRefresh }));
vi.mock("@/lib/funnel/outcome-measurement", () => ({
  OUTCOME_MIN_DAYS: 28,
  previewDeliveredOutcomes: stages.previewOutcomes,
  sweepDeliveredOutcomes: stages.sweepOutcomes,
}));

import { runPipelineJob } from "@/lib/jobs/research-pipeline-job";
import { runSiteCycle } from "@/lib/jobs/site-cycle";
import { runResearchPipeline } from "@/lib/research/pipeline";
import { bundleKey } from "@/lib/research/schedule";
import { topicMapKey, type TopicMap } from "@/lib/research/topic-map";

const siteId = "site-1";
const projectId = "project-1";
const month = "2026-11";
const priorCompletedAt = "2026-12-01T10:00:00.000Z";
const revisedCompletedAt = "2026-12-02T10:00:00.000Z";

function mapFor(bundleCompletedAt: string): TopicMap {
  return {
    siteId,
    projectId,
    domain: "example.test",
    month,
    generatedAt: "2026-12-03T00:00:00.000Z",
    locale: { language: "en", country: null },
    marketScope: {} as TopicMap["marketScope"],
    taxonomy: [],
    business: { name: null, services: [], location: null, serviceArea: [], audience: null, differentiators: [] },
    clusters: [{ slug: "storage", queries: ["custom storage"], pages: ["/storage"] }] as unknown as TopicMap["clusters"],
    unmapped: [],
    news: [],
    ai: {} as TopicMap["ai"],
    site: { impressions: 0, clicks: 0 },
    deferred: { count: 0, impressions: 0, clicks: 0, examples: [] },
    inputs: { bundleRunId: "bundle-7", bundleCompletedAt },
    counts: {
      queries: 1,
      judgedQueries: 1,
      qualifiedQueries: 1,
      deferredQueries: 0,
      excludedQueries: 0,
      clusteredQueries: 1,
      unmappedQueries: 0,
      pages: 1,
      news: 0,
    },
  };
}

describe("monthly pipeline repair and retry flow", () => {
  beforeEach(() => {
    stages.purchase.mockReset();
    stages.topicMap.mockReset();
    stages.opportunities.mockReset();
    stages.detect.mockReset();
    stages.rescore.mockReset();
    stages.enqueue.mockReset();
    stages.ensure.mockReset();
    stages.previewOutcomes.mockReset();
    stages.sweepOutcomes.mockReset();
    stages.loadTaxonomy.mockReset();
    stages.weeklyRefresh.mockReset();
    stages.detect.mockResolvedValue({ created: 0, updated: 0, disabled: [] });
    stages.ensure.mockResolvedValue({ siteId, projectId, domain: "example.test", steps: [{ step: "business-knowledge", status: "ok" }] });
    stages.enqueue.mockImplementation(async (job) => ({ ...job, id: "queued-job", status: "PENDING" }));
    stages.previewOutcomes.mockResolvedValue({ delivered: 0, alreadyMeasured: 0, withinWindow: 0, due: [] });
    stages.sweepOutcomes.mockResolvedValue({
      measured: 0, waiting: 0, unmeasurable: 0, unbaselined: 0, alreadyMeasured: 0,
      inconclusive: 0, unjudged: 0, followUps: 0, tasks: [],
    });
    stages.loadTaxonomy.mockResolvedValue({ topics: [{ name: "Storage" }] });
    stages.weeklyRefresh.mockResolvedValue({ status: "completed", week: "2026-W45", news: { stored: 0 }, timely: { stored: 0, proposals: [] } });
  });

  it("repairs a stale same-id bundle revision, then reuses it on worker retry without another purchase", async () => {
    let storedMap = mapFor(priorCompletedAt);
    const bundleRun: {
      id: string;
      projectId: string;
      status: string;
      createdAt: Date;
      updatedAt: Date;
      completedAt: Date;
      costMicros: number;
      sourceCount: number;
      report?: { bundle?: { domain: string } };
      brief?: { domain: string };
    } = {
      id: "bundle-7",
      projectId,
      status: "COMPLETED",
      createdAt: new Date("2026-12-01T09:00:00.000Z"),
      updatedAt: new Date(revisedCompletedAt),
      completedAt: new Date(revisedCompletedAt),
      costMicros: 310_000,
      sourceCount: 7,
    };
    const db = {
      site: {
        findUnique: vi.fn(async () => ({
          id: siteId,
          domain: "example.test",
          projectId,
          retiredAt: null,
        })),
      },
      researchRun: {
        findFirst: vi.fn(async ({ where }: { where: { idempotencyKey: string } }) => {
          if (where.idempotencyKey === bundleKey(siteId, month)) return bundleRun;
          if (where.idempotencyKey === topicMapKey(siteId, month)) {
            return { id: "topic-map-1", status: "COMPLETED", report: { map: storedMap } };
          }
          return null;
        }),
      },
    } as never;

    stages.topicMap.mockImplementation(async (_db, input) => {
      if (input.refresh) storedMap = mapFor(revisedCompletedAt);
      return {
        status: input.refresh ? "completed" : "skipped",
        runId: "topic-map-1",
        map: storedMap,
        detail: input.refresh ? "repaired stale bundle revision" : "current map reused",
      };
    });

    const repair = await runResearchPipeline(db, {
      siteId,
      projectId,
      month,
      mode: "execute",
      approval: `scheduled:site-cycle:${month}`,
      reuseOnly: true,
      refreshJobMap: true,
      opportunityProducer: "detectors",
    });
    expect(repair.stages.map(({ stage, status }) => [stage, status])).toEqual([
      ["bundle", "skipped"],
      ["topic-map", "completed"],
      ["opportunities", "completed"],
    ]);
    expect(stages.topicMap).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ refresh: true, refreshJobMap: true }),
    );
    expect(stages.detect).toHaveBeenCalledWith(db, siteId, {
      detectedBy: "bundle-job", expectedSite: { projectId, domain: "example.test" },
    });

    const retry = await runPipelineJob(db, {
      siteId,
      projectId,
      month,
      approval: `scheduled:site-cycle:${month}`,
      purchaseAllowed: false,
    });
    expect(retry.status).toBe("completed");
    expect(stages.topicMap).toHaveBeenLastCalledWith(
      db,
      expect.objectContaining({ refresh: false }),
    );
    expect(stages.purchase).not.toHaveBeenCalled();
    expect(stages.detect).toHaveBeenCalledTimes(2);
  });

  it("schedules canonical purchase then a reuse-only same-id revision repair and retries without buying", async () => {
    let bundleVisible = false;
    let receipt: { report?: { bundle: { domain: string } }; brief?: { domain: string } } = {};
    const bundleRun = {
      id: "bundle-7",
      projectId,
      status: "COMPLETED",
      createdAt: new Date("2026-12-01T09:00:00.000Z"),
      updatedAt: new Date(priorCompletedAt),
      completedAt: new Date(priorCompletedAt),
      costMicros: 310_000,
      sourceCount: 7,
    };
    let storedMap = mapFor(priorCompletedAt);
    const db = {
      site: {
        findMany: vi.fn(async () => [{
          id: siteId,
          domain: "example.test",
          projectId,
          userId: "user-1",
          siteProfile: { topics: ["Storage"], audience: null },
          researchPolicy: { enabled: false, cadence: "weekly", revision: 1 },
          project: { researchBudgetTimeZone: "UTC" },
        }]),
        findUnique: vi.fn(async () => ({
          id: siteId,
          domain: "example.test",
          projectId,
          retiredAt: null,
        })),
      },
      job: {
        findUnique: vi.fn(async () => null),
        findFirst: vi.fn(async () => ({ id: "crawl-job", status: "RUNNING" })),
      },
      crawl: {
        create: vi.fn(async () => ({ id: "crawl-1" })),
        findFirst: vi.fn(async () => null),
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      evidenceRecord: { count: vi.fn(async () => 12) },
      researchRun: {
        findFirst: vi.fn(async ({ where }: { where: { idempotencyKey?: string; siteId?: string } }) => {
          if (where.idempotencyKey === bundleKey(siteId, month)) return bundleVisible ? { ...bundleRun, ...receipt } : null;
          if (where.idempotencyKey === topicMapKey(siteId, month)) {
            return { id: "topic-map-1", status: "COMPLETED", report: { map: storedMap } };
          }
          return null;
        }),
        update: vi.fn(async () => ({})),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      siteProfile: { findUnique: vi.fn(async () => ({ topics: ["Storage"], audience: null })) },
      monthlySiteReview: { findFirst: vi.fn(async () => null) },
      businessKnowledgeDocument: { findUnique: vi.fn(async () => null) },
    } as never;

    stages.purchase.mockImplementation(async () => {
      bundleVisible = true;
      return {
        status: "completed",
        runId: "bundle-7",
        paidCalls: 1,
        totalCostMicros: 310_000,
        receipt: {
          runId: "bundle-7",
          idempotencyKey: bundleKey(siteId, month),
          month,
          status: "COMPLETED",
          completedAt: priorCompletedAt,
        },
      };
    });
    stages.topicMap.mockImplementation(async (_db, input) => {
      if (input.refresh) storedMap = mapFor(bundleRun.completedAt.toISOString());
      return {
        status: input.refresh ? "completed" : "skipped",
        runId: "topic-map-1",
        map: storedMap,
        detail: input.refresh ? "refreshed for bundle revision" : "current map reused",
      };
    });

    await runSiteCycle(db, { now: new Date("2026-11-04T12:00:00.000Z"), siteIds: [siteId] });
    const canonical = stages.enqueue.mock.calls.find(([job]) => job.kind === "BUNDLE")?.[0];
    expect(canonical).toMatchObject({
      projectId,
      siteId,
      kind: "BUNDLE",
      idempotencyKey: `cycle:${month}:bundle`,
      payload: { month, approval: `scheduled:site-cycle:${month}` },
      maxAttempts: 2,
    });
    expect(canonical).toBeDefined();

    const firstRun = await runPipelineJob(db, {
      siteId,
      projectId,
      month,
      approval: canonical.payload.approval,
      purchaseAllowed: true,
      checkScheduledPurchase: async () => true,
    });
    expect(firstRun.status).toBe("completed");
    expect(stages.purchase).toHaveBeenCalledTimes(1);

    bundleRun.completedAt = new Date(revisedCompletedAt);
    bundleRun.updatedAt = new Date(revisedCompletedAt);
    storedMap = mapFor(priorCompletedAt);

    for (const receiptDomains of [
      { report: { bundle: { domain: "other.test" } }, brief: { domain: "example.test" } },
      { report: { bundle: { domain: "example.test" } }, brief: { domain: "other.test" } },
    ]) {
      receipt = receiptDomains;
      stages.enqueue.mockClear();
      const cycle = await runSiteCycle(db, { now: new Date("2026-11-04T12:00:00.000Z"), siteIds: [siteId] });
      expect(cycle[0].stages.find(({ stage }) => stage === "bundle")).toMatchObject({
        status: "failed",
        detail: expect.stringContaining("belongs to another domain"),
      });
      expect(stages.enqueue.mock.calls.some(([job]) => job.kind === "BUNDLE")).toBe(false);
    }
    receipt = {};
    stages.enqueue.mockClear();
    await runSiteCycle(db, { now: new Date("2026-11-04T12:00:00.000Z"), siteIds: [siteId] });

    const repair = stages.enqueue.mock.calls.find(([job]) => job.kind === "BUNDLE")?.[0];
    expect(repair).toMatchObject({
      projectId,
      siteId,
      kind: "BUNDLE",
      idempotencyKey: `cycle:${month}:bundle:repair:bundle-7:${revisedCompletedAt}`,
      payload: { month, domain: "example.test", approval: `scheduled:site-cycle:${month}`, reuseOnly: true },
      maxAttempts: 2,
    });
    expect(repair).toBeDefined();

    const repaired = await runPipelineJob(db, {
      siteId,
      projectId,
      month,
      approval: repair.payload.approval,
      purchaseAllowed: false,
    });
    expect(repaired.status).toBe("completed");
    expect(stages.topicMap).toHaveBeenLastCalledWith(
      db,
      expect.objectContaining({ refresh: true, refreshJobMap: true }),
    );
    expect(storedMap.inputs).toEqual({ bundleRunId: "bundle-7", bundleCompletedAt: revisedCompletedAt });

    const retry = await runPipelineJob(db, {
      siteId,
      projectId,
      month,
      approval: repair.payload.approval,
      purchaseAllowed: false,
    });
    expect(retry.status).toBe("completed");
    expect(stages.topicMap).toHaveBeenLastCalledWith(
      db,
      expect.objectContaining({ refresh: false }),
    );
    expect(stages.purchase).toHaveBeenCalledTimes(1);
    expect(stages.detect).toHaveBeenCalledTimes(3);
  });
});
