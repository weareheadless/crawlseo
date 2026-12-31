import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  actionFind: vi.fn(),
  actionUpdateMany: vi.fn(),
  taskFind: vi.fn(),
  createArticleTask: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    researchAction: { findUnique: mocks.actionFind, updateMany: mocks.actionUpdateMany },
    agentTask: { findUnique: mocks.taskFind },
  },
}));
vi.mock("@/lib/agent-tasks/timeouts", () => ({ agentTimeouts: () => ({ maxRuntimeMs: 60_000 }) }));
vi.mock("@/lib/agent-tasks/prompt", () => ({ buildAgentPrompt: vi.fn(() => "prompt") }));
vi.mock("@/lib/agent-tasks/targets", () => ({
  isTechnicalSeoAction: vi.fn(() => false),
  isWixBlogTarget: vi.fn(() => true),
  resolveAgentTarget: vi.fn(() => null),
}));
vi.mock("@/lib/research/automation", () => ({ autoAgentDecision: vi.fn() }));
vi.mock("@/lib/delivery/preflight", () => ({ preflightTechnicalTarget: vi.fn() }));
vi.mock("@/lib/agent-tasks/wix-page", () => ({ createWixPageTaskForAction: vi.fn() }));
vi.mock("@/lib/agent-tasks/wix-article", () => ({ createWixArticleTaskForAction: mocks.createArticleTask }));
vi.mock("@/lib/research/execution-authority", () => ({
  resolveSiteAuthority: vi.fn(async () => ({ managed: false })),
}));

import { ChatDispatchError } from "@/lib/ai/dispatch-error";
import { ResearchDispatchError, rethrowDispatchLoss } from "@/lib/research/dispatch-authority";
import { assertPreparation, verifyPreparation } from "@/lib/research/local-preparation";
import { createAgentTaskForAction } from "@/lib/agent-tasks/service";

const expired = new Date(Date.now() - 10_000);

function action(localPreparationUntil: Date | null = expired) {
  return {
    id: "action-1",
    siteId: "site-1",
    projectId: null,
    runId: "run-1",
    revision: 4,
    status: "APPROVED" as const,
    preparationStatus: "QUEUED" as const,
    preparationRequestId: null,
    localPreparationUntil,
    source: "opportunity",
    format: "article",
    kind: "create_article",
    title: "Article",
    targetUrl: null,
    recommendation: "Prepare article",
    priority: 50,
    evidence: {},
    site: { id: "site-1", projectId: null, domain: "example.test", connectorBinding: null },
    agentTasks: [],
  };
}

describe("expired local preparation leases", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.actionFind.mockResolvedValue(action());
    mocks.actionUpdateMany.mockResolvedValue({ count: 1 });
    mocks.taskFind.mockResolvedValue(null);
    mocks.createArticleTask.mockResolvedValue({ id: "task-1" });
  });

  it("does not let the old owner use an expired token, even when expectedLease is the same date", () => {
    expect(() => assertPreparation(action(), {
      expectedRevision: 4,
      expectedStatus: "APPROVED",
      expectedPreparation: "QUEUED",
      expectedLease: expired,
    })).toThrow(expect.objectContaining({ status: 409 }));
  });

  it("rejects an expired in-flight owner before another claim or preparation begins", async () => {
    await expect(createAgentTaskForAction("action-1", undefined, {
      expectedRevision: 4,
      expectedStatus: "APPROVED",
      expectedPreparation: "QUEUED",
      expectedLease: expired,
    })).rejects.toMatchObject({ status: 409 });

    expect(mocks.actionUpdateMany).not.toHaveBeenCalled();
    expect(mocks.createArticleTask).not.toHaveBeenCalled();
  });

  it("propagates a failed ownership lock through preparation and model errors", async () => {
    const current = action(null);
    const failure = new Error("lock timeout");
    const tx = {
      researchAction: { findUnique: vi.fn().mockResolvedValue(current) },
      $queryRaw: vi.fn().mockRejectedValue(failure),
    };
    const result = verifyPreparation(tx as never, current, {
      dispatch: { runId: current.runId, siteId: current.siteId, projectId: current.projectId },
    });
    await expect(result).rejects.toMatchObject({ status: 409, cause: { cause: failure } });
    await expect(result.catch((error) => rethrowDispatchLoss(new ChatDispatchError(error))))
      .rejects.toBeInstanceOf(ResearchDispatchError);
  });

  it("allows only a fresh accepted-task claim to replace the expired lease", async () => {
    await createAgentTaskForAction("action-1", undefined, {
      expectedRevision: 4,
      expectedStatus: "APPROVED",
      expectedPreparation: "QUEUED",
    });

    expect(mocks.actionUpdateMany).toHaveBeenCalledTimes(2);
    const [claim] = mocks.actionUpdateMany.mock.calls[0]!;
    expect(claim.where.OR).toEqual([
      { localPreparationUntil: null },
      { localPreparationUntil: { lte: expect.any(Date) } },
    ]);
    expect(claim.data.localPreparationUntil.getTime()).toBeGreaterThan(Date.now());
    expect(mocks.createArticleTask).toHaveBeenCalledWith(expect.objectContaining({
      actionId: "action-1",
      expectedRevision: 4,
      expectedLease: expect.any(Date),
    }));
  });
});
