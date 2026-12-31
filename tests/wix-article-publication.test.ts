/* eslint-disable @typescript-eslint/no-explicit-any -- offline delivery harness for the public approval entrypoint. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const state: any = {
    task: null,
    managed: false,
    delivery: null,
    publishCalls: 0,
    closeThrows: false,
  };
  const db: any = {
    agentTask: {
      findUnique: vi.fn(async () => structuredClone(state.task)),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const row = state.task;
        if (!row || row.id !== where.id || row.status !== where.status ||
            row.siteId !== where.siteId || row.actionId !== where.actionId ||
            row.actionRevision !== where.actionRevision || row.draftId !== where.draftId) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
    },
  };
  const mocks = {
    publishBlog: vi.fn(async () => {
      state.publishCalls += 1;
      return structuredClone(state.delivery);
    }),
    closeFunnel: vi.fn(async () => {
      if (state.closeThrows) throw new Error("closure unavailable");
    }),
    authority: vi.fn(async () => ({ managed: state.managed, executor: state.managed ? "external" : "crawlseo-agent", reviewOrigin: null })),
    draftMatches: vi.fn(() => true),
  };
  return { state, db, mocks };
});

vi.mock("@/lib/db", () => ({ db: h.db }));
vi.mock("@/lib/agent-tasks/service", () => ({ updateAgentTask: vi.fn() }));
vi.mock("@/lib/research/service", () => ({
  ResearchServiceError: class ResearchServiceError extends Error {
    constructor(message: string, readonly status = 409) { super(message); }
  },
}));
vi.mock("@/lib/research/content", () => ({ generateDraftForAction: vi.fn(), generateWixBlogUpdateDraftForAction: vi.fn() }));
vi.mock("@/lib/agent-tasks/targets", () => ({ isWixBlogTarget: vi.fn(() => true) }));
vi.mock("@/lib/opportunities/decision-view", () => ({ taskTarget: vi.fn(() => ({ newAsset: true })) }));
vi.mock("@/lib/delivery/wix-blog", () => ({ approveAndPublishWixBlogDraft: h.mocks.publishBlog }));
vi.mock("@/lib/agent-tasks/opportunity-task", () => ({ markOpportunityTaskDelivered: h.mocks.closeFunnel }));
vi.mock("@/lib/editorial-service/client", () => ({ editorialEnabled: vi.fn(() => false) }));
vi.mock("@/lib/editorial-service/article-task", () => ({ startEditorialArticleTask: vi.fn() }));
vi.mock("@/lib/research/local-preparation", () => ({
  assertPreparation: vi.fn(),
  draftMatchesAction: h.mocks.draftMatches,
  latestReadyDraft: vi.fn(),
  preparationGuard: vi.fn(),
  savePreparedTask: vi.fn(),
}));
vi.mock("@/lib/research/execution-authority", () => ({ resolveSiteAuthority: h.mocks.authority }));

import { approveAndPublishWixArticle } from "@/lib/agent-tasks/wix-article";

function makeTask() {
  const action = {
    id: "action-1", siteId: "site-1", projectId: "project-1", revision: 4,
    status: "DRAFT_READY", targetUrl: "https://example.test/post/agenda",
  };
  const draft = {
    id: "draft-1", siteId: "site-1", actionId: "action-1",
    updatedAt: new Date("2026-12-28T11:00:00.000Z"),
    brief: { actionId: "action-1", actionRevision: 4 },
  };
  return {
    id: "task-1", kind: "wix_article", status: "AWAITING_REVIEW", draftId: "draft-1",
    updatedAt: new Date("2026-12-28T12:00:00.000Z"),
    siteId: "site-1", actionId: "action-1", actionRevision: 4,
    site: { id: "site-1", projectId: "project-1", domain: "example.test", retiredAt: null, connectorBinding: null },
    action, draft,
  };
}

function confirmedDelivery() {
  return {
    status: "PUBLISHED",
    externalId: "wix-post-1",
    recorded: true,
    payload: { live_url: "https://example.test/post/agenda", readback_verified: true },
  };
}

beforeEach(() => {
  h.state.task = makeTask();
  h.state.managed = false;
  h.state.delivery = confirmedDelivery();
  h.state.publishCalls = 0;
  h.state.closeThrows = false;
  h.mocks.publishBlog.mockClear();
  h.mocks.closeFunnel.mockClear();
  h.mocks.authority.mockClear();
});

describe("approveAndPublishWixArticle", () => {
  it("claims once, publishes with the original owner, and records the confirmed receipt", async () => {
    const result = await approveAndPublishWixArticle("task-1", " owner-1 ");
    expect(h.mocks.publishBlog).toHaveBeenCalledWith(
      "draft-1",
      " owner-1 ",
      h.state.task.draft.updatedAt,
      expect.objectContaining({
        taskId: "task-1",
        siteId: "site-1",
        projectId: "project-1",
        actionId: "action-1",
        actionRevision: 4,
        actionStatus: "DRAFT_READY",
        targetUrl: "https://example.test/post/agenda",
        draftId: "draft-1",
        taskUpdatedAt: h.state.task.updatedAt,
      }),
    );
    expect(result).toMatchObject({
      status: "PUBLISHED",
      publishedUrl: "https://example.test/post/agenda",
      result: { delivery: { externalId: "wix-post-1", recorded: true } },
    });
    expect(h.mocks.closeFunnel).toHaveBeenCalledWith("task-1", " owner-1 ");
  });

  it("requires a nonempty original owner and current local authority before claiming", async () => {
    await expect(approveAndPublishWixArticle("task-1", "  ")).rejects.toThrow(/original owner/);
    h.state.managed = true;
    await expect(approveAndPublishWixArticle("task-1", "owner-1")).rejects.toThrow(/another execution connector/);
    expect(h.mocks.publishBlog).not.toHaveBeenCalled();
    expect(h.state.task.status).toBe("AWAITING_REVIEW");
  });

  it.each([
    ["task/action identity", () => { h.state.task.actionId = "different-action"; }],
    ["draft/action identity", () => { h.state.task.draft.actionId = "different-action"; }],
    ["action revision", () => { h.state.task.action.revision += 1; }],
    ["ineligible action status", () => { h.state.task.action.status = "VERIFIED"; }],
  ])("rejects a mismatched %s before claiming", async (_label, alter) => {
    alter();
    await expect(approveAndPublishWixArticle("task-1", "owner-1")).rejects.toThrow();
    expect(h.mocks.publishBlog).not.toHaveBeenCalled();
    expect(h.state.task.status).toBe("AWAITING_REVIEW");
  });

  it("prevents a second concurrent approval from reaching Wix Blog", async () => {
    const results = await Promise.allSettled([
      approveAndPublishWixArticle("task-1", "owner-1"),
      approveAndPublishWixArticle("task-1", "owner-1"),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(h.mocks.publishBlog).toHaveBeenCalledOnce();
  });

  it("accepts matching browser review versions and rejects stale or malformed versions", async () => {
    const task = makeTask();
    await expect(approveAndPublishWixArticle("task-1", "owner-1", {
      taskUpdatedAt: task.updatedAt.toISOString(),
      draftUpdatedAt: task.draft.updatedAt.toISOString(),
    })).resolves.toMatchObject({ status: "PUBLISHED" });
    h.state.task = makeTask();
    await expect(approveAndPublishWixArticle("task-1", "owner-1", {
      taskUpdatedAt: "not-a-date",
      draftUpdatedAt: task.draft.updatedAt.toISOString(),
    })).rejects.toThrow(/review version is invalid/);
    await expect(approveAndPublishWixArticle("task-1", "owner-1", {
      taskUpdatedAt: "2026-12-28T11:59:00.000Z",
      draftUpdatedAt: task.draft.updatedAt.toISOString(),
    })).rejects.toThrow(/no longer matches/);
    expect(h.mocks.publishBlog).toHaveBeenCalledOnce();
  });

  it("does not mark PUBLISHED when Wix returns no confirmed live receipt", async () => {
    h.state.delivery = { ...confirmedDelivery(), payload: { live_url: "https://example.test/post/agenda", readback_verified: false } };
    await expect(approveAndPublishWixArticle("task-1", "owner-1")).rejects.toThrow(/receipt was not confirmed/);
    expect(h.state.task.status).toBe("FAILED");
    expect(h.state.task.publishedUrl).toBeUndefined();
    expect(h.mocks.closeFunnel).not.toHaveBeenCalled();
  });

  it("keeps the successful publication receipt if action reconciliation is superseded", async () => {
    h.state.delivery.recorded = false;
    const result = await approveAndPublishWixArticle("task-1", "owner-1");
    expect(result).toMatchObject({
      status: "PUBLISHED",
      publishedUrl: "https://example.test/post/agenda",
      result: { delivery: { recorded: false, externalId: "wix-post-1" } },
    });
    expect(h.mocks.closeFunnel).not.toHaveBeenCalled();
  });

  it("keeps the successful receipt if funnel closure throws", async () => {
    h.state.closeThrows = true;
    const result = await approveAndPublishWixArticle("task-1", "owner-1");
    expect(result).toMatchObject({ status: "PUBLISHED", publishedUrl: "https://example.test/post/agenda" });
    expect(h.state.task.result.delivery.externalId).toBe("wix-post-1");
  });
});
