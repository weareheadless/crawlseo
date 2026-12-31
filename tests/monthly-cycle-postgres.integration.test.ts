import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const external = vi.hoisted(() => ({
  bundle: vi.fn(),
  topicMap: vi.fn(),
  opportunities: vi.fn(),
  ensure: vi.fn(),
  loadTaxonomy: vi.fn(),
  preview: vi.fn(),
  sweep: vi.fn(),
  weekly: vi.fn(),
  detect: vi.fn(),
  review: vi.fn(),
  brandscript: vi.fn(),
  analystChain: vi.fn(),
  researchRun: vi.fn(),
  researchLease: null as null | { jobId: string; workerId: string; attempt: number },
}));

vi.mock("@/lib/research/monthly-bundle", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/research/monthly-bundle")>();
  return { ...actual, runMonthlyBundle: external.bundle };
});
vi.mock("@/lib/research/topic-map-stage", () => ({ runTopicMapStage: external.topicMap }));
vi.mock("@/lib/research/opportunities-stage", () => ({ runOpportunitiesStage: external.opportunities }));
vi.mock("@/lib/tenants/analysis", () => ({ ensureTenantAnalysis: external.ensure }));
vi.mock("@/lib/research/topic-taxonomy", () => ({ loadTopicTaxonomy: external.loadTaxonomy }));
vi.mock("@/lib/research/topic-map-run", () => ({ runTopicMap: vi.fn() }));
vi.mock("@/lib/research/weekly-refresh", () => ({ runWeeklyRefresh: external.weekly }));
vi.mock("@/lib/funnel/outcome-measurement", () => ({
  OUTCOME_MIN_DAYS: 28,
  previewDeliveredOutcomes: external.preview,
  sweepDeliveredOutcomes: external.sweep,
}));
vi.mock("@/lib/funnel/backfill", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/funnel/backfill")>()),
  refreshFunnelForSite: external.detect,
}));
vi.mock("@/lib/reports/monthly-review-analyst", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/reports/monthly-review-analyst")>();
  return { ...actual, runMonthlyReview: external.review };
});
vi.mock("@/lib/brandscript/draft", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/brandscript/draft")>();
  return { ...actual, draftBrandscriptForSite: external.brandscript };
});
vi.mock("@/lib/ai/provider-chain", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai/provider-chain")>();
  return { ...actual, analystLlmChainConfigs: external.analystChain };
});
vi.mock("@/lib/research/runner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/research/runner")>();
  return { ...actual, runResearchRun: external.researchRun };
});

import { JobKind, JobStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { failJob, claimNextJob, enqueueJob } from "@/lib/jobs/queue";
import { runSiteCycle } from "@/lib/jobs/site-cycle";
import { runPipelineJob } from "@/lib/jobs/research-pipeline-job";
import { processNextJob } from "../scripts/job-worker";
import { bundleKey } from "@/lib/research/schedule";
import { topicMapKey, type TopicMap } from "@/lib/research/topic-map";
import { postgresIntegrationOptedIn } from "./helpers/postgres-test-guard";

const enabled = postgresIntegrationOptedIn("RUN_MONTHLY_CYCLE_POSTGRES_TESTS");
const integrationDescribe = enabled ? describe : describe.skip;

type Fixture = { workspaceId: string; projectId: string; siteId: string; suffix: string };
const fixtures = new Set<Fixture>();
const month = "2026-11";
const bundleCompletedAt = new Date("2026-12-01T10:00:00.000Z");
const revisedAt = new Date("2026-12-02T10:00:00.000Z");

function mapFor({ siteId, projectId, suffix }: Fixture, completedAt: Date, bundleRunId = "fixture-bundle"): TopicMap {
  return {
    siteId,
    projectId,
    domain: `cycle-${suffix}.fixture.invalid`,
    month,
    generatedAt: "2026-12-03T00:00:00.000Z",
    locale: { language: "en", country: null },
    marketScope: {} as TopicMap["marketScope"],
    taxonomy: [],
    business: { name: null, services: [], location: null, serviceArea: [], audience: null, differentiators: [] },
    clusters: [{ slug: "fixture-topic", queries: [{ query: "fixture query" }], pages: [{ url: "/fixture" }] }] as TopicMap["clusters"],
    unmapped: [],
    news: [],
    ai: {} as TopicMap["ai"],
    site: { impressions: 0, clicks: 0 },
    deferred: { count: 0, impressions: 0, clicks: 0, examples: [] },
    inputs: { bundleRunId, bundleCompletedAt: completedAt.toISOString() },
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

async function createFixture(label: string): Promise<Fixture> {
  const suffix = randomUUID().replaceAll("-", "");
  const workspace = await db.workspace.create({
    data: { externalOrganizationId: `monthly-cycle:${label}:${suffix}`, name: `Monthly cycle ${label} ${suffix}` },
    select: { id: true },
  });
  const project = await db.project.create({
    data: { workspaceId: workspace.id, externalProjectId: `monthly-cycle:${label}:${suffix}`, name: `Monthly cycle ${label}` },
    select: { id: true },
  });
  const site = await db.site.create({
    data: { projectId: project.id, domain: `cycle-${suffix}.fixture.invalid` },
    select: { id: true },
  });
  await db.siteProfile.create({
    data: { siteId: site.id, projectId: project.id, topics: ["fixture topic"], audience: "fixture audience" },
  });
  await db.researchPolicy.create({ data: { siteId: site.id, enabled: false, cadence: "weekly" } });
  const fixture = { workspaceId: workspace.id, projectId: project.id, siteId: site.id, suffix };
  fixtures.add(fixture);
  return fixture;
}

async function seedMap(fixture: Fixture, completedAt: Date) {
  const map = mapFor(fixture, completedAt);
  await db.researchRun.create({
    data: {
      siteId: fixture.siteId,
      projectId: fixture.projectId,
      kind: "MARKET",
      trigger: "SCHEDULED",
      status: "COMPLETED",
      title: "Fixture monthly topic map",
      brief: {},
      report: { map },
      idempotencyKey: topicMapKey(fixture.siteId, month),
      completedAt,
    },
  });
  return map;
}

async function scheduleCanonicalPurchase(fixture: Fixture, label: string) {
  const now = new Date("2026-11-04T12:00:00Z");
  await db.researchPolicy.update({ where: { siteId: fixture.siteId }, data: { enabled: true } });
  const market = await db.researchRun.create({ data: {
    siteId: fixture.siteId,
    projectId: fixture.projectId,
    kind: "MARKET",
    trigger: "SCHEDULED",
    status: "COMPLETED",
    policyRevision: 1,
    scheduleKey: "weekly:2026-11-02",
    title: `Fixture market research ${label}`,
    brief: {},
    completedAt: now,
  } });
  await runSiteCycle(db, { siteIds: [fixture.siteId], now });
  const job = await db.job.findFirstOrThrow({
    where: { siteId: fixture.siteId, projectId: fixture.projectId, kind: JobKind.BUNDLE,
      idempotencyKey: `cycle:${month}:bundle` },
  });
  expect(job.payload).toMatchObject({
    month, domain: `cycle-${fixture.suffix}.fixture.invalid`,
    approval: `scheduled:site-cycle:${month}`, policyRevision: 1, marketRunId: market.id,
  });
  return job;
}

function configureExternalStages() {
  external.ensure.mockImplementation(async (_db, siteId: string) => ({
    ...await db.site.findUniqueOrThrow({ where: { id: siteId }, select: { domain: true, projectId: true } }),
    siteId, steps: [{ step: "business-knowledge", status: "ok", detail: "fixture" }],
  }));
  external.loadTaxonomy.mockResolvedValue({ topics: [{ need: "fixture", ownerPage: "/fixture", pageType: "service" }] });
  external.preview.mockResolvedValue({ delivered: 0, alreadyMeasured: 0, withinWindow: 0, due: [] });
  external.sweep.mockResolvedValue({
    measured: 0, waiting: 0, unmeasurable: 0, unbaselined: 0, alreadyMeasured: 0,
    inconclusive: 0, unjudged: 0, followUps: 0, tasks: [],
  });
  external.weekly.mockResolvedValue({ status: "completed", week: "2026-W45", news: { stored: 0 }, timely: { stored: 0, proposals: [] } });
  external.detect.mockResolvedValue({ created: 0, updated: 0, disabled: [] });
  external.brandscript.mockResolvedValue({
    status: "skipped", reason: "fixture", documentId: null, revision: null, written: false,
    brandscript: null, provenanceNote: null, directCtaOwnerDeclared: false, droppedProofLines: [],
    issues: [], model: null, provider: null, usage: { promptTokens: 0, completionTokens: 0, costMicros: 0 },
    truncations: [], inputsSummary: null,
  });
  external.analystChain.mockReturnValue([{ provider: "fixture", model: "fixture-model", apiKey: "fixture" }]);
  external.researchLease = null;
  external.researchRun.mockImplementation(async (runId: string, input: { lease: { jobId: string; workerId: string; attempt: number } }) => {
    await db.researchRun.update({
      where: { id: runId },
      data: { status: "COMPLETED", completedAt: new Date(), errorCode: null },
    });
    external.researchLease = input.lease;
  });
}

integrationDescribe("monthly pipeline/queue PostgreSQL contract", () => {
  beforeAll(async () => {
    const identity = await db.$queryRaw<Array<{ db: string; user: string }>>`
      select current_database() as db, current_user as "user"
    `;
    expect(identity).toEqual([{ db: "mi_cycle", user: "postgres" }]);
    configureExternalStages();
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const fixture of fixtures) {
      await db.workspace.deleteMany({ where: { id: fixture.workspaceId } });
      fixtures.delete(fixture);
    }
    vi.clearAllMocks();
    configureExternalStages();
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it("claims the canonical purchase, covers lifecycle receipts, repairs the stale revision reuse-only, and queues the prior-month review independently", async () => {
    const fixture = await createFixture("lifecycle");
    await seedMap(fixture, bundleCompletedAt);
    let purchaseCalls = 0;
    external.bundle.mockImplementationOnce(async (_database, input) => {
      purchaseCalls += 1;
      const receipt = await db.researchRun.create({
        data: {
          siteId: fixture.siteId,
          projectId: fixture.projectId,
          kind: "SEO",
          trigger: "MANUAL",
          status: "COMPLETED",
          title: "Fixture paid bundle",
          brief: { approvalReference: input.approval },
          report: { bundle: { month } },
          idempotencyKey: bundleKey(fixture.siteId, month),
          costMicros: 0,
          completedAt: bundleCompletedAt,
        },
      });
      return {
        status: "completed",
        runId: receipt.id,
        paidCalls: 0,
        totalCostMicros: 0,
        receipt: {
          runId: receipt.id,
          idempotencyKey: bundleKey(fixture.siteId, month),
          month,
          status: "COMPLETED",
          completedAt: bundleCompletedAt.toISOString(),
        },
      };
    });
    external.topicMap.mockImplementation(async (_database, input) => {
      const current = await db.researchRun.findFirstOrThrow({
        where: { siteId: fixture.siteId, idempotencyKey: bundleKey(fixture.siteId, month) },
      });
      const resultMap = mapFor(fixture, current.completedAt!, current.id);
      const topicRun = await db.researchRun.findFirstOrThrow({
        where: { siteId: fixture.siteId, idempotencyKey: topicMapKey(fixture.siteId, month) },
      });
      await db.researchRun.update({
        where: { id: topicRun.id },
        data: { status: "COMPLETED", report: { map: resultMap } },
      });
      return { status: input.refresh ? "completed" : "skipped", runId: "fixture-topic-map", map: resultMap, detail: "fixture map" };
    });

    await runSiteCycle(db, { siteIds: [fixture.siteId], now: new Date("2026-11-04T12:00:00.000Z") });
    const canonical = await db.job.findUniqueOrThrow({
      where: { siteId_kind_idempotencyKey: { siteId: fixture.siteId, kind: JobKind.BUNDLE, idempotencyKey: `cycle:${month}:bundle` } },
    });
    expect(canonical.maxAttempts).toBe(2);
    vi.setSystemTime(new Date("2026-11-04T12:00:00Z"));
    expect(await processNextJob({ jobId: canonical.id })).toBe(true);
    vi.useRealTimers();
    expect(await db.job.findUniqueOrThrow({ where: { id: canonical.id } }))
      .toMatchObject({ status: JobStatus.COMPLETED, attempts: 1, leaseOwner: null });
    expect(external.bundle.mock.calls[0][0]).toBe(db);
    expect(external.bundle.mock.calls[0][1]).toMatchObject({
      siteId: fixture.siteId, projectId: fixture.projectId, month, approval: `scheduled:site-cycle:${month}`, resume: false,
    });
    expect(purchaseCalls).toBe(1);

    const storedBundle = await db.researchRun.findFirstOrThrow({
      where: { siteId: fixture.siteId, idempotencyKey: bundleKey(fixture.siteId, month) },
    });
    await db.researchRun.update({ where: { id: storedBundle.id }, data: { status: "PARTIAL" } });
    const partialResult = await runPipelineJob(db, { siteId: fixture.siteId, projectId: fixture.projectId, month, purchaseAllowed: false });
    expect(partialResult.status).toBe("partial");
    expect(purchaseCalls).toBe(1);
    await db.researchRun.update({ where: { id: storedBundle.id }, data: { status: "FAILED" } });
    const failedResult = await runPipelineJob(db, { siteId: fixture.siteId, projectId: fixture.projectId, month, purchaseAllowed: false });
    expect(failedResult.status).toBe("failed");
    expect(purchaseCalls).toBe(1);
    await db.researchRun.update({ where: { id: storedBundle.id }, data: { status: "COMPLETED", completedAt: bundleCompletedAt } });

    await db.researchRun.update({ where: { id: storedBundle.id }, data: { completedAt: revisedAt } });
    await runSiteCycle(db, { siteIds: [fixture.siteId], now: new Date("2026-11-04T12:00:00.000Z") });
    const repair = await db.job.findFirst({
      where: {
        siteId: fixture.siteId,
        kind: JobKind.BUNDLE,
        idempotencyKey: `cycle:${month}:bundle:repair:${storedBundle.id}:${revisedAt.toISOString()}`,
      },
    });
    expect(repair).toMatchObject({
      maxAttempts: 2,
      payload: { month, domain: `cycle-${fixture.suffix}.fixture.invalid`, approval: `scheduled:site-cycle:${month}`, reuseOnly: true },
    });
    expect(purchaseCalls).toBe(1);
    external.detect.mockRejectedValueOnce(new Error("temporary detector failure"));
    expect(await processNextJob({ jobId: repair!.id })).toBe(true);
    expect(purchaseCalls).toBe(1);
    const waiting = await db.job.findUniqueOrThrow({ where: { id: repair!.id } });
    expect(waiting).toMatchObject({ status: JobStatus.PENDING, attempts: 1, lastErrorCode: "JOB_EXECUTION_FAILED" });
    await db.job.update({ where: { id: repair!.id }, data: { nextAttemptAt: new Date(Date.now() - 1_000) } });
    expect(await processNextJob({ jobId: repair!.id })).toBe(true);
    expect(await db.job.findUniqueOrThrow({ where: { id: repair!.id } }))
      .toMatchObject({ status: JobStatus.COMPLETED, attempts: 2 });
    expect(await db.syncRun.findMany({
      where: { jobId: repair!.id }, select: { status: true, attempt: true }, orderBy: { attempt: "asc" },
    })).toEqual([{ status: "FAILED", attempt: 1 }, { status: "COMPLETED", attempt: 2 }]);
    expect(purchaseCalls).toBe(1);

    await db.crawl.create({
      data: {
        siteId: fixture.siteId,
        status: "COMPLETED",
        startedAt: new Date("2026-12-31T12:00:00.000Z"),
        finishedAt: new Date("2026-12-31T12:05:00.000Z"),
      },
    });
    const bundleCallsBeforeReview = external.bundle.mock.calls.length;
    await runSiteCycle(db, { siteIds: [fixture.siteId], now: new Date("2027-01-02T12:00:00.000Z") });
    const reviewJob = await db.job.findFirstOrThrow({
      where: { siteId: fixture.siteId, kind: JobKind.MONTHLY_REVIEW },
    });
    expect(reviewJob).toMatchObject({
      projectId: fixture.projectId,
      siteId: fixture.siteId,
      kind: JobKind.MONTHLY_REVIEW,
      idempotencyKey: "cycle:2027-01:monthly-review",
      maxAttempts: 1,
      payload: {
        month: "2027-01",
        reviewedMonth: "2026-12",
        cutoff: "2026-12-31T23:59:59.999Z",
      },
    });
    const reviewJobIdentity = {
      id: reviewJob.id,
      projectId: reviewJob.projectId,
      siteId: reviewJob.siteId,
      kind: reviewJob.kind,
      idempotencyKey: reviewJob.idempotencyKey,
      maxAttempts: reviewJob.maxAttempts,
      payload: reviewJob.payload,
    };
    await runSiteCycle(db, { siteIds: [fixture.siteId], now: new Date("2027-01-02T12:00:00.000Z") });
    expect(await db.job.count({
      where: { siteId: fixture.siteId, kind: JobKind.MONTHLY_REVIEW, idempotencyKey: "cycle:2027-01:monthly-review" },
    })).toBe(1);
    expect(await db.job.findUniqueOrThrow({ where: { id: reviewJob.id } })).toMatchObject(reviewJobIdentity);

    external.review.mockResolvedValueOnce({
      status: "valid",
      review: {
        diagnosis: { happened: "Fixture review.", year: "Fixture year.", cause: "Unknown.", attribution: "Unknown.", claims: [] },
        initiatives: [],
        interventions: [],
        not_now: [],
        last_month_verdict: "No prior fixture review.",
        quality_findings: [],
        card_placements: [],
      },
      raw: null,
      issues: [],
      spend: { toolCalls: 0, paidCalls: 0, costMicros: 0 },
      usage: { promptTokens: 0, completionTokens: 0, costMicros: 0 },
      promptChars: 0,
      turns: 1,
      model: "fixture-model",
      provider: null,
    });
    expect(await processNextJob({ jobId: reviewJob.id })).toBe(true);
    const completedReviewJob = await db.job.findUniqueOrThrow({ where: { id: reviewJob.id } });
    expect(completedReviewJob.lastErrorCode).toBeNull();
    expect(completedReviewJob).toMatchObject({ status: JobStatus.COMPLETED, attempts: 1, leaseOwner: null });
    expect(external.review).toHaveBeenCalledTimes(1);
    expect(external.review.mock.calls[0][0]).toMatchObject({
      projectId: fixture.projectId,
      siteId: fixture.siteId,
      cutoff: new Date("2026-12-31T23:59:59.999Z"),
    });
    const persistedReview = await db.monthlySiteReview.findUniqueOrThrow({
      where: { siteId_cutoff: { siteId: fixture.siteId, cutoff: new Date("2026-12-31T23:59:59.999Z") } },
    });
    expect(persistedReview).toMatchObject({
      projectId: fixture.projectId,
      siteId: fixture.siteId,
      status: "valid",
      model: "fixture-model",
      paidCalls: 0,
      costMicros: BigInt(0),
    });
    expect(persistedReview.review).toMatchObject({ last_month_verdict: "No prior fixture review." });
    expect(await db.job.findFirst({
      where: { siteId: fixture.siteId, kind: JobKind.BUNDLE, idempotencyKey: `cycle:2027-01:bundle` },
    })).toBeNull();

    await runSiteCycle(db, { siteIds: [fixture.siteId], now: new Date("2027-01-02T12:00:00.000Z") });
    expect(await db.job.count({
      where: { siteId: fixture.siteId, kind: JobKind.MONTHLY_REVIEW, idempotencyKey: "cycle:2027-01:monthly-review" },
    })).toBe(1);
    expect(await db.job.findUniqueOrThrow({ where: { id: reviewJob.id } })).toMatchObject({
      ...reviewJobIdentity,
      status: JobStatus.COMPLETED,
    });
    expect(await db.monthlySiteReview.count({
      where: { siteId: fixture.siteId, cutoff: new Date("2026-12-31T23:59:59.999Z") },
    })).toBe(1);
    expect(external.review).toHaveBeenCalledTimes(1);
    expect(external.bundle).toHaveBeenCalledTimes(bundleCallsBeforeReview);

    // A February retry can still be waiting when March opens. Its evidence
    // window must stay in January and March must have its own job.
    const schedule = (date: string) => runSiteCycle(db, { siteIds: [fixture.siteId], now: new Date(`${date}T12:00:00Z`) });
    const reviewFor = (cycle: string) => db.job.findFirstOrThrow({
      where: { siteId: fixture.siteId, projectId: fixture.projectId, kind: JobKind.MONTHLY_REVIEW,
        idempotencyKey: `cycle:${cycle}` },
    });
    await schedule("2027-02-02");
    const february = await reviewFor("2027-02:monthly-review");
    external.review.mockRejectedValueOnce(new Error("fixture analyst unavailable"));
    expect(await processNextJob({ jobId: february.id })).toBe(true);
    expect((await reviewFor("2027-02:monthly-review")).status).toBe("FAILED");
    await schedule("2027-02-28");
    const retry = await reviewFor("2027-02:monthly-review:retry");
    expect(retry).toMatchObject({ maxAttempts: 1, payload: february.payload });
    await schedule("2027-03-02");
    const march = await reviewFor("2027-03:monthly-review");
    expect(march.payload).toMatchObject({ reviewedMonth: "2027-02" });
    external.review.mockResolvedValueOnce(await external.review.mock.results[0].value);
    expect(await processNextJob({ jobId: retry.id })).toBe(true);
    expect((await reviewFor("2027-02:monthly-review:retry")).status).toBe("COMPLETED");
    expect(external.review.mock.calls.at(-1)?.[0].cutoff).toEqual(new Date("2027-01-31T23:59:59.999Z"));
    expect((await reviewFor("2027-03:monthly-review")).status).toBe("PENDING");
    expect(external.bundle).toHaveBeenCalledTimes(bundleCallsBeforeReview);
  });

  it("blocks legacy dispatch, orphan repairs and a second canonical claim without a receipt", async () => {
    const { siteId, projectId, suffix } = await createFixture("no-receipt");
    const payload = {
      month, approval: `scheduled:site-cycle:${month}`,
      domain: `cycle-${suffix}.fixture.invalid`, policyRevision: 1, marketRunId: null,
    };
    const key = `cycle:${month}:bundle`;
    external.bundle.mockRejectedValueOnce(new Error("interrupted before receipt"));
    const canonical = await enqueueJob({ siteId, projectId, kind: JobKind.BUNDLE, payload, idempotencyKey: key, maxAttempts: 2 });
    vi.setSystemTime(new Date("2026-11-04T12:00:00Z"));
    expect(await processNextJob({ jobId: canonical.id })).toBe(true);
    vi.useRealTimers();
    expect(await db.job.findUniqueOrThrow({ where: { id: canonical.id } }))
      .toMatchObject({ status: JobStatus.PENDING, attempts: 1, lastErrorCode: expect.stringContaining("interrupted before receipt") });
    await db.job.update({ where: { id: canonical.id }, data: { nextAttemptAt: new Date(0) } });
    const legacy = await enqueueJob({
      siteId, projectId, kind: JobKind.RESEARCH_RUN, payload: { ...payload, pipeline: "monthly" }, idempotencyKey: key,
    });
    const repair = await enqueueJob({
      siteId, projectId, kind: JobKind.BUNDLE, payload: { ...payload, reuseOnly: true }, idempotencyKey: `${key}:repair:missing`,
    });
    for (const job of [canonical, legacy, repair]) {
      expect(await processNextJob({ jobId: job.id })).toBe(true);
      expect(await db.job.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({
        status: JobStatus.FAILED, attempts: job === canonical ? 2 : 1,
        lastErrorCode: expect.stringContaining("no receipt to reuse"),
      });
    }
    expect(external.bundle).toHaveBeenCalledTimes(1);
    expect(external.topicMap).not.toHaveBeenCalled();
  });

  it("rechecks policy ownership after scheduling and refuses a stale first claim", async () => {
    const fixture = await createFixture("changed-policy");
    await seedMap(fixture, bundleCompletedAt);
    const { siteId, projectId } = fixture;
    const now = new Date("2026-11-04T12:00:00Z");
    await db.researchPolicy.update({ where: { siteId }, data: { enabled: true } });
    const market = await db.researchRun.create({ data: {
      siteId, projectId, kind: "MARKET", trigger: "SCHEDULED", status: "COMPLETED", policyRevision: 1,
      scheduleKey: "weekly:2026-11-02", title: "Fixture market research", brief: {}, completedAt: now,
    } });
    await runSiteCycle(db, { siteIds: [siteId], now });
    const canonical = await db.job.findFirstOrThrow({ where: { siteId, projectId, kind: JobKind.BUNDLE } });
    expect(canonical.payload).toMatchObject({ policyRevision: 1, marketRunId: market.id });
    await db.researchPolicy.update({ where: { siteId }, data: { revision: { increment: 1 } } });
    vi.setSystemTime(now);
    expect(await processNextJob({ jobId: canonical.id })).toBe(true);
    expect(await db.job.findUniqueOrThrow({ where: { id: canonical.id } })).toMatchObject({
      attempts: 1, status: JobStatus.FAILED, lastErrorCode: expect.stringContaining("no receipt to reuse"),
    });
    expect(external.bundle).not.toHaveBeenCalled();
  });

  it("stops a canonical first claim when research policy changes after planning begins", async () => {
    const fixture = await createFixture("policy-during-plan");
    await seedMap(fixture, bundleCompletedAt);
    const canonical = await scheduleCanonicalPurchase(fixture, "policy-during-plan");
    let purchaseChecks = 0;
    external.bundle.mockImplementation(async (_database, input) => {
      expect(input.checkScheduledPurchase).toBeTypeOf("function");
      expect(await input.checkScheduledPurchase()).toBe(true);
      purchaseChecks += 1;
      await db.researchPolicy.update({ where: { siteId: fixture.siteId }, data: { revision: { increment: 1 } } });
      expect(await input.checkScheduledPurchase()).toBe(false);
      purchaseChecks += 1;
      throw new Error("scheduled purchase authority changed during planning");
    });

    vi.setSystemTime(new Date("2026-11-04T12:00:00Z"));
    expect(await processNextJob({ jobId: canonical.id })).toBe(true);

    expect(purchaseChecks).toBe(2);
    expect(external.bundle).toHaveBeenCalledOnce();
    expect(await db.researchRun.findFirst({
      where: { siteId: fixture.siteId, idempotencyKey: bundleKey(fixture.siteId, month) },
    })).toBeNull();
    expect(await db.job.findUniqueOrThrow({ where: { id: canonical.id } }))
      .toMatchObject({ attempts: 1, status: JobStatus.PENDING });
  });

  it("stops a canonical first claim when the site retires after planning begins", async () => {
    const fixture = await createFixture("retired-during-plan");
    await seedMap(fixture, bundleCompletedAt);
    const canonical = await scheduleCanonicalPurchase(fixture, "retired-during-plan");
    let purchaseChecks = 0;
    external.bundle.mockImplementationOnce(async (_database, input) => {
      expect(input.checkScheduledPurchase).toBeTypeOf("function");
      expect(await input.checkScheduledPurchase()).toBe(true);
      purchaseChecks += 1;
      await db.site.update({ where: { id: fixture.siteId }, data: { retiredAt: new Date() } });
      expect(await input.checkScheduledPurchase()).toBe(false);
      purchaseChecks += 1;
      throw new Error("scheduled purchase authority changed during planning");
    });

    vi.setSystemTime(new Date("2026-11-04T12:00:00Z"));
    expect(await processNextJob({ jobId: canonical.id })).toBe(true);

    expect(purchaseChecks).toBe(2);
    expect(external.bundle).toHaveBeenCalledOnce();
    expect(await db.researchRun.findFirst({
      where: { siteId: fixture.siteId, idempotencyKey: bundleKey(fixture.siteId, month) },
    })).toBeNull();
    expect(await db.job.findUniqueOrThrow({ where: { id: canonical.id } }))
      .toMatchObject({ attempts: 1, status: JobStatus.PENDING });
  });

  it("stops a canonical first claim when its lease expires after planning begins", async () => {
    const fixture = await createFixture("lease-during-plan");
    await seedMap(fixture, bundleCompletedAt);
    const canonical = await scheduleCanonicalPurchase(fixture, "lease-during-plan");
    let purchaseChecks = 0;
    external.bundle.mockImplementationOnce(async (_database, input) => {
      expect(input.checkScheduledPurchase).toBeTypeOf("function");
      expect(await input.checkScheduledPurchase()).toBe(true);
      purchaseChecks += 1;
      await db.job.update({
        where: { id: canonical.id },
        data: { leaseExpiresAt: new Date(Date.now() - 1_000) },
      });
      expect(await input.checkScheduledPurchase()).toBe(false);
      purchaseChecks += 1;
      throw new Error("scheduled purchase lease expired during planning");
    });

    vi.setSystemTime(new Date("2026-11-04T12:00:00Z"));
    expect(await processNextJob({ jobId: canonical.id })).toBe(true);

    expect(purchaseChecks).toBe(2);
    expect(external.bundle).toHaveBeenCalledOnce();
    expect(await db.researchRun.findFirst({
      where: { siteId: fixture.siteId, idempotencyKey: bundleKey(fixture.siteId, month) },
    })).toBeNull();
    expect(await db.job.findUniqueOrThrow({ where: { id: canonical.id } })).toMatchObject({
      attempts: 1, status: JobStatus.PENDING, leaseOwner: null, leaseExpiresAt: null,
    });
  });

  it("resets a stale scheduled MARKET run and queues exactly one retry in the same tick", async () => {
    const fixture = await createFixture("lost-market-run");
    const now = new Date("2026-11-04T12:00:00Z");
    await db.researchPolicy.update({ where: { siteId: fixture.siteId }, data: { enabled: true } });
    const scheduleKey = "weekly:2026-11-02";
    const run = await db.researchRun.create({
      data: {
        siteId: fixture.siteId, projectId: fixture.projectId, kind: "MARKET", trigger: "SCHEDULED",
        status: "RUNNING", policyRevision: 1, scheduleKey, title: "Lost scheduled research",
        brief: {}, startedAt: new Date(now.getTime() - 3 * 60 * 60 * 1000),
        dispatchAttempt: 4, dispatchJobKey: "research-run:prior-attempt",
      },
    });

    const result = await runSiteCycle(db, { siteIds: [fixture.siteId], now });
    const retryKey = `research-run:${run.id}:retry`;
    const retriedRun = await db.researchRun.findUniqueOrThrow({ where: { id: run.id } });
    const retryJobs = await db.job.findMany({
      where: { siteId: fixture.siteId, kind: JobKind.RESEARCH_RUN, idempotencyKey: retryKey },
    });

    expect(result[0]?.stages.find(({ stage }) => stage === "research")).toMatchObject({ status: "queued" });
    expect(retriedRun).toMatchObject({
      status: "QUEUED", errorCode: null, dispatchAttempt: 4, dispatchJobKey: retryKey,
    });
    expect(retryJobs).toHaveLength(1);
    expect(retryJobs[0]).toMatchObject({
      siteId: fixture.siteId, projectId: fixture.projectId, kind: JobKind.RESEARCH_RUN,
      status: JobStatus.PENDING, idempotencyKey: retryKey, maxAttempts: 1,
      payload: { researchRunId: run.id },
    });
  });

  it("dispatches a scheduler-issued MARKET retry through the worker with the retry lease", async () => {
    const fixture = await createFixture("market-retry-worker");
    const now = new Date("2026-11-04T12:00:00Z");
    await db.researchPolicy.update({ where: { siteId: fixture.siteId }, data: { enabled: true } });
    const run = await db.researchRun.create({
      data: {
        siteId: fixture.siteId,
        projectId: fixture.projectId,
        kind: "MARKET",
        trigger: "SCHEDULED",
        status: "FAILED",
        policyRevision: 1,
        scheduleKey: "weekly:2026-11-02",
        title: "Retryable scheduled research",
        brief: {},
        errorCode: "PROVIDER_FAILED",
        completedAt: new Date("2026-11-03T12:00:00Z"),
        dispatchAttempt: 1,
        dispatchJobKey: "research-run:previous",
      },
    });

    const scheduled = await runSiteCycle(db, { siteIds: [fixture.siteId], now });
    expect(scheduled[0]?.stages.find(({ stage }) => stage === "research")).toMatchObject({ status: "queued" });
    const retryKey = `research-run:${run.id}:retry`;
    const retryJob = await db.job.findFirstOrThrow({
      where: { siteId: fixture.siteId, kind: JobKind.RESEARCH_RUN, idempotencyKey: retryKey },
    });
    expect(retryJob).toMatchObject({
      status: JobStatus.PENDING,
      maxAttempts: 1,
      payload: { researchRunId: run.id },
    });

    vi.setSystemTime(now);
    expect(await processNextJob({ jobId: retryJob.id })).toBe(true);
    vi.useRealTimers();

    expect(external.researchRun).toHaveBeenCalledOnce();
    expect(external.researchRun.mock.calls[0][0]).toBe(run.id);
    expect(external.researchLease).toMatchObject({ jobId: retryJob.id, attempt: 1 });
    expect(external.researchLease?.workerId).toEqual(expect.any(String));
    expect(await db.researchRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
      status: "COMPLETED",
      dispatchJobKey: retryKey,
      dispatchAttempt: 1,
    });
    expect(await db.job.findUniqueOrThrow({ where: { id: retryJob.id } })).toMatchObject({
      status: JobStatus.COMPLETED,
      attempts: 1,
    });
    expect(await db.syncRun.findMany({
      where: { jobId: retryJob.id },
      select: { status: true, attempt: true },
    })).toEqual([{ status: "COMPLETED", attempt: 1 }]);
  });

  it("rejects a pre-existing retry job whose payload has extra keys", async () => {
    const fixture = await createFixture("retry-extra-payload");
    const now = new Date("2026-11-04T12:00:00Z");
    await db.researchPolicy.update({ where: { siteId: fixture.siteId }, data: { enabled: true } });
    const run = await db.researchRun.create({
      data: {
        siteId: fixture.siteId, projectId: fixture.projectId, kind: "MARKET", trigger: "SCHEDULED",
        status: "FAILED", policyRevision: 1, scheduleKey: "weekly:2026-11-02",
        title: "Failed scheduled research", brief: {}, errorCode: "PROVIDER_FAILED",
        completedAt: new Date("2026-11-03T12:00:00Z"),
      },
    });
    const retryKey = `research-run:${run.id}:retry`;
    await enqueueJob({
      siteId: fixture.siteId, projectId: fixture.projectId, kind: JobKind.RESEARCH_RUN,
      payload: { researchRunId: run.id, extra: true }, idempotencyKey: retryKey, maxAttempts: 1,
    });

    const result = await runSiteCycle(db, { siteIds: [fixture.siteId], now });

    expect(result[0]?.stages.find(({ stage }) => stage === "research")).toMatchObject({ status: "failed" });
    expect(await db.researchRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
      status: "FAILED", errorCode: "PROVIDER_FAILED",
    });
  });

  it("rolls back the retry claim when enqueue fails", async () => {
    const fixture = await createFixture("retry-enqueue-rollback");
    const now = new Date("2026-11-04T12:00:00Z");
    await db.researchPolicy.update({ where: { siteId: fixture.siteId }, data: { enabled: true } });
    const run = await db.researchRun.create({
      data: {
        siteId: fixture.siteId, projectId: fixture.projectId, kind: "MARKET", trigger: "SCHEDULED",
        status: "FAILED", policyRevision: 1, scheduleKey: "weekly:2026-11-02",
        title: "Failed scheduled research", brief: {}, errorCode: "PROVIDER_FAILED",
        completedAt: new Date("2026-11-03T12:00:00Z"), dispatchAttempt: 3,
        dispatchJobKey: "research-run:previous",
      },
    });
    const retryKey = `research-run:${run.id}:retry`;
    const failingDb = db.$extends({
      query: {
        job: {
          async create({ args, query }) {
            if (args.data.kind === JobKind.RESEARCH_RUN && args.data.idempotencyKey === retryKey) {
              throw new Error("injected retry enqueue failure");
            }
            return query(args);
          },
        },
      },
    });

    // Prisma drops $on from an extended client's type. Inject only the
    // transaction that exercises the rollback; keep the normal cycle client.
    const cycleDb = new Proxy(db, {
      get(target, key) {
        return key === "$transaction" ? failingDb.$transaction.bind(failingDb) : Reflect.get(target, key);
      },
    });
    const result = await runSiteCycle(cycleDb, { siteIds: [fixture.siteId], now });

    expect(result[0]?.stages.find(({ stage }) => stage === "research")).toMatchObject({
      status: "failed", detail: expect.stringContaining("injected retry enqueue failure"),
    });
    expect(await db.researchRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
      status: "FAILED", errorCode: "PROVIDER_FAILED", dispatchAttempt: 3, dispatchJobKey: "research-run:previous",
    });
    expect(await db.job.count({
      where: { siteId: fixture.siteId, kind: JobKind.RESEARCH_RUN, idempotencyKey: retryKey },
    })).toBe(0);
  });

  it("treats a failed canonical job without a receipt as refused and does not requeue or buy", async () => {
    const fixture = await createFixture("refused");
    await seedMap(fixture, bundleCompletedAt);
    const idempotencyKey = `cycle:${month}:bundle`;
    const refusedJob = await enqueueJob({
      projectId: fixture.projectId,
      siteId: fixture.siteId,
      kind: JobKind.BUNDLE,
      payload: { month, approval: `scheduled:site-cycle:${month}` },
      idempotencyKey,
      maxAttempts: 2,
    });
    const claimed = await claimNextJob(`monthly-cycle-${fixture.suffix}`, 120, refusedJob.id);
    expect(claimed).toMatchObject({ status: JobStatus.RUNNING, attempts: 1 });
    await failJob(claimed!, `monthly-cycle-${fixture.suffix}`, "BUNDLE_REFUSED: no eligible evidence", { terminal: true });

    const result = await runSiteCycle(db, {
      siteIds: [fixture.siteId],
      now: new Date("2026-11-04T12:00:00.000Z"),
    });
    expect(result[0]?.stages.find(({ stage }) => stage === "bundle")).toMatchObject({
      status: "failed",
      detail: expect.stringContaining("BUNDLE_REFUSED: no eligible evidence"),
    });
    expect(await db.researchRun.findFirst({
      where: { siteId: fixture.siteId, idempotencyKey: bundleKey(fixture.siteId, month) },
    })).toBeNull();
    expect(await db.job.count({
      where: { siteId: fixture.siteId, kind: JobKind.BUNDLE, idempotencyKey },
    })).toBe(1);
  });
});
