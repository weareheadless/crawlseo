import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const controlled = vi.hoisted(() => ({
  buildEditorialBrief: vi.fn(),
  createEditorialPost: vi.fn(),
}));

vi.mock("@/lib/editorial-service/brief", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/editorial-service/brief")>();
  return { ...actual, buildEditorialBrief: controlled.buildEditorialBrief };
});

vi.mock("@/lib/editorial-service/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/editorial-service/client")>();
  return { ...actual, createEditorialPost: controlled.createEditorialPost };
});

import { db } from "@/lib/db";
import { startEditorialArticleTask } from "@/lib/editorial-service/article-task";
import { postgresIntegrationOptedIn } from "./helpers/postgres-test-guard";

const enabled = postgresIntegrationOptedIn("RUN_MONTHLY_CYCLE_POSTGRES_TESTS");
const integrationDescribe = enabled ? describe : describe.skip;

type Fixture = { workspaceId: string; projectId: string; siteId: string };
const fixtures = new Set<Fixture>();

async function createFixture(label: string): Promise<Fixture> {
  const suffix = randomUUID().replaceAll("-", "");
  const workspace = await db.workspace.create({
    data: { externalOrganizationId: `editorial-dispatch:${label}:${suffix}`, name: `Editorial dispatch ${label}` },
    select: { id: true },
  });
  const project = await db.project.create({
    data: { workspaceId: workspace.id, externalProjectId: `editorial-dispatch:${suffix}`, name: `Editorial dispatch ${label}` },
    select: { id: true },
  });
  const site = await db.site.create({
    data: { projectId: project.id, domain: `dispatch-${suffix}.fixture.invalid` },
    select: { id: true },
  });
  const fixture = { workspaceId: workspace.id, projectId: project.id, siteId: site.id };
  fixtures.add(fixture);
  return fixture;
}

async function createAction(fixture: Fixture, label: string) {
  return db.researchAction.create({
    data: {
      siteId: fixture.siteId,
      projectId: fixture.projectId,
      source: "fixture",
      kind: "create_article",
      format: "article",
      title: `Dispatch fixture ${label}`,
      primaryQuery: "fixture editorial query",
      targetUrl: `https://${fixture.siteId}.fixture.invalid/${label}`,
      recommendation: `Create editorial dispatch fixture ${label}.`,
      status: "APPROVED",
      dedupeKey: `editorial-dispatch:${label}:${randomUUID()}`,
    },
  });
}

function configureBriefMock() {
  controlled.buildEditorialBrief.mockResolvedValue({
    brief: { title: "Fixture editorial brief", locale: "en" },
    tenant: "fixture-tenant",
    locale: "en",
  });
}

function configurePostMock(postId = `post-${randomUUID()}`) {
  controlled.createEditorialPost.mockResolvedValue({ postId, state: "queued" });
  return postId;
}

integrationDescribe("editorial dispatch on disposable PostgreSQL", () => {
  beforeAll(async () => db.$connect());
  afterEach(async () => {
    controlled.buildEditorialBrief.mockReset();
    controlled.createEditorialPost.mockReset();
    for (const fixture of fixtures) {
      await db.workspace.deleteMany({ where: { id: fixture.workspaceId } });
      fixtures.delete(fixture);
    }
  });
  afterAll(async () => db.$disconnect());

  it("persists a running task and a matching editorial poll job", async () => {
    const fixture = await createFixture("happy");
    const action = await createAction(fixture, "happy");
    configureBriefMock();
    const postId = configurePostMock();

    const task = await startEditorialArticleTask({ actionId: action.id, expectedRevision: 1 });
    expect(task).toMatchObject({
      siteId: fixture.siteId,
      actionId: action.id,
      actionRevision: 1,
      kind: "wix_article",
      status: "RUNNING",
      result: { action_revision: 1, editorial: { post_id: postId, locale: "en" } },
    });
    const jobs = await db.job.findMany({
      where: { kind: "EDITORIAL_ARTICLE", siteId: fixture.siteId },
    });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      projectId: fixture.projectId,
      siteId: fixture.siteId,
      payload: { agentTaskId: task.id, postId },
    });
  });

  it("does not create a task or call editorial when revision changes during brief generation", async () => {
    const fixture = await createFixture("revision-during-brief");
    const action = await createAction(fixture, "revision-during-brief");
    controlled.buildEditorialBrief.mockImplementation(async () => {
      await db.researchAction.update({ where: { id: action.id }, data: { revision: 2 } });
      return {
        brief: { title: "Fixture editorial brief", locale: "en" },
        tenant: "fixture-tenant",
        locale: "en",
      };
    });
    configurePostMock();

    await expect(startEditorialArticleTask({ actionId: action.id, expectedRevision: 1 })).rejects.toBeDefined();
    expect(controlled.createEditorialPost).not.toHaveBeenCalled();
    expect(await db.agentTask.count({ where: { actionId: action.id } })).toBe(0);
    expect(await db.job.count({ where: { projectId: fixture.projectId } })).toBe(0);
    expect(await db.researchAction.findUniqueOrThrow({ where: { id: action.id } }))
      .toMatchObject({ revision: 2, status: "APPROVED" });
  });

  it("does not create a task or job when revision changes during remote creation", async () => {
    const fixture = await createFixture("revision-during-create");
    const action = await createAction(fixture, "revision-during-create");
    configureBriefMock();
    controlled.createEditorialPost.mockImplementation(async () => {
      await db.researchAction.update({ where: { id: action.id }, data: { revision: 2 } });
      return { postId: `post-${randomUUID()}`, state: "queued" };
    });

    await expect(startEditorialArticleTask({ actionId: action.id, expectedRevision: 1 })).rejects.toBeDefined();
    expect(controlled.createEditorialPost).toHaveBeenCalledTimes(1);
    expect(await db.agentTask.count({ where: { actionId: action.id } })).toBe(0);
    expect(await db.job.count({ where: { projectId: fixture.projectId } })).toBe(0);
    expect(await db.researchAction.findUniqueOrThrow({ where: { id: action.id } }))
      .toMatchObject({ revision: 2, status: "APPROVED" });
  });

  it("does not leave a task when enqueue rejects an overlong post idempotency key", async () => {
    const fixture = await createFixture("enqueue-validation");
    const action = await createAction(fixture, "enqueue-validation");
    configureBriefMock();
    configurePostMock("p".repeat(241));

    await expect(startEditorialArticleTask({ actionId: action.id, expectedRevision: 1 })).rejects.toBeDefined();
    expect(await db.agentTask.count({ where: { actionId: action.id } })).toBe(0);
    expect(await db.job.count({ where: { projectId: fixture.projectId } })).toBe(0);
  });

  it("reopens a failed same-revision task with cleared completion state and a new poll job", async () => {
    const fixture = await createFixture("retry-failed");
    const action = await createAction(fixture, "retry-failed");
    const oldDraft = await db.contentDraft.create({
      data: {
        siteId: fixture.siteId,
        actionId: action.id,
        opportunityKey: action.dedupeKey,
        actionKind: "article",
        format: "article",
        intent: "informational",
        title: "Prior failed draft",
        slug: "prior-failed-draft",
        metaTitle: "Prior failed draft",
        metaDescription: "Prior failed draft description",
        excerpt: "Prior failed draft excerpt",
        markdown: "Prior failed draft body.",
        brief: {},
        model: "fixture-model",
        provider: "fixture-provider",
      },
    });
    const completedAt = new Date("2026-12-01T00:00:00.000Z");
    const failed = await db.agentTask.create({
      data: {
        siteId: fixture.siteId,
        actionId: action.id,
        actionRevision: 1,
        draftId: oldDraft.id,
        kind: "wix_article",
        status: "FAILED",
        title: "Failed editorial fixture",
        goal: "Retry editorial generation.",
        prompt: "Prior failed prompt",
        repoPath: "",
        completedAt,
        result: { editorial: { post_id: "old-post", locale: "en" }, action_revision: 1 },
      },
    });
    configureBriefMock();
    const postId = configurePostMock();

    const retried = await startEditorialArticleTask({ actionId: action.id, expectedRevision: 1 });
    expect(retried.id).toBe(failed.id);
    expect(retried).toMatchObject({
      status: "RUNNING",
      actionRevision: 1,
      draftId: null,
      completedAt: null,
      result: { action_revision: 1, editorial: { post_id: postId, locale: "en" } },
    });
    const jobs = await db.job.findMany({
      where: { kind: "EDITORIAL_ARTICLE", siteId: fixture.siteId },
    });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      projectId: fixture.projectId,
      siteId: fixture.siteId,
      payload: { agentTaskId: failed.id, postId },
    });
  });
});
