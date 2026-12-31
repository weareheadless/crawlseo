import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ResearchActionStatus } from "@prisma/client";

const state = vi.hoisted(() => {
  const draftRow = {
    id: "draft-1",
    siteId: "site-1",
    actionId: "action-1",
    title: "Banks in Playa del Carmen: Opening an Account as a Foreigner",
    slug: "banks-in-playa-del-carmen",
    metaTitle: "Banks in Playa del Carmen",
    metaDescription: "A practical guide to opening a bank account in Playa del Carmen as a foreigner.",
    primaryQuery: "banks in playa del carmen",
    excerpt: "Which banks work with foreigners.",
    markdown: "# Banks in Playa del Carmen\n\nA useful paragraph about opening an account. ".repeat(6),
    evidence: {} as Record<string, unknown>,
    updatedAt: new Date("2026-11-11T12:00:00Z"),
    brief: { action: { id: "action-1", revision: 1 } },
    wixApprovalHash: null,
    wixApprovedBy: null,
    wixApprovedAt: null,
    wixApprovedRevision: null,
    format: "article",
    action: {
      id: "action-1",
      siteId: "site-1",
      projectId: "project-1",
      revision: 1,
      status: "VERIFIED" as ResearchActionStatus,
      format: "article",
      primaryQuery: "banks in playa del carmen",
      targetUrl: "https://example.com/post/opening-a-bank-account-in-playa-del-carmen" as string | null,
      evidence: {} as Record<string, unknown>,
    },
    site: { id: "site-1", projectId: "project-1", domain: "example.com", retiredAt: null as Date | null },
  };
  return {
    draftRow,
    actionMatches: (where: Record<string, unknown>) => {
      const action = draftRow.action;
      const siteFilter = where.site as {
        retiredAt?: Date | null;
        projectId?: string | null;
        OR?: Array<{ connectorBinding?: null | { status?: string; executor?: string } }>;
      } | undefined;
      const connectorAllowed = !siteFilter?.OR || siteFilter.OR.some((branch) =>
        branch.connectorBinding === null
        || (branch.connectorBinding?.status === "ACTIVE" && branch.connectorBinding.executor === "crawlseo-agent"));
      return where.id === undefined || where.id === action.id
        ? (where.siteId === undefined || where.siteId === action.siteId)
          && (where.projectId === undefined || where.projectId === action.projectId)
          && (where.revision === undefined || where.revision === action.revision)
          && (where.targetUrl === undefined || where.targetUrl === action.targetUrl)
          && (where.status === undefined || where.status === action.status)
          && (!siteFilter || (siteFilter.retiredAt === null && draftRow.site.retiredAt === null
            && (siteFilter.projectId === undefined || siteFilter.projectId === action.projectId) && connectorAllowed))
        : false;
    },
    deliveries: [] as Array<{
      actionId?: string; draftId?: string; platform?: string; externalId: string; status: string; payload?: unknown; id: string;
    }>,
    created: [] as Array<Record<string, unknown>>,
    bridgeAlias: null as string | null,
    supersedeOnPublish: false,
    supersedeOnPatch: false,
    articleClaim: null as null | {
      taskId: string; siteId: string; projectId: string; actionId: string; actionRevision: number;
      actionStatus: string; targetUrl: string | null; draftId: string; taskUpdatedAt: Date;
      status: string; changed?: boolean;
    },
  };
});

vi.mock("@/lib/db", () => ({
  db: {
    contentDraft: {
      findUnique: vi.fn(async () => structuredClone(state.draftRow)),
      updateMany: vi.fn(async ({ where, data }: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => {
        const actionFilter = where.action as { is?: Record<string, unknown> } | undefined;
        if (where.id !== state.draftRow.id || where.siteId !== state.draftRow.siteId
            || (where.updatedAt as Date | undefined)?.getTime() !== state.draftRow.updatedAt.getTime()
            || state.draftRow.site.retiredAt !== null
            || !actionFilter?.is || !state.actionMatches(actionFilter.is)) return { count: 0 };
        Object.assign(state.draftRow, data);
        return { count: 1 };
      }),
    },
    connectorBinding: { findUnique: vi.fn(async () => null) },
    site: {
      findUnique: vi.fn(async () => ({
        id: state.draftRow.siteId,
        projectId: state.draftRow.site.projectId,
        domain: state.draftRow.site.domain,
        retiredAt: state.draftRow.site.retiredAt,
        connectorBinding: null,
        connectorContext: null,
      })),
      findMany: vi.fn(async () => []),
    },
    researchAction: {
      findUnique: vi.fn(async ({ where }: { where: Record<string, unknown> }) => (
        state.actionMatches(where) ? { projectId: "project-1" } : null
      )),
      update: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        if (!state.actionMatches(where)) return null;
        Object.assign(state.draftRow.action, data);
        return structuredClone(state.draftRow.action);
      }),
      updateMany: vi.fn(async ({ where, data }: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => {
        const action = state.draftRow.action;
        if (where.id !== action.id || where.siteId !== action.siteId
          || where.revision !== action.revision || where.targetUrl !== action.targetUrl
          || (where.status !== undefined && where.status !== action.status)) return { count: 0 };
        Object.assign(action, data);
        return { count: 1 };
      }),
    },
    $transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run({
      site: { findMany: async () => [] },
      researchAction: {
        findUnique: async ({ where }: { where: Record<string, unknown> }) => (
          state.actionMatches(where) ? { projectId: "project-1", site: { ...state.draftRow.site, projectId: "project-1", connectorBinding: null } } : null
        ),
        update: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
          if (!state.actionMatches(where)) return null;
          Object.assign(state.draftRow.action, data);
          return structuredClone(state.draftRow.action);
        },
      },
    })),
    siteDeliveryConfig: { findUnique: vi.fn(async () => ({ enabled: true, adapters: ["wix_blog"], bridgeAlias: state.bridgeAlias })) },
    agentTask: {
      findUnique: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const claim = state.articleClaim;
        if (!claim || where.id !== claim.taskId) return null;
        return {
          id: claim.taskId,
          status: claim.status,
          siteId: claim.siteId,
          actionId: claim.actionId,
          actionRevision: claim.actionRevision,
          draftId: claim.draftId,
          updatedAt: claim.taskUpdatedAt,
          site: { id: claim.siteId, projectId: claim.projectId, retiredAt: null },
          action: {
            id: claim.actionId, siteId: claim.siteId, projectId: claim.projectId,
            revision: state.draftRow.action.revision,
            status: state.draftRow.action.status,
            targetUrl: state.draftRow.action.targetUrl,
          },
          draft: { id: claim.draftId, siteId: claim.siteId, actionId: claim.actionId },
        };
      }),
    },
    delivery: {
      findFirst: vi.fn(async ({ where }: { where?: Record<string, unknown> } = {}) =>
        state.deliveries.find((delivery) =>
          (!where?.status || delivery.status === where.status)
          && (!where?.actionId || delivery.actionId === where.actionId)
          && (!where?.draftId || delivery.draftId === where.draftId),
        ) ?? null),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { ...data, id: `delivery-${state.deliveries.length + 1}` } as { externalId: string; status: string; payload?: unknown; id: string };
        state.deliveries.unshift(row);
        state.created.push(data);
        return row;
      }),
    },
  },
}));

vi.mock("@/lib/research/question-coverage", () => ({ recordDraftCoverage: vi.fn(async () => ({ status: "COVERED" })) }));

vi.mock("@/lib/delivery/unsplash", () => ({
  findUnsplashCover: vi.fn(async () => ({ url: "https://images.test/cover.jpg", alt: "cover", credit: "Photographer" })),
  importUnsplashCover: vi.fn(async () => ({ mediaId: "media-1", url: "https://images.test/cover.jpg", altText: "cover", cover: "Photo: Photographer" })),
}));
vi.mock("@/lib/site/context", () => ({ resolveSiteContext: vi.fn(async () => ({ location: "Playa del Carmen" })) }));
vi.mock("@/lib/research/execution-authority", () => ({
  resolveSiteAuthority: vi.fn(async () => ({ managed: false, executor: "crawlseo-agent", reviewOrigin: null })),
}));

import {
  approveAndPublishWixBlogDraft,
  approveWixBlogUpdateForDraft,
  createWixBlogDraftForDraft,
  publishWixBlogUpdateForDraft,
} from "@/lib/delivery/wix-blog";

const requests: Array<{ method: string; url: string; body?: unknown }> = [];

function json(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

beforeEach(() => {
    vi.clearAllMocks();
    state.draftRow.siteId = "site-1";
    state.draftRow.actionId = "action-1";
    state.draftRow.brief = { action: { id: "action-1", revision: 1 } };
    state.draftRow.site = { id: "site-1", projectId: "project-1", domain: "example.com", retiredAt: null };
  state.draftRow.action.siteId = "site-1";
  state.draftRow.action.revision = 1;
  state.draftRow.action.status = "VERIFIED";
  state.draftRow.action.targetUrl = "https://example.com/post/opening-a-bank-account-in-playa-del-carmen";
  state.draftRow.evidence = {};
  state.draftRow.action.evidence = {};
  state.draftRow.slug = "banks-in-playa-del-carmen";
  vi.stubEnv("WIX_BLOG_API_KEY", "test-key");
  vi.stubEnv("WIX_BLOG_SITE_ID", "site-guid");
  state.deliveries.length = 0;
  state.created.length = 0;
  state.bridgeAlias = null;
  state.supersedeOnPublish = false;
  state.supersedeOnPatch = false;
  state.articleClaim = null;
  requests.length = 0;
  state.draftRow.wixApprovalHash = null;
  state.draftRow.wixApprovedBy = null;
  state.draftRow.wixApprovedAt = null;
  state.draftRow.wixApprovedRevision = null;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method, url, body });
    if (url.includes("/wix-data/v2/items/query")) {
      if (body?.query?.filter?.slug === "new-proposed-slug"
        || body?.query?.filter?.slug === "actual-delivered-slug") return json({ dataItems: [] });
      return json({ dataItems: [{ id: "item-1", data: { uuid: "post-1", slug: "opening-a-bank-account-in-playa-del-carmen", plainContent: "old body" } }] });
    }
    if (method === "GET" && url.includes("/blog/v3/categories")) return json({ categories: [] });
    if (method === "GET" && url.includes("/blog/v3/tags")) return json({ tags: [] });
    if (method === "GET" && url.includes("/members/v1/members")) return json({ members: [{ id: "author-1", profile: { nickname: "Test Author" } }] });
    if (method === "POST" && /\/blog\/v3\/draft-posts$/.test(url)) return json({ draftPost: { id: "new-post-1" } });
    if (method === "GET" && url.includes("/blog/v3/draft-posts/new-post-1")) return json({ draftPost: {
      id: "new-post-1", title: state.draftRow.title, seoSlug: "actual-delivered-slug", status: "PUBLISHED",
      richContent: { nodes: [{ type: "PARAGRAPH" }] },
    } });
    if (method === "GET" && /\/blog\/v3\/draft-posts\/post-1/.test(url)) {
      return json({ draftPost: { id: "post-1", title: "Opening a Bank Account in Playa del Carmen", seoSlug: "opening-a-bank-account-in-playa-del-carmen", status: "PUBLISHED", richContent: { nodes: [{ type: "PARAGRAPH" }] } } });
    }
    if (method === "PATCH") {
      if (state.supersedeOnPatch) {
        state.draftRow.action.revision += 1;
        state.supersedeOnPatch = false;
      }
      const patchId = url.match(/\/draft-posts\/([^/?]+)/)?.[1] ?? "post-1";
      return json({ draftPost: { id: decodeURIComponent(patchId), title: body?.draftPost?.title, richContent: { nodes: [{ type: "PARAGRAPH" }] } } });
    }
    if (method === "POST" && url.includes("/publish") && state.supersedeOnPublish) {
      state.draftRow.action.revision += 1;
      state.draftRow.action.targetUrl = "https://example.com/post/replaced";
      state.supersedeOnPublish = false;
      return json({ draftPost: { id: "post-1", status: "PUBLISHED" } });
    }
    if (method === "POST" && url.includes("/publish")) {
      const postId = url.match(/\/draft-posts\/([^/]+)\/publish/)?.[1] ?? "post-1";
      return json({ draftPost: { id: decodeURIComponent(postId), status: "PUBLISHED" } });
    }
    return json({ draftPost: { id: "post-1", status: "PUBLISHED" } });
  }));
});

describe("publishing an approved update to an existing post", () => {
  it("points the delivery at the existing post instead of creating a new one", async () => {
    const marker = await createWixBlogDraftForDraft("draft-1");
    expect(marker.externalId).toBe("post-1");
    expect(requests.some((request) => request.method === "POST" && /\/blog\/v3\/draft-posts$/.test(request.url))).toBe(false);
  });

  it("patches and publishes that post, keeping its slug and using the approved title", async () => {
    await createWixBlogDraftForDraft("draft-1");
    await approveWixBlogUpdateForDraft("draft-1", "owner-1");
    const published = await publishWixBlogUpdateForDraft("draft-1", "owner-1");

    const patch = requests.find((request) => request.method === "PATCH");
    expect(patch?.url).toContain("/blog/v3/draft-posts/post-1");
    const sent = patch?.body as { draftPost: { title: string; seoSlug?: string } };
    expect(sent.draftPost.title).toBe("Banks in Playa del Carmen: Opening an Account as a Foreigner");
    // The address of the post must not change: no seoSlug is sent.
    expect(sent.draftPost.seoSlug).toBeUndefined();

    const publishRequest = requests.find((request) => request.method === "POST" && request.url.includes("/publish"));
    expect(publishRequest?.url).toContain("/blog/v3/draft-posts/post-1/publish");
    expect(published.externalId).toBe("post-1");
    expect(published.payload).toMatchObject({ post_id: "post-1", readback_verified: true });
  });

  it("creates and publishes canonical new_asset even when link_from is first, then stores the delivered URL", async () => {
    state.draftRow.evidence = { recommendationDecision: { targets: [
      { role: "link_from", pageUrl: "https://example.com/post/source" },
      { role: "new_asset", pageUrl: "https://example.com/post/new-proposed-slug" },
    ] } };
    state.draftRow.slug = "actual-delivered-slug";
    state.draftRow.action.targetUrl = "https://example.com/post/new-proposed-slug";
    state.draftRow.action.evidence = state.draftRow.evidence;
    state.bridgeAlias = "test";
    const { importUnsplashCover } = await import("@/lib/delivery/unsplash");
    vi.mocked(importUnsplashCover).mockResolvedValue({
      mediaId: "cover-media",
      url: "https://images.test/cover.jpg",
      altText: "Cover",
      credit: { text: "Photo credit", url: "https://unsplash.com/photo" },
      cover: {
        photoId: "photo-1", url: "https://images.test/cover.jpg", width: 1600, height: 1067,
        altText: "Cover", photographer: "Photographer", photographerUrl: "https://unsplash.com/photographer",
        photoUrl: "https://unsplash.com/photo", downloadLocation: "", query: "query",
      },
    } as never);
    vi.stubEnv("WIX_BLOG_TEST_AUTHOR_NICKNAME", "Test Author");
    vi.stubEnv("WIX_BLOG_TEST_CATEGORY_LABEL", "");
    vi.stubEnv("WIX_BLOG_TEST_SITE_ID", "site-guid");

    await createWixBlogDraftForDraft("draft-1");
    await approveWixBlogUpdateForDraft("draft-1", "owner-1");
    const published = await publishWixBlogUpdateForDraft("draft-1", "owner-1");

    expect(requests.some((request) => request.method === "POST" && /\/blog\/v3\/draft-posts$/.test(request.url))).toBe(true);
    expect(requests.some((request) => request.method === "PATCH" && request.url.includes("/post-1"))).toBe(false);
    expect(requests.some((request) => request.method === "POST" && request.url.includes("/new-post-1/publish"))).toBe(true);
    expect(published.payload).toMatchObject({
      post_id: "new-post-1",
      slug: "actual-delivered-slug",
      live_url: "https://example.com/post/actual-delivered-slug",
    });
    expect(state.draftRow.action.targetUrl).toBe("https://example.com/post/actual-delivered-slug");
  });

  it("does not update the proposed live target when a new asset has no Wix draft", async () => {
    state.draftRow.evidence = { recommendationDecision: { targets: [
      { role: "link_from", pageUrl: "https://example.com/post/source" },
      { role: "new_asset", pageUrl: "https://example.com/post/new-proposed-slug" },
    ] } };
    state.draftRow.action.revision = 1;
    state.draftRow.action.targetUrl = "https://example.com/post/new-proposed-slug";
    state.draftRow.action.evidence = state.draftRow.evidence;
    state.bridgeAlias = "test";
    vi.stubEnv("WIX_BLOG_TEST_AUTHOR_NICKNAME", "Test Author");
    vi.stubEnv("WIX_BLOG_TEST_CATEGORY_LABEL", "");
    vi.stubEnv("WIX_BLOG_TEST_SITE_ID", "site-guid");
    await approveWixBlogUpdateForDraft("draft-1", "owner-1");
    await expect(publishWixBlogUpdateForDraft("draft-1", "owner-1")).rejects.toThrow(
      "The new Wix Blog draft is missing",
    );
    expect(requests.some((request) => request.method === "PATCH")).toBe(false);
  });

  it("rejects a stale brief/action revision before approval or Wix I/O", async () => {
    state.draftRow.brief = { action: { id: "action-1", revision: 2 } };
    state.draftRow.action.revision = 3;

    await expect(approveWixBlogUpdateForDraft("draft-1", "owner-1")).rejects.toThrow(
      "does not match the current action revision",
    );
    await expect(createWixBlogDraftForDraft("draft-1")).rejects.toThrow(
      "does not match the current action revision",
    );
    await expect(publishWixBlogUpdateForDraft("draft-1", "owner-1")).rejects.toThrow(
      "does not match the current action revision",
    );
    expect(requests).toHaveLength(0);
  });

  it("rejects a draft whose action belongs to another site before approval", async () => {
    state.draftRow.action.siteId = "other-site";

    await expect(approveWixBlogUpdateForDraft("draft-1", "owner-1")).rejects.toThrow("current action revision and site");
    await expect(createWixBlogDraftForDraft("draft-1")).rejects.toThrow("current action revision and site");
    await expect(publishWixBlogUpdateForDraft("draft-1", "owner-1")).rejects.toThrow("current action revision and site");
    expect(vi.mocked((await import("@/lib/db")).db.contentDraft.findUnique)).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          site: { retiredAt: null },
          action: { is: { site: { retiredAt: null } } },
        }),
      }),
    );
    expect(state.draftRow.wixApprovalHash).toBeNull();
    expect(requests).toHaveLength(0);
  });

  it("does not read an inactive site's draft for publication", async () => {
    state.draftRow.site.retiredAt = new Date("2026-01-01T00:00:00Z");

    await expect(publishWixBlogUpdateForDraft("draft-1", "owner-1")).rejects.toThrow("inactive or does not match");
    await expect(createWixBlogDraftForDraft("draft-1")).rejects.toThrow("active Wix Blog site or project");
    await expect(approveWixBlogUpdateForDraft("draft-1", "owner-1")).rejects.toThrow("inactive or does not match");
    expect(requests).toHaveLength(0);
  });

  it("keeps the successful delivery receipt but does not mutate a superseded action after Wix publish", async () => {
    state.draftRow.action.status = "DRAFT_READY";
    state.bridgeAlias = "test";
    vi.stubEnv("WIX_BLOG_TEST_AUTHOR_NICKNAME", "Test Author");
    vi.stubEnv("WIX_BLOG_TEST_CATEGORY_LABEL", "");
    vi.stubEnv("WIX_BLOG_TEST_SITE_ID", "site-guid");
    state.supersedeOnPublish = true;
    await createWixBlogDraftForDraft("draft-1");
    await approveWixBlogUpdateForDraft("draft-1", "owner-1");

    const delivery = await publishWixBlogUpdateForDraft("draft-1", "owner-1");

    expect(delivery.externalId).toBe("post-1");
    expect(state.deliveries).toHaveLength(2);
    expect(state.draftRow.action.revision).toBe(2);
    expect(state.draftRow.action.status).toBe("DRAFT_READY");
    expect(state.draftRow.action.targetUrl).toBe("https://example.com/post/replaced");
  });

  it("does not create a new Wix post if the action changes during cover lookup", async () => {
    state.draftRow.evidence = { recommendationDecision: { target: { newAsset: true } } };
    state.draftRow.slug = "new-proposed-slug";
    state.draftRow.action.evidence = state.draftRow.evidence;
    state.bridgeAlias = "test";
    vi.stubEnv("WIX_BLOG_TEST_AUTHOR_NICKNAME", "Test Author");
    vi.stubEnv("WIX_BLOG_TEST_CATEGORY_LABEL", "");
    vi.stubEnv("WIX_BLOG_TEST_SITE_ID", "site-guid");
    const { findUnsplashCover } = await import("@/lib/delivery/unsplash");
    vi.mocked(findUnsplashCover).mockImplementationOnce(async () => {
      state.draftRow.action.revision += 1;
      return { url: "https://images.test/cover.jpg", photographerUrl: "https://unsplash.com/photographer" } as never;
    });

    await expect(createWixBlogDraftForDraft("draft-1")).rejects.toThrow("changed before Wix delivery");
    expect(requests.some((request) => request.method === "POST" && /\/blog\/v3\/draft-posts$/.test(request.url))).toBe(false);
  });

  it("does not publish after the action changes during PATCH readback", async () => {
    state.bridgeAlias = "test";
    vi.stubEnv("WIX_BLOG_TEST_AUTHOR_NICKNAME", "Test Author");
    vi.stubEnv("WIX_BLOG_TEST_CATEGORY_LABEL", "");
    vi.stubEnv("WIX_BLOG_TEST_SITE_ID", "site-guid");
    state.supersedeOnPatch = true;
    await createWixBlogDraftForDraft("draft-1");
    await approveWixBlogUpdateForDraft("draft-1", "owner-1");

    await expect(publishWixBlogUpdateForDraft("draft-1", "owner-1")).rejects.toThrow("changed before Wix delivery");
    expect(requests.some((request) => request.method === "PATCH")).toBe(true);
    expect(requests.some((request) => request.method === "POST" && request.url.includes("/publish"))).toBe(false);
    expect(state.draftRow.wixApprovalHash).not.toBeNull();
  });

  it.each([
    ["task status", () => { state.articleClaim!.status = "FAILED"; }],
    ["action target", () => { state.draftRow.action.targetUrl = "https://example.com/post/changed"; }],
    ["action revision", () => { state.draftRow.action.revision += 1; }],
  ])("refuses guarded article delivery when the claimed %s changes", async (_label, change) => {
    const taskUpdatedAt = new Date("2026-12-28T12:00:00.000Z");
    state.articleClaim = {
      taskId: "task-1",
      siteId: "site-1",
      projectId: "project-1",
      actionId: "action-1",
      actionRevision: state.draftRow.action.revision,
      actionStatus: state.draftRow.action.status,
      targetUrl: state.draftRow.action.targetUrl,
      draftId: "draft-1",
      taskUpdatedAt,
      status: "PUBLISHING",
    };
    change();
    await expect(approveAndPublishWixBlogDraft(
      "draft-1",
      "owner-1",
      state.draftRow.updatedAt,
      {
        taskId: "task-1",
        siteId: "site-1",
        projectId: "project-1",
        actionId: "action-1",
        actionRevision: state.articleClaim.actionRevision,
        actionStatus: state.articleClaim.actionStatus as ResearchActionStatus,
        targetUrl: state.articleClaim.targetUrl,
        draftId: "draft-1",
        taskUpdatedAt,
      },
    )).rejects.toThrow();
    expect(requests).toHaveLength(0);
    expect(state.draftRow.wixApprovalHash).toBeNull();
  });

  it("returns an existing publication receipt without claiming action reconciliation succeeded", async () => {
    await approveWixBlogUpdateForDraft("draft-1", "owner-1");
    state.deliveries.push({
      actionId: "action-1",
      draftId: "draft-1",
      platform: "wix_blog",
      externalId: "already-published",
      status: "PUBLISHED",
      payload: { live_url: "https://example.com/post/opening-a-bank-account-in-playa-del-carmen", readback_verified: true },
      id: "delivery-existing",
    });

    const receipt = await publishWixBlogUpdateForDraft("draft-1", "owner-1");

    expect(receipt).toMatchObject({ externalId: "already-published", status: "PUBLISHED", recorded: false });
    expect(requests).toHaveLength(0);
  });
});
