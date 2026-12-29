import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  researchAction: { findMany: vi.fn(), updateMany: vi.fn() },
  contentDraft: { findFirst: vi.fn() },
  $transaction: vi.fn(),
  emitConnectorEvent: vi.fn(),
  generateDraftForAction: vi.fn(),
  createAgentTaskForAction: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ db: mocks }));
vi.mock("@/lib/connectors/events", () => ({ emitConnectorEvent: mocks.emitConnectorEvent }));
vi.mock("@/lib/research/content", () => ({ generateDraftForAction: mocks.generateDraftForAction }));
vi.mock("@/lib/agent-tasks/service", () => ({ createAgentTaskForAction: mocks.createAgentTaskForAction }));

import { automateRunActions } from "@/lib/research/runner";

const action = (preparationStatus: string) => ({
  id: "action-1", projectId: "project-1", siteId: "site-1", revision: 4,
  status: "PROPOSED", automationMode: "MANUAL", preparationStatus, agentTasks: [],
  preparationRequestId: null, localPreparationUntil: null, targetUrl: null,
});
const local = {
  runId: "run-1", projectId: "project-1", siteId: "site-1",
  autoDraft: true, autoAgent: true, hasDelivery: true, connectorExecutor: "crawlseo-agent", connectorGeneration: 3,
};

describe("HelloAda-owned Action automation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.researchAction.findMany.mockResolvedValue([action("NONE")]);
    mocks.contentDraft.findFirst.mockResolvedValue(null);
    mocks.generateDraftForAction.mockResolvedValue({ id: "draft-1" });
    mocks.createAgentTaskForAction.mockResolvedValue({ id: "task-1" });
    mocks.researchAction.updateMany.mockResolvedValue({ count: 1 });
    mocks.$transaction.mockImplementation(async (callback) => callback({ researchAction: mocks.researchAction }));
  });

  it.each(["CANCELLED", "READY", "QUEUED", "BLOCKED"])("does not revive or re-emit a %s preparation", async (state) => {
    mocks.researchAction.findMany.mockResolvedValue([action(state)]);
    const result = await automateRunActions({ ...local, connectorExecutor: "weareheadless" });

    expect(result.skipped).toContainEqual({ actionId: "action-1", reason: `preparation_already_${state.toLowerCase()}` });
    expect(mocks.researchAction.updateMany).not.toHaveBeenCalled();
    expect(mocks.emitConnectorEvent).not.toHaveBeenCalled();
    expect(mocks.generateDraftForAction).not.toHaveBeenCalled();
    expect(mocks.createAgentTaskForAction).not.toHaveBeenCalled();
  });

  it("claims eligibility once from NONE and emits one connector event", async () => {
    const result = await automateRunActions({ ...local, connectorExecutor: "weareheadless" });

    expect(result).toMatchObject({ drafts: [], agentTasks: [], skipped: [] });
    expect(mocks.researchAction.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: "action-1", revision: 4, status: "PROPOSED", preparationStatus: "NONE", siteId: "site-1",
        site: { projectId: "project-1", retiredAt: null, connectorBinding: { is: { status: "ACTIVE", executor: "weareheadless", generation: 3 } } },
      }),
      data: { preparationStatus: "ELIGIBLE" },
    });
    expect(mocks.emitConnectorEvent).toHaveBeenCalledTimes(1);
    expect(mocks.generateDraftForAction).not.toHaveBeenCalled();
    expect(mocks.createAgentTaskForAction).not.toHaveBeenCalled();
  });

  it("does not prepare HelloAda work through another executor's policy", async () => {
    const result = await automateRunActions({ ...local, connectorExecutor: "wix" });

    expect(result.skipped).toContainEqual({ actionId: "action-1", reason: "site_has_another_active_executor" });
    expect(mocks.researchAction.updateMany).not.toHaveBeenCalled();
    expect(mocks.emitConnectorEvent).not.toHaveBeenCalled();
  });

  it("automatic policy marks preparation eligibility without creating a draft or task", async () => {
    mocks.researchAction.findMany.mockResolvedValue([{ ...action("NONE"), automationMode: "AUTOMATIC", projectId: null }]);
    const result = await automateRunActions({ ...local, projectId: null });
    expect(mocks.researchAction.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "action-1", revision: 4, status: "PROPOSED", preparationStatus: "NONE" }),
      data: { preparationStatus: "ELIGIBLE" },
    });
    expect(mocks.generateDraftForAction).not.toHaveBeenCalled();
    expect(mocks.createAgentTaskForAction).not.toHaveBeenCalled();
    expect(result.skipped).toContainEqual({ actionId: "action-1", reason: "eligible_for_connector_preparation_owner_approval_required" });
  });

  it("ignores earlier tasks, drafts once and queues only the original revision after drafting", async () => {
    mocks.researchAction.findMany.mockResolvedValue([{ ...action("NONE"), agentTasks: [{ actionRevision: 3 }] }]);
    const result = await automateRunActions(local);
    expect(result.agentTasks).toEqual([{ actionId: "action-1", status: "created", taskId: "task-1" }]);
    expect(mocks.generateDraftForAction).toHaveBeenCalledWith("action-1", expect.any(String), expect.objectContaining({
      expectedRevision: 4, expectedStatus: "PROPOSED", expectedLease: null, expectedPreparation: "NONE",
    }));
    expect(mocks.researchAction.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: "action-1", projectId: "project-1", siteId: "site-1", revision: 4, runId: "run-1", status: "DRAFT_READY",
        preparationStatus: "NONE", preparationRequestId: null, localPreparationUntil: null,
        agentTasks: { none: { actionRevision: 4 } },
        site: { retiredAt: null, projectId: "project-1", connectorBinding: { is: { status: "ACTIVE", executor: "crawlseo-agent", generation: 3 } } },
      }),
      data: { preparationStatus: "QUEUED" },
    });
    expect(mocks.createAgentTaskForAction).toHaveBeenCalledWith("action-1", expect.any(String), {
      expectedRevision: 4, expectedStatus: "DRAFT_READY", expectedPreparation: "QUEUED", expectedLease: null,
    });
  });

  it("does not dispatch after losing a queue claim or an eligibility change", async () => {
    mocks.contentDraft.findFirst.mockResolvedValue({ id: "draft-1" });
    mocks.researchAction.updateMany.mockResolvedValue({ count: 0 });
    for (const connectorExecutor of ["crawlseo-agent", "weareheadless"]) {
      const result = await automateRunActions({ ...local, connectorExecutor });
      expect(result.skipped).toContainEqual({ actionId: "action-1", reason: "preparation_state_changed" });
    }
    expect(mocks.emitConnectorEvent).not.toHaveBeenCalled();
    expect(mocks.createAgentTaskForAction).not.toHaveBeenCalled();
    expect(mocks.generateDraftForAction).not.toHaveBeenCalled();
  });

  it.each([
    { ...action("NONE"), agentTasks: [{ actionRevision: 4 }] },
    action("CANCELLED"), action("QUEUED"), action("BLOCKED"),
    { ...action("ELIGIBLE"), preparationRequestId: "remote" },
    { ...action("NONE"), localPreparationUntil: new Date() },
  ])("leaves claimed or finished work alone", async (row) => {
    mocks.researchAction.findMany.mockResolvedValue([row]);
    const result = await automateRunActions(local);
    expect(result.skipped).toHaveLength(1);
    expect(mocks.generateDraftForAction).not.toHaveBeenCalled();
    expect(mocks.researchAction.updateMany).not.toHaveBeenCalled();
    expect(mocks.createAgentTaskForAction).not.toHaveBeenCalled();
  });
});
