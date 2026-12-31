import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  actionFind: vi.fn(),
  draftCreate: vi.fn(),
  actionUpdate: vi.fn(),
  transaction: vi.fn(),
  requireDispatch: vi.fn(),
  lockDispatch: vi.fn(),
  generate: vi.fn(),
  configForSite: vi.fn(),
  readPost: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    researchAction: { findUnique: mocks.actionFind, update: mocks.actionUpdate },
    contentDraft: { create: mocks.draftCreate },
    $transaction: mocks.transaction,
  },
}));
vi.mock("@/lib/research/dispatch-authority", () => ({
  requireResearchDispatch: mocks.requireDispatch,
  lockResearchDispatch: mocks.lockDispatch,
}));
vi.mock("@/lib/research/execution-authority", () => ({
  resolveSiteAuthority: vi.fn(async () => ({ managed: false })),
  EXTERNAL_EXECUTION_MESSAGE: "managed elsewhere",
}));
vi.mock("@/lib/ai-seo/writer", () => ({
  generateContentDraft: mocks.generate,
  briefForDraft: vi.fn(() => ({})),
}));
vi.mock("@/lib/delivery/wix-blog", () => ({
  configForSite: mocks.configForSite,
  readWixBlogPostBySlug: mocks.readPost,
}));
vi.mock("@/lib/research/evidence", () => ({
  sourceIdsForAction: (action: { finding?: { evidenceSourceIds?: string[] } }) => action.finding?.evidenceSourceIds ?? [],
  selectEvidenceSources: (sources: Array<{ id: string }>, ids: string[]) => {
    const byId = new Map(sources.map((source) => [source.id, source]));
    return ids.flatMap((id) => byId.has(id) ? [byId.get(id)!] : []);
  },
  sourcePublisher: () => "publisher",
}));

import { generateDraftForAction, generateWixBlogUpdateDraftForAction } from "@/lib/research/content";

const dispatch = { runId: "run-1", siteId: "site-1", projectId: "project-1" };
const generated = {
  title: "Draft title", slug: "draft-title", metaTitle: "Draft title", metaDescription: "Description",
  excerpt: "Excerpt", markdown: "# Draft title\n\nA useful paragraph. ".repeat(4), outline: ["Intro"],
  model: "test-model", provider: "test",
};
const sourceExcerpt = "evidence ".repeat(300);

function action() {
  const sources = Array.from({ length: 24 }, (_, index) => ({
    id: `source-${index}`,
    title: `Source ${index}`,
    url: `https://example.test/${index}`,
    provider: "test",
    publishedAt: null,
    excerpt: sourceExcerpt,
  }));
  return {
    id: "action-1",
    runId: dispatch.runId,
    siteId: dispatch.siteId,
    projectId: dispatch.projectId,
    revision: 2,
    status: "APPROVED",
    preparationStatus: "QUEUED",
    preparationRequestId: null,
    localPreparationUntil: null,
    dedupeKey: "action:1",
    kind: "create_article",
    format: "article",
    title: "Create article",
    recommendation: "Write this article",
    targetUrl: "https://example.test/post/existing",
    primaryQuery: "query",
    priority: 50,
    evidence: {},
    finding: { evidenceSourceIds: sources.map((source) => source.id) },
    run: { sources },
    site: { id: dispatch.siteId, projectId: dispatch.projectId, domain: "example.test", connectorBinding: null },
  };
}

describe("research content dispatch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.actionFind.mockResolvedValue(action());
    mocks.draftCreate.mockResolvedValue({ id: "draft-1" });
    mocks.actionUpdate.mockResolvedValue({ id: "action-1" });
    mocks.transaction.mockImplementation(async (run) => run({
      researchAction: { findUnique: mocks.actionFind, update: mocks.actionUpdate },
      contentDraft: { create: mocks.draftCreate },
      $queryRaw: vi.fn(),
    }));
    mocks.requireDispatch.mockResolvedValue(undefined);
    mocks.lockDispatch.mockResolvedValue(undefined);
    mocks.generate.mockResolvedValue(generated);
    mocks.configForSite.mockResolvedValue({ token: "test" });
    mocks.readPost.mockResolvedValue({ plainContent: "Existing body", title: "Existing title" });
  });

  it("passes a dispatch guard before each writer attempt and preserves all cited sources and excerpts", async () => {
    await generateDraftForAction("action-1", undefined, {
      expectedRevision: 2,
      dispatch,
      requireApproval: false,
    });

    const writerInput = mocks.generate.mock.calls[0]?.[0];
    expect(writerInput.beforeAttempt).toBeTypeOf("function");
    await writerInput.beforeAttempt();
    expect(mocks.requireDispatch).toHaveBeenCalledTimes(2);
    expect(mocks.actionFind).toHaveBeenCalledWith(expect.objectContaining({
      include: expect.objectContaining({
        run: { select: { sources: { orderBy: { retrievedAt: "desc" } } } },
      }),
    }));
    const citations = writerInput.action.evidence.research_sources;
    expect(citations).toHaveLength(24);
    expect(citations.every((source: { excerpt: string }) => source.excerpt === sourceExcerpt)).toBe(true);
  });

  it("rechecks dispatch immediately before the Wix post read", async () => {
    mocks.requireDispatch
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("RESEARCH_RUN_DISPATCH_LOST"));

    await expect(generateWixBlogUpdateDraftForAction("action-1", undefined, { dispatch }))
      .rejects.toMatchObject({ status: 409 });

    expect(mocks.configForSite).toHaveBeenCalledOnce();
    expect(mocks.readPost).not.toHaveBeenCalled();
    expect(mocks.generate).not.toHaveBeenCalled();
  });
});
