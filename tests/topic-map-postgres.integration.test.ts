import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const controlled = vi.hoisted(() => ({
  input: vi.fn(),
  synthesis: vi.fn(),
  map: vi.fn(),
  draft: vi.fn(),
}));

vi.mock("@/lib/research/topic-map", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/research/topic-map")>();
  return {
    ...actual,
    loadTopicMapData: controlled.input,
    buildTopicMap: controlled.map,
    synthesizeTopicMap: controlled.synthesis,
  };
});
vi.mock("@/lib/research/demand-candidates", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/research/demand-candidates")>();
  return { ...actual, researchCandidateQueries: vi.fn(async () => ({ candidates: [], unclaimed: [] })) };
});
vi.mock("@/lib/brandscript/story", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/brandscript/story")>();
  return { ...actual, readBrandscriptStory: vi.fn(async () => null) };
});
vi.mock("@/lib/research/opportunity-drafting", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/research/opportunity-drafting")>();
  return { ...actual, draftProposals: controlled.draft };
});

import { db } from "@/lib/db";
import { bundleKey } from "@/lib/research/schedule";
import { loadTaxonomyReview } from "@/lib/research/taxonomy-review";
import { topicMapKey, type TopicMap } from "@/lib/research/topic-map";
import { runTopicMap, TopicMapRunError } from "@/lib/research/topic-map-run";
import { runOpportunitiesStage } from "@/lib/research/opportunities-stage";
import { proposalIdentity } from "@/lib/research/opportunity-drafting";
import type { Proposal } from "@/lib/research/opportunity-generation";
import { postgresIntegrationOptedIn } from "./helpers/postgres-test-guard";

const enabled = postgresIntegrationOptedIn("RUN_MONTHLY_CYCLE_POSTGRES_TESTS");
const integrationDescribe = enabled ? describe : describe.skip;

type Fixture = { workspaceId: string; projectId: string; siteId: string; suffix: string };
const fixtures = new Set<Fixture>();
const month = "2026-11";
const receiptAt = new Date("2026-12-01T10:00:00.000Z");
const priorAt = new Date("2026-12-02T10:00:00.000Z");
const runAt = new Date("2026-12-03T10:00:00.000Z");

const jobMap = {
  version: 1,
  proposedBy: "fixture",
  model: "controlled-test",
  generatedAt: "2026-11-30T10:00:00.000Z",
  jobs: [{
    slug: "fixture-need",
    statement: "I want a useful fixture guide",
    who: "buyer",
    stage: "research",
    language: "en",
    market: { scope: "international", places: [] },
    businessFit: "serves",
    topic: {
      name: "Fixture need",
      kind: "market",
      intent: "informational",
      relevance: "medium",
      coverageKind: "content",
      offerKey: "fixture-offer",
      needTerms: ["fixture need"],
      localIntent: [],
      actionHint: "",
    },
    queries: ["fixture query"],
    page: "/fixture",
    segments: [],
    reason: "Controlled integration fixture.",
  }],
  verdicts: [],
  counts: { sent: 1, assigned: 1, judged: 1, queries: 1, carried: 0, deferred: 0 },
  pageTypeRules: [{ type: "other", pattern: "/fixture" }],
  excludePaths: [],
  pageJobs: [],
  newsQueries: [],
  summary: null,
};

function topicMap(siteId: string, projectId: string, opts: { invalidSecondIntent?: boolean } = {}): TopicMap {
  const cluster = (slug: string, intent: string) => ({
    slug,
    name: `Fixture ${slug}`,
    topicSummary: `Fixture summary ${slug}`,
    intent,
    relevance: "medium",
    rationale: "controlled fixture",
    coverage: {},
    visibility: {},
    pages: [],
    gaps: [],
    excludedQueries: [],
    metrics: {},
    actionHint: "",
    confidence: 0.8,
    queries: [{
      query: `fixture query ${slug}`,
      impressions: 10,
      clicks: 1,
      position: 4,
      volume: 20,
      observedAt: receiptAt,
    }],
  });
  return {
    siteId,
    projectId,
    domain: "fixture.invalid",
    month,
    generatedAt: "2026-12-03T10:00:00.000Z",
    locale: { language: "en", country: null },
    marketScope: {} as TopicMap["marketScope"],
    taxonomy: [],
    business: { name: null, services: [], location: null, serviceArea: [], audience: null, differentiators: [] },
    clusters: [
      cluster("fixture-topic", "informational"),
      ...(opts.invalidSecondIntent ? [cluster("second-topic", "not-a-cluster-intent")] : []),
    ] as unknown as TopicMap["clusters"],
    unmapped: [],
    news: [],
    ai: { available: false, model: null, error: null } as TopicMap["ai"],
    site: { impressions: 0, clicks: 0 },
    deferred: { count: 0, impressions: 0, clicks: 0, examples: [] },
    inputs: { bundleRunId: "", bundleCompletedAt: receiptAt.toISOString() },
    counts: {
      queries: 1, judgedQueries: 1, qualifiedQueries: 1, deferredQueries: 0,
      excludedQueries: 0, clusteredQueries: 1, unmappedQueries: 0, pages: 1, news: 0,
    },
  } as TopicMap;
}

async function createFixture(label: string): Promise<Fixture> {
  const suffix = randomUUID().replaceAll("-", "");
  const workspace = await db.workspace.create({
    data: { externalOrganizationId: `topic-map:${label}:${suffix}`, name: `Topic map ${label} ${suffix}` },
    select: { id: true },
  });
  const project = await db.project.create({
    data: { workspaceId: workspace.id, externalProjectId: `topic-map:${label}:${suffix}`, name: `Topic map ${label}` },
    select: { id: true },
  });
  const site = await db.site.create({
    data: { projectId: project.id, domain: `topic-${suffix}.fixture.invalid` },
    select: { id: true },
  });
  await db.siteProfile.create({
    data: {
      siteId: site.id,
      projectId: project.id,
      constraints: {
        jobMap,
        taxonomyReview: {
          approvedBy: "human:prior-review",
          approvedAt: "2026-11-20T10:00:00.000Z",
          runId: "prior-run",
          month,
          reviewedBy: "fixture-reviewer",
          reviewedAt: "2026-11-21T10:00:00.000Z",
        },
      },
    },
  });
  const fixture = { workspaceId: workspace.id, projectId: project.id, siteId: site.id, suffix };
  fixtures.add(fixture);
  return fixture;
}

async function seedReceipts(fixture: Fixture, forDrafting = false) {
  const bundle = await db.researchRun.create({
    data: {
      siteId: fixture.siteId,
      projectId: fixture.projectId,
      kind: forDrafting ? "SEO" : "MARKET",
      trigger: "SCHEDULED",
      status: "COMPLETED",
      title: "Fixture bundle receipt",
      brief: {},
      report: { bundle: { month } },
      idempotencyKey: bundleKey(fixture.siteId, month),
      completedAt: receiptAt,
    },
    select: { id: true },
  });
  const priorMap = topicMap(fixture.siteId, fixture.projectId);
  priorMap.domain = `topic-${fixture.suffix}.fixture.invalid`;
  priorMap.inputs.bundleRunId = bundle.id;
  const topicRun = await db.researchRun.create({
    data: {
      siteId: fixture.siteId,
      projectId: fixture.projectId,
      kind: "SEO",
      trigger: "MANUAL",
      status: "COMPLETED",
      title: `Prior topic map ${month}`,
      brief: { month, approvalReference: "human:prior-review" },
      report: { map: priorMap, marker: "prior-report" },
      idempotencyKey: topicMapKey(fixture.siteId, month),
      completedAt: priorAt,
    },
    select: { id: true },
  });
  const priorCluster = await db.demandMapCluster.create({
    data: {
      projectId: fixture.projectId,
      siteId: fixture.siteId,
      slug: "fixture-topic",
      identityKey: "topic:fixture-topic",
      name: "Prior fixture topic",
      topicSummary: "Prior cluster state",
      intent: "informational",
      businessRelevance: { marker: "prior-cluster" },
      proposedBy: "topic-map-v1",
      confidence: 0.5,
    },
    select: { id: true },
  });
  return { bundleId: bundle.id, topicRunId: topicRun.id, priorClusterId: priorCluster.id, priorMap };
}

function emptyDraft(overrides: Record<string, unknown> = {}) {
  return {
    proposals: [],
    errors: [],
    rejected: [],
    truncations: [],
    summary: "No proposal is warranted.",
    model: "controlled-test",
    pageDecisions: [],
    undecided: [],
    ...overrides,
  };
}

async function draftFixture(label: string) {
  const fixture = await createFixture(label);
  const { siteId, projectId } = fixture;
  const seeded = await seedReceipts(fixture, true);
  const evidence = await db.evidenceRecord.create({
    data: {
      projectId, siteId, kind: "knowledge_fact", producer: "fixture", observedAt: priorAt,
      observationHash: fixture.suffix, dimensions: { field: "services", value: "Fixture service" }, metrics: {},
    },
  });
  const proposal: Proposal = {
    dedupKey: "", title: "New guide", lane: "content_business", kind: "article",
    summary: "Explain the fixture service.", whyNow: null, evidenceRefs: [evidence.id],
    target: { newAsset: true, url: null, section: null }, action: "Write the guide.",
    expectedOutcome: "More readers reach the service.", effort: "small", confidence: null,
    confidenceReason: null, expiresAt: null, topicSlug: "fixture-topic", sources: [],
  };
  proposal.dedupKey = proposalIdentity(proposal);
  const execute = () => runOpportunitiesStage(db, {
    siteId, month, mode: "execute", refresh: true, approval: "fixture:approval", ai: false,
  });
  return { siteId, projectId, ...seeded, proposal, execute };
}

function configure(fixture: Fixture, bundleId: string, map = topicMap(fixture.siteId, fixture.projectId)) {
  const data = {
    context: {
      language: "en", market: "fixture market", audienceMarket: null, audienceCountry: null,
      audienceCountries: [], audienceLanguages: [], audience: null,
    },
    fields: {},
    marketScope: { offers: [] },
    indexablePages: [{ url: `https://${fixture.siteId}.fixture.invalid/fixture`, path: "/fixture", title: "Fixture", h1: "Fixture", wordCount: 100 }],
    pages: [],
    queries: [],
    bundle: { runId: bundleId, completedAt: receiptAt },
  };
  controlled.input.mockResolvedValue(data);
  controlled.map.mockReturnValue({
    ...map, domain: `topic-${fixture.suffix}.fixture.invalid`, inputs: { ...map.inputs, bundleRunId: bundleId },
  });
  controlled.synthesis.mockResolvedValue({ available: true, model: "controlled-test", error: null });
}

integrationDescribe("topic-map PostgreSQL transactional persistence", () => {
  beforeAll(async () => {
    const identity = await db.$queryRaw<Array<{ db: string; user: string }>>`
      select current_database() as db, current_user as "user"
    `;
    expect(identity).toEqual([{ db: "mi_cycle", user: "postgres" }]);
  });

  afterEach(async () => {
    for (const fixture of fixtures) {
      await db.workspace.deleteMany({ where: { id: fixture.workspaceId } });
      fixtures.delete(fixture);
    }
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it("persists the synthesized map, real projections, receipt and approval", async () => {
    const fixture = await createFixture("success");
    const seeded = await seedReceipts(fixture);
    configure(fixture, seeded.bundleId);

    const result = await runTopicMap(db, {
      siteId: fixture.siteId, month, mode: "execute", refresh: true, ai: true,
      approval: "auto:site-cycle:2026-11", now: runAt,
    });

    expect(result.status).toBe("completed");
    expect(result.runId).toBe(seeded.topicRunId);
    expect(result.stored).toMatchObject({ created: 0, updated: 1, memberships: 1 });
    const storedRun = await db.researchRun.findUniqueOrThrow({ where: { id: seeded.topicRunId } });
    expect(storedRun.report).toMatchObject({ map: { ai: { available: true } }, approvalReference: "auto:site-cycle:2026-11" });
    const cluster = await db.demandMapCluster.findUniqueOrThrow({ where: { id: seeded.priorClusterId } });
    expect(cluster).toMatchObject({ name: "Fixture fixture-topic", topicSummary: "Fixture summary fixture-topic" });
    const review = await loadTaxonomyReview(db, fixture.siteId);
    expect(review).toMatchObject({
      approvedBy: "auto:site-cycle:2026-11",
      runId: seeded.topicRunId,
      month,
      reviewedBy: null,
      reviewedAt: null,
    });
  });

  it.each([
    ["changed", async (bundleId: string) => db.researchRun.update({
      where: { id: bundleId }, data: { completedAt: new Date(receiptAt.getTime() + 60_000) },
    })],
    ["disappeared", async (bundleId: string) => db.researchRun.delete({ where: { id: bundleId } })],
    ["resumed", async (bundleId: string) => db.researchRun.update({
      where: { id: bundleId }, data: { status: "RUNNING", completedAt: null },
    })],
  ])("rejects a %s bundle receipt changed during synthesis without writing projections", async (_case, mutateReceipt) => {
    const fixture = await createFixture(`receipt-${_case}`);
    const seeded = await seedReceipts(fixture);
    configure(fixture, seeded.bundleId);
    controlled.synthesis.mockImplementationOnce(async () => {
      await mutateReceipt(seeded.bundleId);
      return { available: true, model: "controlled-test", error: null };
    });

    await expect(runTopicMap(db, {
      siteId: fixture.siteId, month, mode: "execute", refresh: true, ai: true,
      approval: "auto:site-cycle:2026-11", now: runAt,
    })).rejects.toBeInstanceOf(TopicMapRunError);
    expect(await db.researchRun.findUniqueOrThrow({ where: { id: seeded.topicRunId } })).toMatchObject({
      report: { marker: "prior-report" },
    });
    expect(await db.demandMapCluster.findUniqueOrThrow({ where: { id: seeded.priorClusterId } })).toMatchObject({
      name: "Prior fixture topic", businessRelevance: { marker: "prior-cluster" },
    });
    expect(await loadTaxonomyReview(db, fixture.siteId)).toMatchObject({ approvedBy: "human:prior-review", reviewedBy: "fixture-reviewer" });
  });

  it.each(["domain", "retired site", "retired project", "moved site"])(
    "preserves the previous report and approval after a change during synthesis: %s", async (change) => {
      const fixture = await createFixture("ownership");
      const seeded = await seedReceipts(fixture);
      configure(fixture, seeded.bundleId);
      controlled.synthesis.mockImplementationOnce(async () => {
        if (change === "retired project") {
          await db.project.update({ where: { id: fixture.projectId }, data: { retiredAt: new Date() } });
        } else {
          const data = change === "domain" ? { domain: `new-${fixture.suffix}.fixture.invalid` }
            : change === "moved site" ? { projectId: (await createFixture("other")).projectId }
            : { retiredAt: new Date() };
          await db.site.update({ where: { id: fixture.siteId }, data });
        }
        return { available: true, model: "controlled-test", error: null };
      });
      await expect(runTopicMap(db, {
        siteId: fixture.siteId, month, mode: "execute", refresh: true, ai: true,
        approval: "auto:site-cycle:2026-11", now: runAt,
      })).rejects.toThrow(/site changed or retired/);
      expect(await db.researchRun.findUniqueOrThrow({ where: { id: seeded.topicRunId } }))
        .toMatchObject({ report: { marker: "prior-report" } });
      expect(await db.demandMapCluster.findUniqueOrThrow({ where: { id: seeded.priorClusterId } }))
        .toMatchObject({ name: "Prior fixture topic" });
      expect(await loadTaxonomyReview(db, fixture.siteId)).toMatchObject({ approvedBy: "human:prior-review" });
    },
  );

  it("rejects a SiteProfile whose project changes during inference before saving projections", async () => {
    const fixture = await createFixture("profile-ownership");
    const other = await createFixture("profile-owner");
    const seeded = await seedReceipts(fixture);
    configure(fixture, seeded.bundleId);
    controlled.synthesis.mockImplementationOnce(async () => {
      await db.siteProfile.update({
        where: { siteId: fixture.siteId },
        data: { projectId: other.projectId },
      });
      return { available: true, model: "controlled-test", error: null };
    });

    await expect(runTopicMap(db, {
      siteId: fixture.siteId, month, mode: "execute", refresh: true, ai: true,
      approval: "auto:site-cycle:2026-11", now: runAt,
    })).rejects.toThrow(/profile ownership changed/);
    expect(await db.researchRun.findUniqueOrThrow({ where: { id: seeded.topicRunId } }))
      .toMatchObject({ report: { marker: "prior-report" } });
    expect(await db.demandMapCluster.findUniqueOrThrow({ where: { id: seeded.priorClusterId } }))
      .toMatchObject({ name: "Prior fixture topic" });
    expect(await loadTaxonomyReview(db, fixture.siteId))
      .toMatchObject({ approvedBy: "human:prior-review" });
  });

  it("rejects a job-map edit made during synthesis before saving any projections", async () => {
    const fixture = await createFixture("job-map-edit");
    const seeded = await seedReceipts(fixture);
    configure(fixture, seeded.bundleId);
    controlled.synthesis.mockImplementationOnce(async () => {
      const profile = await db.siteProfile.findUniqueOrThrow({ where: { siteId: fixture.siteId } });
      const constraints = profile.constraints as Record<string, unknown>;
      await db.siteProfile.update({
        where: { siteId: fixture.siteId },
        data: {
          constraints: {
            ...constraints,
            jobMap: { ...jobMap, generatedAt: "2026-12-03T09:59:00.000Z" },
          },
        },
      });
      return { available: true, model: "controlled-test", error: null };
    });

    await expect(runTopicMap(db, {
      siteId: fixture.siteId, month, mode: "execute", refresh: true, ai: true,
      approval: "auto:site-cycle:2026-11", now: runAt,
    })).rejects.toThrow(/job map changed/);
    expect(await db.researchRun.findUniqueOrThrow({ where: { id: seeded.topicRunId } })).toMatchObject({ report: { marker: "prior-report" } });
    expect(await db.demandMapCluster.findUniqueOrThrow({ where: { id: seeded.priorClusterId } })).toMatchObject({ name: "Prior fixture topic" });
    expect(await loadTaxonomyReview(db, fixture.siteId)).toMatchObject({ approvedBy: "human:prior-review" });
  });

  it("rolls back earlier map, taxonomy and cluster writes after a projection failure", async () => {
    const fixture = await createFixture("rollback");
    const seeded = await seedReceipts(fixture);
    configure(fixture, seeded.bundleId, topicMap(fixture.siteId, fixture.projectId, { invalidSecondIntent: true }));

    await expect(runTopicMap(db, {
      siteId: fixture.siteId, month, mode: "execute", refresh: true, ai: true,
      approval: "auto:site-cycle:2026-11", now: runAt,
    })).rejects.toThrow();

    expect(await db.researchRun.findUniqueOrThrow({ where: { id: seeded.topicRunId } })).toMatchObject({ report: { marker: "prior-report" } });
    expect(await db.demandMapCluster.findUniqueOrThrow({ where: { id: seeded.priorClusterId } })).toMatchObject({
      name: "Prior fixture topic", topicSummary: "Prior cluster state", businessRelevance: { marker: "prior-cluster" },
    });
    expect(await db.demandMapCluster.findMany({ where: { siteId: fixture.siteId } })).toHaveLength(1);
    expect(await loadTaxonomyReview(db, fixture.siteId)).toMatchObject({
      approvedBy: "human:prior-review",
      reviewedBy: "fixture-reviewer",
    });
    const profile = await db.siteProfile.findUniqueOrThrow({ where: { siteId: fixture.siteId } });
    expect((profile.constraints as Record<string, unknown>).jobMap).toMatchObject({ generatedAt: jobMap.generatedAt });
  });

  it("persists an empty completed draft, then replaces it with a failed refresh without parking prior proposals", async () => {
    const fixture = await createFixture("opportunities-refresh");
    const seeded = await seedReceipts(fixture, true);
    controlled.draft
      .mockResolvedValueOnce(emptyDraft())
      .mockResolvedValueOnce(emptyDraft({ errors: ["controlled model failure"], summary: null }))
      .mockResolvedValueOnce(emptyDraft());

    const execute = (refresh: boolean) => runOpportunitiesStage(db, {
      siteId: fixture.siteId, month, mode: "execute", refresh,
      approval: "fixture:approval", ai: false,
    });
    const completed = await execute(true);
    expect(completed.status).toBe("completed");
    const storedSuccess = await db.researchRun.findUniqueOrThrow({ where: { id: completed.runId! } });
    expect(storedSuccess).toMatchObject({
      kind: "SEO", status: "COMPLETED",
      report: { map: { siteId: fixture.siteId, month, domain: `topic-${fixture.suffix}.fixture.invalid` }, proposals: [] },
    });

    const prior = await db.opportunity.create({
      data: {
        projectId: fixture.projectId,
        siteId: fixture.siteId,
        type: "O3_content_gap",
        dimension: "content",
        title: "Prior detected proposal",
        summary: "Keep this row after an incomplete refresh.",
        dedupKey: `prior-${fixture.suffix}`,
        scoreInputs: {},
        detectedBy: "phase3:topic-map",
        status: "detected",
      },
      select: { id: true },
    });
    const failed = await execute(true);
    expect(failed.status).not.toBe("completed");
    const replaced = await db.researchRun.findUniqueOrThrow({ where: { id: completed.runId! } });
    expect(replaced.status).not.toBe("COMPLETED");
    expect(replaced.status).toMatch(/FAILED|PARTIAL/);
    expect(replaced.report).toMatchObject({ drafting: { errors: ["controlled model failure"] } });
    expect(await db.opportunity.findUniqueOrThrow({ where: { id: prior.id } })).toMatchObject({ status: "detected" });

    const retried = await execute(false);
    expect(controlled.draft).toHaveBeenCalledTimes(3);
    expect(retried.status).toBe("completed");
  });

  it("preserves pending owner edits to both re-proposed and omitted rows", async () => {
    const { siteId, projectId, proposal, execute } = await draftFixture("owner-edit");
    const keys = [proposal.dedupKey, "omitted", "stale"];
    await db.opportunity.createMany({
      data: keys.map((dedupKey) => ({
        projectId, siteId, dedupKey, type: "O3_content_gap" as const, dimension: "content" as const,
        title: "Prior title", summary: "Pending", scoreInputs: {}, detectedBy: "phase3:topic-map",
        updatedAt: new Date(0),
      })),
    });
    controlled.draft.mockImplementationOnce(async () => {
      await db.opportunity.updateMany({
        where: { siteId, projectId, dedupKey: { in: keys.slice(0, 2) } },
        data: { title: "Owner edit" },
      });
      return emptyDraft({ proposals: [proposal] });
    });
    expect(await execute()).toMatchObject({ status: "completed" });
    const rows = await db.opportunity.findMany({ where: { projectId, siteId } });
    expect(rows).toHaveLength(3);
    for (const dedupKey of keys.slice(0, 2)) {
      expect(rows.find((row) => row.dedupKey === dedupKey)).toMatchObject({ status: "detected", title: "Owner edit" });
    }
    expect(rows.find((row) => row.dedupKey === "stale")).toMatchObject({ status: "parked" });
    expect(await db.evidenceEdge.count({ where: { toId: { in: rows.map((row) => row.id) } } })).toBe(0);
  });

  it.each(["first report", "refresh"])("respects a competing %s committed during inference", async (kind) => {
    const { siteId, projectId, proposal, execute } = await draftFixture("competing-draft");
    if (kind === "refresh") {
      controlled.draft.mockResolvedValueOnce(emptyDraft());
      expect((await execute()).status).toBe("completed");
    }
    controlled.draft.mockImplementationOnce(async () => {
      controlled.draft.mockResolvedValueOnce(emptyDraft({ proposals: [{ ...proposal, title: "Winner" }] }));
      expect((await execute()).status).toBe("completed");
      return emptyDraft({ proposals: [proposal, { ...proposal, kind: "cluster_hub" }] });
    });
    await expect(execute()).rejects.toThrow("Opportunity report changed during drafting");
    const rows = await db.opportunity.findMany({ where: { siteId, projectId } });
    expect(rows).toMatchObject([{ title: "Winner", status: "detected" }]);
    expect(await db.evidenceEdge.count({ where: { toId: rows[0].id } })).toBe(1);
    expect(await db.researchRun.findMany({
      where: { siteId, projectId, idempotencyKey: `opportunities:${siteId}:${month}` },
    })).toMatchObject([{ status: "COMPLETED", report: { proposals: [{ title: "Winner" }] } }]);
  });

  it.each(["receipt", "map"])("rejects a changed %s before writing proposals or reports", async (kind) => {
    const { siteId, projectId, topicRunId, bundleId, proposal, execute } = await draftFixture(`draft-${kind}`);
    controlled.draft.mockImplementationOnce(async () => {
      await db.researchRun.update({
        where: { id: kind === "receipt" ? bundleId : topicRunId },
        data: kind === "receipt"
          ? { completedAt: new Date(receiptAt.getTime() + 60_000) }
          : { report: { replaced: true }, updatedAt: new Date(0) },
      });
      return emptyDraft({ proposals: [proposal] });
    });
    await expect(execute()).rejects.toThrow("Site, topic map or bundle changed during drafting");
    expect(await db.opportunity.count({ where: { projectId, siteId } })).toBe(0);
    expect(await db.researchRun.count({
      where: { siteId, projectId, idempotencyKey: `opportunities:${siteId}:${month}` },
    })).toBe(0);
  });
});
