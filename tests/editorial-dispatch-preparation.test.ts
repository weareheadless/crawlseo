import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  actionFind: vi.fn(),
  taskFind: vi.fn(),
  taskCreate: vi.fn(),
  transaction: vi.fn(),
  requireDispatch: vi.fn(),
  lockDispatch: vi.fn(),
  buildBrief: vi.fn(),
  createPost: vi.fn(),
  enqueueJob: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    researchAction: { findUnique: mocks.actionFind },
    agentTask: { findUnique: mocks.taskFind },
    $transaction: mocks.transaction,
  },
}));
vi.mock("@/lib/research/dispatch-authority", () => ({
  requireResearchDispatch: mocks.requireDispatch,
  lockResearchDispatch: mocks.lockDispatch,
}));
vi.mock("@/lib/research/execution-authority", () => ({
  EXTERNAL_EXECUTION_MESSAGE: "managed elsewhere",
  resolveSiteAuthority: vi.fn(async () => ({ managed: false })),
}));
vi.mock("@/lib/editorial-service/brief", () => ({ buildEditorialBrief: mocks.buildBrief }));
vi.mock("@/lib/editorial-service/client", () => ({
  createEditorialPost: mocks.createPost,
  editorialTerminal: vi.fn(),
  getEditorialPost: vi.fn(),
}));
vi.mock("@/lib/jobs/queue", () => ({ enqueueJob: mocks.enqueueJob }));
vi.mock("@/lib/agent-tasks/chat", () => ({ addAgentMessage: vi.fn() }));

import { startEditorialArticleTask } from "@/lib/editorial-service/article-task";

const dispatch = { runId: "run-1", siteId: "site-1", projectId: "project-1" };

function action() {
  return {
    id: "action-1",
    runId: dispatch.runId,
    siteId: dispatch.siteId,
    projectId: dispatch.projectId,
    revision: 3,
    status: "APPROVED",
    preparationStatus: "QUEUED",
    preparationRequestId: null,
    localPreparationUntil: null,
    title: "New article",
    recommendation: "Write an article",
    targetUrl: null,
    evidence: {},
    site: { projectId: dispatch.projectId, domain: "example.test", connectorBinding: null },
  };
}

describe("editorial article dispatch preparation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.actionFind.mockResolvedValue(action());
    mocks.taskFind.mockResolvedValue(null);
    mocks.buildBrief.mockResolvedValue({ brief: { title: "Brief" }, tenant: "tenant", locale: "en" });
    mocks.createPost.mockResolvedValue({ postId: "post-1", state: "queued" });
    mocks.requireDispatch.mockResolvedValue(undefined);
    mocks.lockDispatch.mockResolvedValue(undefined);
    mocks.enqueueJob.mockResolvedValue({
      projectId: dispatch.projectId,
      payload: { agentTaskId: "task-1", postId: "post-1" },
      status: "PENDING",
    });
    mocks.taskCreate.mockResolvedValue({ id: "task-1" });
    mocks.transaction.mockImplementation(async (run) => run({
      researchAction: { findUnique: mocks.actionFind },
      agentTask: { create: mocks.taskCreate },
      $queryRaw: vi.fn(),
    }));
  });

  it("checks dispatch identity and locks it within task/job creation", async () => {
    await startEditorialArticleTask({ actionId: "action-1", expectedRevision: 3, dispatch });

    expect(mocks.requireDispatch).toHaveBeenCalledTimes(2);
    expect(mocks.requireDispatch).toHaveBeenCalledWith(expect.anything(), dispatch);
    expect(mocks.lockDispatch).toHaveBeenCalledWith(expect.anything(), dispatch.runId, dispatch);
    expect(mocks.taskCreate).toHaveBeenCalledOnce();
    expect(mocks.enqueueJob).toHaveBeenCalledOnce();
    expect(mocks.lockDispatch.mock.invocationCallOrder[0]).toBeLessThan(mocks.taskCreate.mock.invocationCallOrder[0]);
    expect(mocks.lockDispatch.mock.invocationCallOrder[0]).toBeLessThan(mocks.enqueueJob.mock.invocationCallOrder[0]);
  });

  it.each([
    ["run", { ...dispatch, runId: "other-run" }],
    ["site", { ...dispatch, siteId: "other-site" }],
    ["project", { ...dispatch, projectId: "other-project" }],
  ] as const)("rejects a mismatched %s before any external editorial request", async (_field, mismatched) => {
    await expect(startEditorialArticleTask({
      actionId: "action-1",
      expectedRevision: 3,
      dispatch: mismatched,
    })).rejects.toMatchObject({ status: 409 });

    expect(mocks.buildBrief).not.toHaveBeenCalled();
    expect(mocks.createPost).not.toHaveBeenCalled();
  });

  it("does not issue the editorial request if the attempt goes stale during brief preparation", async () => {
    mocks.requireDispatch
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("RESEARCH_RUN_DISPATCH_LOST"));

    await expect(startEditorialArticleTask({ actionId: "action-1", expectedRevision: 3, dispatch }))
      .rejects.toMatchObject({ status: 409 });

    expect(mocks.buildBrief).toHaveBeenCalledOnce();
    expect(mocks.createPost).not.toHaveBeenCalled();
    expect(mocks.taskCreate).not.toHaveBeenCalled();
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
  });
});
