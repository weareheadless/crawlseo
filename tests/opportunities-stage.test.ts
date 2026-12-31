import { beforeEach, describe, expect, it, vi } from "vitest";

import { runOpportunitiesStage } from "@/lib/research/opportunities-stage";
import { topicMapKey } from "@/lib/research/topic-map";

const stageMocks = vi.hoisted(() => ({
  draftProposals: vi.fn(),
  storeProposals: vi.fn(),
}));

vi.mock("@/lib/research/opportunity-drafting", () => ({
  draftProposals: stageMocks.draftProposals,
  proposalIdentity: (proposal: { dedupKey: string }) => proposal.dedupKey,
}));

vi.mock("@/lib/research/opportunity-generation", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/research/opportunity-generation")>(),
  critiqueProposals: vi.fn(),
  dedupeProposals: (proposals: unknown[]) => proposals,
  renderProposalBoard: () => "",
  storeProposals: stageMocks.storeProposals,
}));

const site = { id: "site-1", projectId: "project-1", domain: "example.test", retiredAt: null };
const bundleCompletedAt = new Date("2026-12-01T12:00:00.000Z");
const map = {
  siteId: site.id,
  projectId: site.projectId,
  domain: site.domain,
  month: "2026-12",
  generatedAt: "2026-12-02T12:00:00.000Z",
  inputs: { bundleRunId: "bundle-1", bundleCompletedAt: bundleCompletedAt.toISOString() },
  clusters: [{ slug: "topic", queries: [], pages: [] }],
  marketScope: {},
};
const expectedMap = {
  runId: "map-1",
  generatedAt: map.generatedAt,
  bundleRunId: "bundle-1",
  bundleCompletedAt: bundleCompletedAt.toISOString(),
};
const completeReport = {
  projectId: site.projectId,
  map: { siteId: site.id, domain: site.domain, month: map.month },
  mapRevision: expectedMap,
  proposals: [],
  drafting: { errors: [], undecided: [], truncations: [] },
  dropped: [],
};

function fixture(options: {
  mapStatus?: string;
  mapReport?: unknown;
  bundleStatus?: string;
  bundleCompleted?: Date | null;
  bundleReport?: unknown;
  bundleBrief?: unknown;
  existing?: unknown;
} = {}) {
  const findMany = vi.fn(async () => []);
  const researchRunCreate = vi.fn(async () => ({ id: "new-opportunity-run" }));
  const researchRunUpdate = vi.fn(async () => ({ id: "updated-opportunity-run" }));
  const topicRun = {
    id: "map-1",
    siteId: site.id,
    projectId: site.projectId,
    status: options.mapStatus ?? "COMPLETED",
    updatedAt: new Date("2026-12-02T12:01:00.000Z"),
    completedAt: new Date("2026-12-02T12:01:00.000Z"),
    report: Object.hasOwn(options, "mapReport") ? options.mapReport : { map },
  };
  const bundleRun = {
    id: "bundle-1",
    siteId: site.id,
    projectId: site.projectId,
    status: options.bundleStatus ?? "COMPLETED",
    completedAt: options.bundleCompleted === undefined ? bundleCompletedAt : options.bundleCompleted,
    report: options.bundleReport,
    brief: options.bundleBrief,
  };
  const db = {
    site: { findUnique: vi.fn(async () => site) },
    researchRun: {
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        if (where.idempotencyKey === topicMapKey(site.id, "2026-12")) return topicRun;
        if (where.id === "bundle-1") return bundleRun;
        if (where.idempotencyKey === `opportunities:${site.id}:2026-12`) return options.existing ?? null;
        return null;
      }),
      create: researchRunCreate,
      update: researchRunUpdate,
    },
    demandMapCluster: { findMany },
    evidenceRecord: { findMany, count: vi.fn(async () => 0) },
    opportunity: { findMany, updateMany: vi.fn(async () => ({ count: 0 })) },
    crawl: { findFirst: vi.fn(async () => null) },
    auditPage: { findMany },
    $queryRaw: vi.fn(async () => [{ id: topicRun.id }]),
    $transaction: vi.fn(async (write: (tx: unknown) => Promise<unknown>) => write(db)),
  };
  return { db, findMany, topicRun, bundleRun, researchRunCreate, researchRunUpdate };
}

describe("opportunities stage map revision gate", () => {
  beforeEach(() => vi.clearAllMocks());

  it("reports dry-run eligibility without inference, report files or writes", async () => {
    const { db, findMany } = fixture();
    const write = vi.fn();
    const result = await runOpportunitiesStage(db as never, {
      siteId: site.id, month: map.month, mode: "dry-run", reports: { write },
    });
    expect(result).toMatchObject({ status: "skipped", runId: "map-1", proposals: [] });
    expect(result.detail).toMatch(/dry run/);
    for (const operation of [findMany, stageMocks.draftProposals, stageMocks.storeProposals, db.$transaction, write]) {
      expect(operation).not.toHaveBeenCalled();
    }
  });

  it.each([
    ["draft error", { errors: ["provider failed"] }],
    ["rejected proposal", { rejected: [{ title: "Rejected", reason: "invalid" }] }],
    ["draft truncation", { truncations: ["one item omitted"] }],
    ["undecided topic", { undecided: ["topic"] }],
    ["storage drop", {}],
  ])("preserves detected proposals and does not cache an incomplete %s", async (_label, partial) => {
    const { db, researchRunCreate, researchRunUpdate } = fixture();
    stageMocks.draftProposals.mockResolvedValue({
      proposals: [],
      errors: [],
      rejected: [],
      truncations: [],
      undecided: [],
      summary: null,
      model: null,
      pageDecisions: [],
      ...partial,
    });
    stageMocks.storeProposals.mockResolvedValue({
      stored: [],
      dropped: _label === "storage drop" ? [{ title: "Dropped", reason: "invalid evidence" }] : [],
      reproposedClosed: [],
    });

    const result = await runOpportunitiesStage(db as never, {
      siteId: site.id,
      month: map.month,
      mode: "execute",
      approval: "approved",
      refresh: true,
    });

    expect(result).toMatchObject({ status: "failed", runId: "new-opportunity-run" });
    expect(db.opportunity.updateMany).not.toHaveBeenCalled();
    expect(researchRunCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        status: _label === "draft error" ? "FAILED" : "PARTIAL",
        report: expect.objectContaining({ changes: expect.objectContaining({ noLongerProposed: [] }) }),
      }),
    }));
    expect(researchRunUpdate).not.toHaveBeenCalled();
  });

  it("accepts a complete no-action draft and supersedes stale detected proposals", async () => {
    const { db, researchRunCreate } = fixture();
    stageMocks.draftProposals.mockResolvedValue({
      proposals: [],
      errors: [],
      rejected: [],
      truncations: [],
      undecided: [],
      summary: "No current opportunities",
      model: "test",
      pageDecisions: [],
    });
    stageMocks.storeProposals.mockResolvedValue({ stored: [], dropped: [], reproposedClosed: [] });

    const result = await runOpportunitiesStage(db as never, {
      siteId: site.id,
      month: map.month,
      mode: "execute",
      approval: "approved",
      refresh: true,
    });

    expect(result.status).toBe("completed");
    expect(db.$transaction).toHaveBeenCalledOnce();
    expect(db.opportunity.updateMany).toHaveBeenCalledWith({
      where: {
        siteId: site.id, projectId: site.projectId, detectedBy: "phase3:topic-map",
        status: "detected", updatedAt: { lt: expect.any(Date) },
      },
      data: { status: "parked", parkReason: "superseded by refreshed proposal" },
    });
    expect(db.opportunity.updateMany).toHaveBeenCalledOnce();
    expect(researchRunCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "COMPLETED", report: expect.objectContaining({ proposals: [] }) }),
    }));
  });

  it.each([
    { ...map, projectId: "another-project" },
    { ...map, clusters: [] },
    { ...map, clusters: [{ slug: "topic", queries: [] }] },
    { ...map, generatedAt: "unknown" },
  ])("rejects malformed or foreign projections before reading any evidence", async (invalid) => {
    const { db, findMany } = fixture({ mapReport: { map: invalid } });
    const result = await runOpportunitiesStage(db as never, { siteId: site.id, month: map.month, mode: "execute" });
    expect(result.status).toBe("failed");
    expect(result.detail).not.toContain("approval reference");
    expect(findMany).not.toHaveBeenCalled();
  });

  it("requires explicit partial authority even to reuse a matching opportunity run", async () => {
    const existing = {
      id: "prior", status: "COMPLETED",
      report: completeReport,
    };
    const { db, findMany } = fixture({ bundleStatus: "PARTIAL", existing });
    const input = { siteId: site.id, month: map.month, mode: "execute" as const, expectedMap };
    expect((await runOpportunitiesStage(db as never, input)).status).toBe("failed");
    expect(await runOpportunitiesStage(db as never, { ...input, allowPartial: true })).toMatchObject({
      status: "skipped", runId: "prior",
    });
    expect(findMany).not.toHaveBeenCalled();
  });

  it("fails closed for a non-completed map without reading draft evidence", async () => {
    const { db, findMany } = fixture({ mapStatus: "RUNNING" });
    const result = await runOpportunitiesStage(db as never, {
      siteId: site.id, month: "2026-12", mode: "dry-run",
    });
    expect(result).toMatchObject({ status: "failed", runId: null });
    expect(result.detail).toContain("RUNNING");
    expect(findMany).not.toHaveBeenCalled();
  });

  it("fails closed when a map report is absent", async () => {
    const { db, findMany } = fixture({ mapReport: null });
    const result = await runOpportunitiesStage(db as never, {
      siteId: site.id, month: "2026-12", mode: "dry-run",
    });
    expect(result).toMatchObject({ status: "failed", runId: null });
    expect(result.detail).toContain("no usable map");
    expect(findMany).not.toHaveBeenCalled();
  });

  it("fails closed when the consumed bundle revision is no longer available", async () => {
    const { db, findMany } = fixture({ bundleStatus: "FAILED" });
    const result = await runOpportunitiesStage(db as never, {
      siteId: site.id, month: "2026-12", mode: "dry-run",
    });
    expect(result).toMatchObject({ status: "failed", runId: null });
    expect(result.detail).toContain("completed bundle input revision");
    expect(findMany).not.toHaveBeenCalled();
  });

  it.each([
    ["report.bundle.domain", { bundleReport: { bundle: { domain: "other.test" } }, bundleBrief: { domain: site.domain } }],
    ["brief.domain", { bundleReport: { bundle: { domain: site.domain } }, bundleBrief: { domain: "other.test" } }],
  ])("opportunity drafting refuses a conflicting %s despite the matching other domain", async (_label, domains) => {
    const { db, researchRunCreate, researchRunUpdate } = fixture(domains);
    const result = await runOpportunitiesStage(db as never, {
      siteId: site.id, month: map.month, mode: "execute",
    });
    expect(result.status).toBe("failed");
    expect(result.detail).toMatch(/does not match a completed bundle/);
    expect(stageMocks.draftProposals).not.toHaveBeenCalled();
    expect(stageMocks.storeProposals).not.toHaveBeenCalled();
    expect(researchRunCreate).not.toHaveBeenCalled();
    expect(researchRunUpdate).not.toHaveBeenCalled();
  });

  it("re-checks the persisted map against the pipeline expected revision", async () => {
    const { db, findMany } = fixture();
    const result = await runOpportunitiesStage(db as never, {
      siteId: site.id, month: "2026-12", mode: "dry-run",
      expectedMap: { ...expectedMap, generatedAt: "2026-12-03T00:00:00.000Z" },
    });
    expect(result).toMatchObject({ status: "failed", runId: null });
    expect(result.detail).toContain("revision changed");
    expect(findMany).not.toHaveBeenCalled();
  });

  it("reuses a completed opportunity only when site, project, month, and exact map revision match", async () => {
    const prior = {
      id: "opportunity-1",
      status: "COMPLETED",
      report: {
        ...completeReport,
        proposals: [{
          dedupKey: "old-proposal", title: "Old proposal", lane: "content_business",
          kind: "article", summary: "Prior summary", action: "Write article",
          expectedOutcome: "Reach new readers", effort: "small", evidenceRefs: ["evidence-1"],
          target: { newAsset: true, url: null }, sources: [],
        }],
      },
    };
    const { db, findMany } = fixture({ existing: prior });
    const result = await runOpportunitiesStage(db as never, {
      siteId: site.id, month: "2026-12", mode: "execute",
      expectedMap,
    });
    expect(result).toMatchObject({ status: "skipped", runId: "opportunity-1" });
    expect(result.proposals).toEqual(prior.report.proposals);
    expect(db.researchRun.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ siteId: site.id, projectId: site.projectId }),
    }));
    expect(findMany).not.toHaveBeenCalled();
  });

  it.each([
    { mapRevision: { ...expectedMap, generatedAt: "2026-12-01T00:00:00.000Z" } },
    { map: { ...completeReport.map, domain: "other.example" } },
    { drafting: { ...completeReport.drafting, errors: ["failed"] } },
    { drafting: { ...completeReport.drafting, undecided: ["topic"] } },
    { drafting: { ...completeReport.drafting, truncations: ["omitted"] } },
    { drafting: null },
    { drafting: {} },
    { drafting: { ...completeReport.drafting, errors: "" } },
    { dropped: null },
    { dropped: [{ title: "invalid" }] },
    { proposals: null },
    { proposals: [null] },
    { proposals: [{ dedupKey: "key", title: "Missing target" }] },
  ])("does not reuse a stale or incomplete opportunity report: %j", async (change) => {
    const prior = {
      id: "opportunity-1",
      status: "COMPLETED",
      report: {
        ...completeReport, ...change,
      },
    };
    const { db, findMany } = fixture({ existing: prior });
    const result = await runOpportunitiesStage(db as never, {
      siteId: site.id, month: "2026-12", mode: "execute",
      // No approval: a mismatched completed opportunity must not be silently
      // reused, and the stage must still stop before drafting can spend.
    });
    expect(result).toMatchObject({ status: "failed", runId: null });
    expect(result.detail).toContain("approval reference");
    expect(findMany).not.toHaveBeenCalled();
  });

  it.each([{ proposals: {} }, { proposals: [null, { title: 1 }] }])("rebuilds malformed prior proposals safely: %j", async (change) => {
    const { db, researchRunUpdate } = fixture({
      existing: { id: "old", status: "COMPLETED", updatedAt: new Date(), report: { ...completeReport, ...change } },
    });
    stageMocks.draftProposals.mockResolvedValue({
      proposals: [], errors: [], rejected: [], truncations: [], undecided: [], summary: null, model: null,
    });
    stageMocks.storeProposals.mockResolvedValue({ stored: [], dropped: [], reproposedClosed: [] });
    expect(await runOpportunitiesStage(db as never, {
      siteId: site.id, month: map.month, mode: "execute", approval: "fixture",
    })).toMatchObject({ status: "completed" });
    expect(researchRunUpdate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ report: expect.objectContaining({
        changes: { updated: 0, added: [], noLongerProposed: [] },
      }) }),
    }));
  });
});
