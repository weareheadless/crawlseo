import { describe, expect, it, vi } from "vitest";

import { runOpportunitiesStage } from "@/lib/research/opportunities-stage";
import { topicMapKey } from "@/lib/research/topic-map";

const site = { id: "site-1", projectId: "project-1", domain: "example.test", retiredAt: null };
const bundleCompletedAt = new Date("2026-12-01T12:00:00.000Z");
const map = {
  siteId: site.id,
  domain: site.domain,
  month: "2026-12",
  generatedAt: "2026-12-02T12:00:00.000Z",
  inputs: { bundleRunId: "bundle-1", bundleCompletedAt: bundleCompletedAt.toISOString() },
  clusters: [],
  marketScope: {},
};
const expectedMap = {
  runId: "map-1",
  generatedAt: map.generatedAt,
  bundleRunId: "bundle-1",
  bundleCompletedAt: bundleCompletedAt.toISOString(),
};

function fixture(options: {
  mapStatus?: string;
  mapReport?: unknown;
  bundleStatus?: string;
  bundleCompleted?: Date | null;
  existing?: unknown;
} = {}) {
  const findMany = vi.fn(async () => []);
  const topicRun = {
    id: "map-1",
    siteId: site.id,
    projectId: site.projectId,
    status: options.mapStatus ?? "COMPLETED",
    completedAt: new Date("2026-12-02T12:01:00.000Z"),
    report: Object.hasOwn(options, "mapReport") ? options.mapReport : { map },
  };
  const bundleRun = {
    id: "bundle-1",
    siteId: site.id,
    projectId: site.projectId,
    status: options.bundleStatus ?? "COMPLETED",
    completedAt: options.bundleCompleted === undefined ? bundleCompletedAt : options.bundleCompleted,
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
    },
    demandMapCluster: { findMany },
    evidenceRecord: { findMany, count: vi.fn(async () => 0) },
    researchSource: { findMany },
    opportunity: { findMany, updateMany: vi.fn(async () => ({ count: 0 })) },
    crawl: { findFirst: vi.fn(async () => null) },
    auditPage: { findMany },
  };
  return { db, findMany, topicRun, bundleRun };
}

describe("opportunities stage map revision gate", () => {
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
        projectId: site.projectId,
        map: { siteId: site.id, month: "2026-12" },
        mapRevision: expectedMap,
        proposals: [{ dedupKey: "old-proposal", title: "Old proposal" }],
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

  it("does not reuse an opportunity tied to another map generation", async () => {
    const prior = {
      id: "opportunity-1",
      status: "COMPLETED",
      report: {
        projectId: site.projectId,
        map: { siteId: site.id, month: "2026-12" },
        mapRevision: { ...expectedMap, generatedAt: "2026-12-01T00:00:00.000Z" },
        proposals: [],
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
});
