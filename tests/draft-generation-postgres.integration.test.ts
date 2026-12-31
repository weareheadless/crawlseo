import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const controlled = vi.hoisted(() => ({ generateContentDraft: vi.fn() }));

vi.mock("@/lib/ai-seo/writer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai-seo/writer")>();
  return { ...actual, generateContentDraft: controlled.generateContentDraft };
});

import { db } from "@/lib/db";
import { generateDraftForAction } from "@/lib/research/content";
import { latestReadyDraft } from "@/lib/research/local-preparation";
import { recordVerifiedPublication } from "@/lib/research/service";
import { postgresIntegrationOptedIn } from "./helpers/postgres-test-guard";

const enabled = postgresIntegrationOptedIn("RUN_MONTHLY_CYCLE_POSTGRES_TESTS");
const integrationDescribe = enabled ? describe : describe.skip;

type Fixture = { workspaceId: string; projectId: string; siteId: string };
const fixtures = new Set<Fixture>();

async function createFixture(label: string): Promise<Fixture> {
  const suffix = randomUUID().replaceAll("-", "");
  const workspace = await db.workspace.create({
    data: { externalOrganizationId: `draft-generation:${label}:${suffix}`, name: `Draft ${label}` },
    select: { id: true },
  });
  const project = await db.project.create({
    data: { workspaceId: workspace.id, externalProjectId: `draft-generation:${suffix}`, name: `Draft ${label}` },
    select: { id: true },
  });
  const site = await db.site.create({
    data: { projectId: project.id, domain: `draft-${suffix}.fixture.invalid` },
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
      title: `Fixture ${label}`,
      primaryQuery: "fixture query",
      targetUrl: `https://draft.fixture.invalid/${label}`,
      recommendation: `Write fixture ${label}.`,
      status: "APPROVED",
      dedupeKey: `draft-generation:${label}:${randomUUID()}`,
    },
  });
}

function writerResult() {
  return {
    title: "Generated fixture draft",
    slug: "generated-fixture-draft",
    metaTitle: "Generated fixture meta title",
    metaDescription: "Generated fixture meta description",
    excerpt: "Generated fixture excerpt",
    markdown: "# Generated fixture draft\n\nFixture body.",
    outline: ["Introduction", "Conclusion"],
    model: "fixture-model",
    provider: "fixture-provider",
  };
}

integrationDescribe("draft generation revision guard on disposable PostgreSQL", () => {
  beforeAll(async () => db.$connect());
  afterEach(async () => {
    controlled.generateContentDraft.mockReset();
    for (const fixture of fixtures) {
      await db.workspace.deleteMany({ where: { id: fixture.workspaceId } });
      fixtures.delete(fixture);
    }
  });
  afterAll(async () => db.$disconnect());

  it("persists DRAFT_READY with the action revision captured in the brief", async () => {
    const fixture = await createFixture("happy");
    const action = await createAction(fixture, "happy");
    controlled.generateContentDraft.mockResolvedValue(writerResult());

    const draft = await generateDraftForAction(action.id, undefined, { expectedRevision: 1 });
    const persisted = await db.contentDraft.findUniqueOrThrow({ where: { id: draft.id } });
    const updatedAction = await db.researchAction.findUniqueOrThrow({ where: { id: action.id } });
    expect(persisted).toMatchObject({ actionId: action.id, status: "READY" });
    expect(persisted.brief).toMatchObject({ action: { revision: 1 } });
    expect(updatedAction).toMatchObject({ revision: 1, status: "DRAFT_READY" });
    expect(controlled.generateContentDraft).toHaveBeenCalledTimes(1);
  });

  it("rejects an expected revision mismatch before writer inference", async () => {
    const fixture = await createFixture("precondition");
    const action = await createAction(fixture, "precondition");
    await db.researchAction.update({ where: { id: action.id }, data: { revision: 2 } });
    controlled.generateContentDraft.mockResolvedValue(writerResult());

    await expect(generateDraftForAction(action.id, undefined, { expectedRevision: 1 }))
      .rejects.toMatchObject({ status: 409 });
    expect(controlled.generateContentDraft).not.toHaveBeenCalled();
    expect(await db.contentDraft.count({ where: { actionId: action.id } })).toBe(0);
    expect(await db.researchAction.findUniqueOrThrow({ where: { id: action.id } }))
      .toMatchObject({ revision: 2, status: "APPROVED" });
  });

  it("filters by site, revision and ready status before ordering, including pre-revision briefs", async () => {
    const fixture = await createFixture("reuse");
    const action = await createAction(fixture, "reuse");
    controlled.generateContentDraft.mockResolvedValue(writerResult());
    const draft = await generateDraftForAction(action.id);
    await db.contentDraft.update({ where: { id: draft.id }, data: { brief: {} } });
    expect((await latestReadyDraft(action, "article"))?.id).toBe(draft.id);
    const revised = await db.researchAction.update({ where: { id: action.id }, data: { revision: 2, status: "APPROVED" } });
    expect(await latestReadyDraft(revised)).toBeNull();
    const current = await generateDraftForAction(action.id);
    await db.contentDraft.update({
      where: { id: draft.id },
      data: { brief: { action: { id: action.id, revision: 1 } }, createdAt: new Date(current.createdAt.getTime() + 1000) },
    });
    expect((await latestReadyDraft(revised, "article"))?.id).toBe(current.id);
    expect(await latestReadyDraft({ ...revised, siteId: "another-site" })).toBeNull();
    await db.contentDraft.update({ where: { id: current.id }, data: { status: "ARCHIVED" } });
    expect(await latestReadyDraft(revised)).toBeNull();
  });

  it.each([
    ["revision", async (_fixture: Fixture, actionId: string) => {
      await db.researchAction.update({ where: { id: actionId }, data: { revision: 2 } });
      return { revision: 2 };
    }],
    ["status", async (_fixture: Fixture, actionId: string) => {
      await db.researchAction.update({ where: { id: actionId }, data: { status: "DISMISSED" } });
      return { status: "DISMISSED" };
    }],
    ["site retirement", async (fixture: Fixture) => {
      await db.site.update({ where: { id: fixture.siteId }, data: { retiredAt: new Date("2026-12-01T00:00:00.000Z") } });
      return { retiredAt: expect.any(Date) };
    }],
    ["successor preparation claim", async (_fixture: Fixture, actionId: string) => {
      const until = new Date("2035-01-01T00:00:00.000Z");
      await db.researchAction.update({
        where: { id: actionId },
        data: { localPreparationUntil: until },
      });
      return { localPreparationUntil: until, preparationRequestId: null };
    }],
    ["executor binding change", async (fixture: Fixture) => {
      await db.connectorBinding.create({
        data: { projectId: fixture.projectId, siteId: fixture.siteId, executor: "other-executor", status: "ACTIVE" },
      });
      return { binding: { executor: "other-executor", status: "ACTIVE" } };
    }],
  ])("does not persist or overwrite successor state when %s changes during inference", async (_label, mutate) => {
    const fixture = await createFixture(`inference-race-${String(_label).replaceAll(" ", "-")}`);
    const action = await createAction(fixture, String(_label));
    let expected: Record<string, unknown> = {};
    controlled.generateContentDraft.mockImplementation(async () => {
      expected = await mutate(fixture, action.id);
      return writerResult();
    });

    await expect(generateDraftForAction(action.id, undefined, { expectedRevision: 1 })).rejects.toMatchObject({ status: 409 });
    expect(await db.contentDraft.count({ where: { actionId: action.id } })).toBe(0);
    const persisted = await db.researchAction.findUniqueOrThrow({
      where: { id: action.id },
      include: { site: { include: { connectorBinding: true } } },
    });
    if (_label === "site retirement") {
      expect(persisted.site.retiredAt).toEqual(expect.any(Date));
    } else if (_label === "executor binding change") {
      expect(persisted.site).toMatchObject({ connectorBinding: expected.binding });
    } else {
      expect(persisted).toMatchObject(expected);
    }
  });

  it("records the verified URL, timestamps and connector events only for the published revision", async () => {
    const fixture = await createFixture("publication");
    const action = await createAction(fixture, "publication");
    await db.connectorBinding.create({
      data: { projectId: fixture.projectId, siteId: fixture.siteId, executor: "crawlseo-agent", status: "ACTIVE" },
    });
    const liveUrl = "https://draft.fixture.invalid/post/verified";
    await recordVerifiedPublication(action, liveUrl, "owner");
    const published = await db.researchAction.findUniqueOrThrow({ where: { id: action.id } });
    expect(published).toMatchObject({
      status: "VERIFIED", targetUrl: liveUrl, deliveredAt: expect.any(Date), verifiedAt: expect.any(Date),
    });
    await recordVerifiedPublication(action, `${liveUrl}-changed`, "owner");
    await recordVerifiedPublication({ ...published, revision: 0 }, `${liveUrl}-changed`, "owner");
    expect(await db.researchAction.findUniqueOrThrow({ where: { id: action.id } })).toEqual(published);
    const events = await db.connectorEvent.findMany({ where: { actionId: action.id }, orderBy: { sequence: "asc" } });
    expect(events.map((event) => event.payload)).toMatchObject(
      ["delivery_approved", "delivering", "delivered", "verified"].map((status) => ({ status, revision: action.revision })),
    );
  });
});
