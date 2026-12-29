import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const controlled = vi.hoisted(() => ({ getEditorialPost: vi.fn() }));

vi.mock("@/lib/editorial-service/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/editorial-service/client")>();
  return { ...actual, getEditorialPost: controlled.getEditorialPost };
});

import { db } from "@/lib/db";
import type { EditorialPost } from "@/lib/editorial-service/client";
import { reconcileEditorialArticleTask } from "@/lib/editorial-service/article-task";
import { postgresIntegrationOptedIn } from "./helpers/postgres-test-guard";

const enabled = postgresIntegrationOptedIn("RUN_MONTHLY_CYCLE_POSTGRES_TESTS");
const integrationDescribe = enabled ? describe : describe.skip;

type Fixture = { workspaceId: string; projectId: string; siteId: string };
const fixtures = new Set<Fixture>();

async function createFixture(label: string): Promise<Fixture> {
  const suffix = randomUUID().replaceAll("-", "");
  const workspace = await db.workspace.create({
    data: { externalOrganizationId: `editorial-reconcile:${label}:${suffix}`, name: `Editorial ${label}` },
    select: { id: true },
  });
  const project = await db.project.create({
    data: { workspaceId: workspace.id, externalProjectId: `editorial-reconcile:${suffix}`, name: `Editorial ${label}` },
    select: { id: true },
  });
  const site = await db.site.create({
    data: { projectId: project.id, domain: `editorial-${suffix}.fixture.invalid` },
    select: { id: true },
  });
  const fixture = { workspaceId: workspace.id, projectId: project.id, siteId: site.id };
  fixtures.add(fixture);
  return fixture;
}

async function createAction(fixture: Fixture, label: string, revision = 1) {
  return db.researchAction.create({
    data: {
      siteId: fixture.siteId,
      projectId: fixture.projectId,
      revision,
      source: "fixture",
      kind: "create_article",
      format: "article",
      title: `Editorial fixture ${label}`,
      primaryQuery: "fixture editorial query",
      recommendation: `Create editorial fixture ${label}.`,
      status: "APPROVED",
      dedupeKey: `editorial-reconcile:${label}:${randomUUID()}`,
    },
  });
}

function artifact(hash: string): EditorialPost["artifacts"][string] {
  return {
    locale: "en",
    revision: 1,
    status: "verified",
    title: "Verified editorial fixture",
    dek: "Verified fixture dek",
    slug: "verified-editorial-fixture",
    body_markdown: "# Verified editorial fixture\n\nVerified body.",
    outline: ["Introduction", "Conclusion"],
    excerpt: "Verified fixture excerpt",
    meta_title: "Verified editorial fixture",
    meta_description: "Verified fixture description",
    primary_keyword: "fixture editorial query",
    tags: ["fixture"],
    category: "Guides",
    quote_pull: "",
    content_hash: hash,
    claims: [{ text: "Fixture claim.", verdict: "supported" }],
    sources: [{ id: "source-1", url: "https://source.fixture.invalid/", title: "Fixture source", sha256: "fixture-sha" }],
    coverage: { complete: true },
    editorial: { model: "fixture-editorial" },
    assets: [],
  };
}

function verifiedPost(postId: string, hash = `hash-${postId}`): EditorialPost {
  return {
    id: postId,
    tenant: "fixture-tenant",
    state: "ready",
    error: "",
    artifacts: { en: artifact(hash) },
    receipts: [{ locale: "en", verified: true, url: `https://editorial.fixture.invalid/${postId}` }],
    events: [],
  };
}

async function createRunningTask(
  fixture: Fixture,
  actionId: string,
  postId: string,
  actionRevision = 1,
) {
  return db.agentTask.create({
    data: {
      siteId: fixture.siteId,
      actionId,
      actionRevision,
      kind: "wix_article",
      status: "RUNNING",
      title: "Editorial fixture task",
      goal: "Create verified editorial content.",
      prompt: "Fixture prompt",
      repoPath: "",
      result: {
        action_revision: actionRevision,
        editorial: { post_id: postId, tenant: "fixture-tenant", locale: "en", state: "running" },
      },
    },
  });
}

integrationDescribe("editorial reconciliation on disposable PostgreSQL", () => {
  beforeAll(async () => db.$connect());
  afterEach(async () => {
    controlled.getEditorialPost.mockReset();
    for (const fixture of fixtures) {
      await db.workspace.deleteMany({ where: { id: fixture.workspaceId } });
      fixtures.delete(fixture);
    }
  });
  afterAll(async () => db.$disconnect());

  it("saves one verified review draft and reuses it on retry", async () => {
    const fixture = await createFixture("retry");
    const action = await createAction(fixture, "retry");
    const postId = `post-${randomUUID()}`;
    const task = await createRunningTask(fixture, action.id, postId);
    controlled.getEditorialPost.mockResolvedValue(verifiedPost(postId, "stable-content-hash"));

    await reconcileEditorialArticleTask(task.id);
    const reviewed = await db.agentTask.findUniqueOrThrow({ where: { id: task.id } });
    const draftId = reviewed.draftId;
    expect(reviewed).toMatchObject({ status: "AWAITING_REVIEW", draftId: expect.any(String) });
    expect(await db.contentDraft.count({ where: { actionId: action.id, provider: "editorial" } })).toBe(1);
    const draft = await db.contentDraft.findUniqueOrThrow({ where: { id: draftId! } });
    expect(draft.brief).toMatchObject({
      source: "editorial",
      action: { id: action.id, revision: 1 },
      editorial: { post_id: postId, content_hash: "stable-content-hash" },
    });

    await reconcileEditorialArticleTask(task.id);
    const retried = await db.agentTask.findUniqueOrThrow({ where: { id: task.id } });
    expect(retried).toMatchObject({ status: "AWAITING_REVIEW", draftId });
    expect(await db.contentDraft.count({ where: { actionId: action.id, provider: "editorial" } })).toBe(1);
  });

  it("does not draft or overwrite a task when the action revision changes during fetch", async () => {
    const fixture = await createFixture("stale-action");
    const action = await createAction(fixture, "stale-action");
    const postId = `post-${randomUUID()}`;
    const task = await createRunningTask(fixture, action.id, postId);
    controlled.getEditorialPost.mockImplementation(async () => {
      await db.researchAction.update({ where: { id: action.id }, data: { revision: 2 } });
      return verifiedPost(postId);
    });

    await expect(reconcileEditorialArticleTask(task.id)).rejects.toBeDefined();
    expect(await db.contentDraft.count({ where: { actionId: action.id } })).toBe(0);
    expect(await db.researchAction.findUniqueOrThrow({ where: { id: action.id } })).toMatchObject({ revision: 2, status: "APPROVED" });
    expect(await db.agentTask.findUniqueOrThrow({ where: { id: task.id } }))
      .toMatchObject({ status: "RUNNING", draftId: null, result: { action_revision: 1 } });
  });

  it("does not draft or overwrite a task whose editorial post was superseded during fetch", async () => {
    const fixture = await createFixture("superseded-post");
    const action = await createAction(fixture, "superseded-post");
    const postId = `post-${randomUUID()}`;
    const replacementPostId = `replacement-${randomUUID()}`;
    const task = await createRunningTask(fixture, action.id, postId);
    controlled.getEditorialPost.mockImplementation(async () => {
      await db.agentTask.update({
        where: { id: task.id },
        data: { result: { action_revision: 1, editorial: { post_id: replacementPostId, tenant: "fixture-tenant", locale: "en", state: "running" } } },
      });
      return verifiedPost(postId);
    });

    await expect(reconcileEditorialArticleTask(task.id)).rejects.toBeDefined();
    expect(await db.contentDraft.count({ where: { actionId: action.id } })).toBe(0);
    expect(await db.agentTask.findUniqueOrThrow({ where: { id: task.id } }))
      .toMatchObject({ status: "RUNNING", draftId: null, result: { editorial: { post_id: replacementPostId } } });
  });

  it("does not draft or overwrite a task cancelled during fetch", async () => {
    const fixture = await createFixture("cancelled");
    const action = await createAction(fixture, "cancelled");
    const postId = `post-${randomUUID()}`;
    const task = await createRunningTask(fixture, action.id, postId);
    controlled.getEditorialPost.mockImplementation(async () => {
      await db.agentTask.update({ where: { id: task.id }, data: { status: "CANCELLED", errorCode: "fixture-cancel" } });
      return verifiedPost(postId);
    });

    await expect(reconcileEditorialArticleTask(task.id)).rejects.toBeDefined();
    expect(await db.contentDraft.count({ where: { actionId: action.id } })).toBe(0);
    expect(await db.agentTask.findUniqueOrThrow({ where: { id: task.id } }))
      .toMatchObject({ status: "CANCELLED", draftId: null, errorCode: "fixture-cancel" });
  });

  it("does not reuse a same-hash draft from an earlier action revision", async () => {
    const fixture = await createFixture("same-hash-old-revision");
    const action = await createAction(fixture, "same-hash-old-revision");
    const postId = `post-${randomUUID()}`;
    const hash = "same-editorial-content-hash";
    const staleBrief = {
      source: "editorial",
      action: { id: action.id, revision: 0 },
      editorial: { post_id: "old-post", content_hash: hash },
    };
    const oldDraft = await db.contentDraft.create({
      data: {
        siteId: fixture.siteId,
        actionId: action.id,
        opportunityKey: action.id,
        actionKind: "article",
        format: "article",
        intent: "informational",
        title: "Stale revision artifact",
        slug: "stale-revision-artifact",
        metaTitle: "Stale revision artifact",
        metaDescription: "Stale revision description",
        excerpt: "Stale revision excerpt",
        markdown: "Stale revision body.",
        brief: staleBrief,
        model: "editorial/fixture",
        provider: "editorial",
      },
    });
    const task = await createRunningTask(fixture, action.id, postId);
    controlled.getEditorialPost.mockResolvedValue(verifiedPost(postId, hash));

    await reconcileEditorialArticleTask(task.id);
    const reviewed = await db.agentTask.findUniqueOrThrow({ where: { id: task.id } });
    expect(reviewed.status).toBe("AWAITING_REVIEW");
    expect(reviewed.draftId).not.toBe(oldDraft.id);
    expect(await db.contentDraft.count({ where: { actionId: action.id, provider: "editorial" } })).toBe(2);
    if (!reviewed.draftId) throw new Error("Expected a current-revision review draft");
    const currentDraft = await db.contentDraft.findUniqueOrThrow({ where: { id: reviewed.draftId } });
    expect(currentDraft.brief).toMatchObject({ action: { id: action.id, revision: 1 }, editorial: { content_hash: hash } });
    expect(staleBrief.action.revision).toBe(0);
  });
});
