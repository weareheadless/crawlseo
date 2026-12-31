import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  findFirst: vi.fn(),
  transaction: vi.fn(),
  create: vi.fn(),
  generateDraft: vi.fn(),
  generateUpdateDraft: vi.fn(),
  editorialEnabled: vi.fn(),
  startEditorial: vi.fn(),
  requireDispatch: vi.fn(),
  lockDispatch: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    researchAction: { findUnique: mocks.findUnique }, contentDraft: { findFirst: mocks.findFirst },
    $transaction: mocks.transaction,
  },
}));
vi.mock("@/lib/research/content", () => ({
  generateDraftForAction: mocks.generateDraft,
  generateWixBlogUpdateDraftForAction: mocks.generateUpdateDraft,
}));
vi.mock("@/lib/editorial-service/client", () => ({ editorialEnabled: mocks.editorialEnabled }));
vi.mock("@/lib/editorial-service/article-task", () => ({ startEditorialArticleTask: mocks.startEditorial }));
vi.mock("@/lib/research/dispatch-authority", () => ({
  requireResearchDispatch: mocks.requireDispatch,
  lockResearchDispatch: mocks.lockDispatch,
}));

import { createWixArticleTaskForAction } from "@/lib/agent-tasks/wix-article";

const guard = { expectedRevision: 7, expectedStatus: "APPROVED", expectedLease: null, expectedPreparation: "QUEUED" };

function action(recommendationDecision: unknown, targetUrl = "https://example.test/blog/post/current") {
  return {
    id: "action-1",
    siteId: "site-1",
    runId: "run-1",
    revision: 7,
    status: "APPROVED",
    preparationStatus: "QUEUED",
    localPreparationUntil: null,
    preparationRequestId: null,
    projectId: null,
    targetUrl,
    recommendation: "Prepare the article",
    evidence: { recommendationDecision },
    site: { id: "site-1", domain: "example.test", connectorBinding: null },
    agentTasks: [],
  };
}

describe("createWixArticleTaskForAction preparation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findFirst.mockResolvedValue(null);
    mocks.transaction.mockImplementation(async (callback) => callback({
      researchAction: { findUnique: mocks.findUnique }, agentTask: { create: mocks.create },
    }));
    mocks.findUnique.mockImplementation(async () => action({
      targets: [{ role: "new_asset", pageUrl: "https://example.test/blog/post/new", rationale: "Create" }],
    }));
    mocks.create.mockImplementation(async ({ data }) => ({ id: "task-1", ...data }));
    mocks.generateDraft.mockResolvedValue({
      id: "draft-1", format: "article", title: "New article", slug: "new", metaTitle: "New",
      metaDescription: "Description", targetUrl: "https://example.test/blog/post/new",
    });
    mocks.generateUpdateDraft.mockResolvedValue({
      id: "draft-update", format: "article", title: "Updated article", slug: "current",
      metaTitle: "Updated", metaDescription: "Description",
    });
    mocks.editorialEnabled.mockReturnValue(false);
    mocks.startEditorial.mockResolvedValue({ id: "editorial-task" });
    mocks.requireDispatch.mockResolvedValue(undefined);
    mocks.lockDispatch.mockResolvedValue(undefined);
  });

  it.each([false, true])("creates a new article for canonical new_asset despite blog URL (editorial %s)", async (enabled) => {
    mocks.editorialEnabled.mockReturnValue(enabled);
    const result = await createWixArticleTaskForAction({ actionId: "action-1", expectedRevision: 7 });

    if (enabled) {
      expect(mocks.startEditorial).toHaveBeenCalledWith({
        actionId: "action-1", ...guard, operatorInstructions: undefined,
      });
      expect(mocks.generateDraft).not.toHaveBeenCalled();
      expect(mocks.create).not.toHaveBeenCalled();
    } else {
      expect(mocks.generateDraft).toHaveBeenCalledWith("action-1", undefined, {
        ...guard, requireApproval: false, forceArticle: true,
      });
      expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ draftId: "draft-1", kind: "wix_article" }),
      }));
    }
    expect(result).toBeTruthy();
  });

  it("updates a canonical existing post from the current post even when editorial is enabled", async () => {
    mocks.editorialEnabled.mockReturnValue(true);
    mocks.findUnique.mockResolvedValue(action({
      targets: [{ role: "existing", pageUrl: "https://example.test/blog/post/current", rationale: "Improve" }],
    }));

    await createWixArticleTaskForAction({ actionId: "action-1", expectedRevision: 7 });

    expect(mocks.generateUpdateDraft).toHaveBeenCalledWith("action-1", undefined, guard);
    expect(mocks.startEditorial).not.toHaveBeenCalled();
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ draftId: "draft-update", actionRevision: 7 }),
    }));
    expect(mocks.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "action-1", revision: 7, site: { retiredAt: null } },
    }));
    expect(mocks.findUnique).toHaveBeenLastCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "action-1", revision: 7, status: "DRAFT_READY", preparationStatus: "QUEUED" }),
    }));
  });

  it("retains the legacy update path when recommendation has no canonical target", async () => {
    mocks.findUnique.mockResolvedValue(action({}));
    mocks.editorialEnabled.mockReturnValue(true);

    await createWixArticleTaskForAction({ actionId: "action-1" });

    expect(mocks.generateUpdateDraft).toHaveBeenCalledWith("action-1", undefined, guard);
    expect(mocks.startEditorial).not.toHaveBeenCalled();
  });

  it("passes expected revision to lookup and editorial preparation without publishing", async () => {
    mocks.editorialEnabled.mockReturnValue(true);

    const lease = new Date(Date.now() + 120_000);
    mocks.findUnique.mockResolvedValue({ ...action({ target: { newAsset: true } }), localPreparationUntil: lease });
    await createWixArticleTaskForAction({ actionId: "action-1", expectedRevision: 7, expectedLease: lease, operatorInstructions: "Keep it concise" });

    expect(mocks.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "action-1", revision: 7, site: { retiredAt: null } },
    }));
    expect(mocks.startEditorial).toHaveBeenCalledWith({
      actionId: "action-1", ...guard, expectedLease: lease, operatorInstructions: "Keep it concise",
    });
  });

  it("does not insert a task when the original action changed during drafting", async () => {
    mocks.findUnique.mockResolvedValueOnce(action({})).mockResolvedValueOnce(null);
    await expect(createWixArticleTaskForAction({ actionId: "action-1", expectedRevision: 7 })).rejects.toMatchObject({ status: 409 });
    expect(mocks.generateUpdateDraft).toHaveBeenCalledOnce();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("checks the matching dispatch before preparation and locks it in the task write transaction", async () => {
    const dispatch = { runId: "run-1", siteId: "site-1", projectId: null };
    await createWixArticleTaskForAction({ actionId: "action-1", expectedRevision: 7, dispatch });

    expect(mocks.requireDispatch).toHaveBeenCalledWith(expect.anything(), dispatch);
    expect(mocks.lockDispatch).toHaveBeenCalledWith(expect.anything(), "run-1", dispatch);
    expect(mocks.generateDraft).toHaveBeenCalledWith("action-1", undefined, {
      ...guard, dispatch, requireApproval: false, forceArticle: true,
    });
  });

  it("rejects a dispatch for another run before external preparation", async () => {
    await expect(createWixArticleTaskForAction({
      actionId: "action-1",
      expectedRevision: 7,
      dispatch: { runId: "other-run", siteId: "site-1", projectId: null },
    })).rejects.toMatchObject({ status: 409 });

    expect(mocks.requireDispatch).not.toHaveBeenCalled();
    expect(mocks.generateUpdateDraft).not.toHaveBeenCalled();
    expect(mocks.startEditorial).not.toHaveBeenCalled();
  });
});
