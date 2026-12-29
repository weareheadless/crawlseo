import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  crawlFindFirst: vi.fn(),
  pagesFindMany: vi.fn(),
  actionsFindMany: vi.fn(),
  actionUpdateMany: vi.fn(),
  transaction: vi.fn(),
  lockDispatch: vi.fn(),
  review: vi.fn(),
  durable: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    crawl: { findFirst: mocks.crawlFindFirst },
    auditPage: { findMany: mocks.pagesFindMany },
    researchAction: { findMany: mocks.actionsFindMany },
    $transaction: mocks.transaction,
  },
}));
vi.mock("@/lib/research/dispatch-authority", () => ({ lockResearchDispatch: mocks.lockDispatch }));
vi.mock("@/lib/editorial/review", () => ({ deterministicEditorialReview: mocks.review }));
vi.mock("@/lib/editorial/targets", () => ({
  classifyEditorialTarget: vi.fn(() => ({ durable: false })),
  isDurableEditorialTarget: mocks.durable,
}));

import { reclassifyUnstableActionTargets } from "@/lib/editorial/action-policy";

const dispatch = { runId: "run-1", siteId: "site-1", projectId: "project-1" };
const snapshot = {
  id: "action-1",
  runId: "run-1",
  kind: "update_page",
  format: "page_update",
  title: "Old title",
  primaryQuery: "query",
  targetUrl: "https://example.test/unstable",
  recommendation: "Old recommendation",
  priority: 50,
  evidence: { existing: true },
  status: "PROPOSED",
  revision: 4,
  updatedAt: new Date("2026-01-01T00:00:00Z"),
};

describe("editorial action policy dispatch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.crawlFindFirst.mockResolvedValue({ id: "crawl-1" });
    mocks.pagesFindMany.mockResolvedValue([{ url: "https://example.test/landing", title: "Landing" }]);
    mocks.actionsFindMany.mockResolvedValue([snapshot]);
    mocks.actionUpdateMany.mockResolvedValue({ count: 1 });
    mocks.transaction.mockImplementation(async (run) => run({
      researchAction: { updateMany: mocks.actionUpdateMany },
    }));
    mocks.lockDispatch.mockResolvedValue(undefined);
    mocks.durable.mockReturnValue(true);
    mocks.review.mockReturnValue({
      decision: "add_section",
      targetUrl: "https://example.test/landing",
      title: "New title",
      scope: "New recommendation",
    });
  });

  it.each([
    ["run", { ...dispatch, runId: "other-run" }],
    ["site", { ...dispatch, siteId: "other-site" }],
  ] as const)("rejects a dispatch for the wrong %s", async (_field, mismatched) => {
    await expect(reclassifyUnstableActionTargets("site-1", { runId: "run-1", dispatch: mismatched }))
      .rejects.toMatchObject({ status: 409 });
    expect(mocks.crawlFindFirst).not.toHaveBeenCalled();
  });

  it("locks dispatch in the conditional write transaction and reports only applied updates", async () => {
    const result = await reclassifyUnstableActionTargets("site-1", { runId: "run-1", dispatch });

    expect(result).toMatchObject({ scanned: 1, updated: 1, dismissed: 0 });
    expect(mocks.lockDispatch).toHaveBeenCalledWith(expect.anything(), dispatch.runId, dispatch);
    expect(mocks.actionUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        id: snapshot.id,
        siteId: "site-1",
        runId: snapshot.runId,
        revision: snapshot.revision,
        updatedAt: snapshot.updatedAt,
        status: snapshot.status,
      },
    }));
    expect(mocks.lockDispatch.mock.invocationCallOrder[0]).toBeLessThan(mocks.actionUpdateMany.mock.invocationCallOrder[0]);
  });

  it("does not overwrite a concurrently changed action", async () => {
    mocks.actionUpdateMany.mockResolvedValue({ count: 0 });

    const result = await reclassifyUnstableActionTargets("site-1", { runId: "run-1", dispatch });

    expect(result).toMatchObject({ updated: 0, dismissed: 0 });
    expect(mocks.actionUpdateMany).toHaveBeenCalledOnce();
  });

  it("loads all crawl pages without a silent page cap", async () => {
    await reclassifyUnstableActionTargets("site-1");

    expect(mocks.pagesFindMany).toHaveBeenCalledWith(expect.not.objectContaining({ take: expect.anything() }));
  });
});
