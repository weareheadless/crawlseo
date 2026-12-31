import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const controlled = vi.hoisted(() => ({ createAgentTaskForAction: vi.fn(), page: vi.fn() }));

vi.mock("@/lib/agent-tasks/wix-page", () => ({ createWixPageTaskForAction: controlled.page }));

vi.mock("@/lib/agent-tasks/service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agent-tasks/service")>();
  return { ...actual, createAgentTaskForAction: controlled.createAgentTaskForAction };
});

import { db } from "@/lib/db";
import { reportOpportunityWork } from "@/lib/opportunities/external-execution";
import {
  markOpportunityTaskDelivered,
  prepareInitiativeWithAgent,
  prepareOpportunityWithAgent,
} from "@/lib/agent-tasks/opportunity-task";
import { postgresIntegrationOptedIn } from "./helpers/postgres-test-guard";

const enabled = postgresIntegrationOptedIn("RUN_MONTHLY_CYCLE_POSTGRES_TESTS");
const integrationDescribe = enabled ? describe : describe.skip;

type Fixture = { workspaceId: string; projectId: string; siteId: string; siblingSiteId: string; retiredSiteId: string };
const fixtures = new Set<Fixture>();
let reviewSequence = 0;

async function createFixture(label: string): Promise<Fixture> {
  const suffix = randomUUID().replaceAll("-", "");
  const workspace = await db.workspace.create({
    data: { externalOrganizationId: `opportunity-execution:${label}:${suffix}`, name: `Execution ${label} ${suffix}` },
    select: { id: true },
  });
  const project = await db.project.create({
    data: { workspaceId: workspace.id, externalProjectId: `opportunity-execution:${suffix}`, name: `Execution ${label}` },
    select: { id: true },
  });
  const sites = await Promise.all([
    db.site.create({ data: { projectId: project.id, domain: `active-${suffix}.fixture.invalid` }, select: { id: true } }),
    db.site.create({ data: { projectId: project.id, domain: `sibling-${suffix}.fixture.invalid` }, select: { id: true } }),
    db.site.create({ data: { projectId: project.id, domain: `retired-${suffix}.fixture.invalid` }, select: { id: true } }),
  ]);
  await db.site.update({ where: { id: sites[2]!.id }, data: { retiredAt: new Date("2026-12-01T00:00:00.000Z") } });
  const fixture = {
    workspaceId: workspace.id,
    projectId: project.id,
    siteId: sites[0]!.id,
    siblingSiteId: sites[1]!.id,
    retiredSiteId: sites[2]!.id,
  };
  fixtures.add(fixture);
  return fixture;
}

async function createCard(
  fixture: Fixture,
  siteId: string | null,
  label: string,
  status: "accepted" | "in_progress" = "accepted",
  initiativeId?: string,
  recommendationDecision: Record<string, unknown> = {},
) {
  return db.opportunity.create({
    data: {
      projectId: fixture.projectId,
      siteId,
      initiativeId,
      type: "O3_content_gap",
      status,
      dimension: "content",
      title: `Fixture ${label}`,
      summary: `Fixture summary ${label}`,
      dedupKey: `fixture:${label}:${randomUUID()}`,
      scoreInputs: {},
      evidenceClass: "hypothesis",
      detectedBy: "fixture",
      recommendationDecision: recommendationDecision as never,
    },
  });
}

async function createFunnelTask(
  opportunityId: string,
  plan: Record<string, unknown> = { kind: "implementation", action: "Implement accepted fixture work." },
  status: "todo" | "in_progress" | "awaiting_human" = "todo",
) {
  return db.task.create({
    data: { opportunityId, title: "Accepted fixture task", assignedTo: "fixture-owner", status, plan: plan as never },
  });
}

function report(siteId: string, opportunityId: string, key: string) {
  return {
    siteId,
    opportunityId,
    executorId: "fixture-executor",
    workKind: "content" as const,
    note: "Completed the isolated fixture work.",
    commitSha: "f17e5a1",
    idempotencyKey: key,
  };
}

async function createInitiative(fixture: Fixture, label: string) {
  const cutoff = new Date(Date.UTC(2026, 10, 30, 0, 0, reviewSequence++));
  const review = await db.monthlySiteReview.create({
    data: {
      projectId: fixture.projectId,
      siteId: fixture.siteId,
      cutoff,
      periodStart: new Date("2026-11-01T00:00:00.000Z"),
      periodEnd: new Date("2026-11-30T00:00:00.000Z"),
      status: "valid",
      pack: {},
      packHash: `fixture-${label}`,
      review: { diagnosis: "controlled fixture" },
    },
    select: { id: true },
  });
  const initiative = await db.monthlyInitiative.create({
    data: {
      reviewId: review.id,
      key: `fixture-${label}`,
      title: `Fixture initiative ${label}`,
      outcome: "Fixture outcome",
      pages: [],
      evidence: [],
      successMeasure: "Fixture success measure",
      reviewDate: new Date("2026-12-31T00:00:00.000Z"),
      size: "small",
    },
  });
  return initiative;
}

function stubAgentTaskCreator() {
  controlled.createAgentTaskForAction.mockImplementation(async (
    actionId: string,
    instructions: string,
    options: { lane: string; route: string | null },
  ) => {
    const action = await db.researchAction.findUniqueOrThrow({ where: { id: actionId } });
    return db.agentTask.create({
      data: {
        siteId: action.siteId,
        actionId: action.id,
        actionRevision: action.revision,
        kind: options.lane,
        status: "READY",
        title: action.title,
        goal: action.recommendation,
        prompt: instructions,
        repoPath: "",
        route: options.route,
      },
    });
  });
}

async function prepareFixture(label: string) {
  const service = await vi.importActual<typeof import("@/lib/agent-tasks/service")>("@/lib/agent-tasks/service");
  controlled.createAgentTaskForAction.mockImplementation(service.createAgentTaskForAction);
  const fixture = await createFixture(label);
  const card = await createCard(fixture, fixture.siteId, label);
  const task = await createFunnelTask(card.id);
  const prepare = () => prepareOpportunityWithAgent(card.id, fixture.siteId);
  const action = () => db.researchAction.findFirstOrThrow({
    where: { siteId: fixture.siteId, dedupeKey: `opportunity:${card.id}` },
  });
  const createPage = async ({ actionId, expectedRevision }: { actionId: string; expectedRevision: number }) => {
    const current = await action();
    expect(current).toMatchObject({ id: actionId, revision: expectedRevision, localPreparationUntil: expect.any(Date) });
    return db.agentTask.create({
      data: {
        siteId: fixture.siteId, actionId, actionRevision: expectedRevision,
        kind: "wix_page", title: current.title, goal: current.recommendation, prompt: "Prepared", repoPath: "",
      },
    });
  };
  controlled.page.mockImplementation(createPage);
  return { fixture, card, task, prepare, action, createPage };
}

async function verifiedPageFixture(label: string) {
  const { fixture, card, task, prepare, action } = await prepareFixture(label);
  const prepared = await prepare();
  const currentAction = await action();
  const targetUrl = currentAction.targetUrl ?? `https://${fixture.siteId}.fixture.invalid/verified-page`;
  await db.task.update({
    where: { id: task.id },
    data: { plan: { kind: "implementation", action: "Implement accepted fixture work.", agentTaskId: prepared.id } },
  });
  await db.agentTask.update({
    where: { id: prepared.id },
    data: { kind: "wix_page", status: "PUBLISHED", publishedUrl: targetUrl },
  });
  await db.researchAction.update({
    where: { id: currentAction.id },
    data: { status: "VERIFIED", targetUrl },
  });
  return { fixture, card, task, prepared, action: currentAction, targetUrl };
}

/**
 * Keep reportOpportunityWork's transaction real, wrapping only the interactive
 * transaction client to inject a deterministic failure at the selected write.
 */
function transactionWithInjectedFailure(
  fail: (tx: unknown) => unknown,
): typeof db {
  return {
    ...db,
    $transaction: ((callback: (tx: unknown) => Promise<unknown>, options: unknown) =>
      db.$transaction(
        (tx) => callback(fail(tx)),
        options as never,
      )) as typeof db.$transaction,
  } as typeof db;
}

integrationDescribe("opportunity work PostgreSQL transaction and site scope", () => {
  beforeAll(async () => {
    const identity = await db.$queryRaw<Array<{ db: string; user: string }>>`
      select current_database() as db, current_user as "user"
    `;
    expect(identity).toEqual([{ db: "mi_cycle", user: "postgres" }]);
  });

  afterEach(async () => {
    for (const fixture of fixtures) {
      await db.workspace.deleteMany({ where: { id: fixture.workspaceId } });
      fixtures.delete(fixture);
    }
    controlled.createAgentTaskForAction.mockReset();
    controlled.page.mockReset();
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it("reports only an active site's card, with replay and collision semantics isolated by site", async () => {
    const fixture = await createFixture("scope-replay");
    const active = await createCard(fixture, fixture.siteId, "active");
    const sibling = await createCard(fixture, fixture.siblingSiteId, "sibling");
    const unassigned = await createCard(fixture, null, "unassigned");
    const retired = await createCard(fixture, fixture.retiredSiteId, "retired");
    const key = `exec:${randomUUID()}`;

    const first = await reportOpportunityWork(db, fixture.projectId, report(fixture.siteId, active.id, key));
    expect(first).toMatchObject({ opportunityId: active.id, status: "delivered", executionId: key });
    const replay = await reportOpportunityWork(db, fixture.projectId, {
      ...report(fixture.siteId, active.id, key),
      note: "Changed note must not overwrite the first report.",
    });
    expect(replay).toMatchObject({ executionId: first.executionId, recorded: { note: "Completed the isolated fixture work." } });
    await expect(reportOpportunityWork(db, fixture.projectId, report(fixture.siblingSiteId, active.id, key)))
      .rejects.toMatchObject({ status: 404 });
    await expect(reportOpportunityWork(db, fixture.projectId, report(fixture.siteId, sibling.id, key)))
      .rejects.toMatchObject({ status: 404 });
    await expect(reportOpportunityWork(db, fixture.projectId, report(fixture.siteId, unassigned.id, key)))
      .rejects.toMatchObject({ status: 404 });
    await expect(reportOpportunityWork(db, fixture.projectId, report(fixture.siteId, retired.id, key)))
      .rejects.toMatchObject({ status: 404 });

    const collisionCard = await createCard(fixture, fixture.siteId, "collision");
    await expect(reportOpportunityWork(db, fixture.projectId, report(fixture.siteId, collisionCard.id, key)))
      .rejects.toMatchObject({ status: 409 });
    expect(await db.opportunityExecution.findMany({ where: { projectId: fixture.projectId } })).toHaveLength(1);
    expect(await db.task.findMany({ where: { opportunityId: active.id } })).toHaveLength(1);
  });

  it("keeps baseline/task writes site-scoped when a sibling reports its own card", async () => {
    const fixture = await createFixture("baseline-isolation");
    const active = await createCard(fixture, fixture.siteId, "baseline-active");
    const sibling = await createCard(fixture, fixture.siblingSiteId, "baseline-sibling");

    await reportOpportunityWork(db, fixture.projectId, report(fixture.siteId, active.id, `active:${randomUUID()}`));
    await reportOpportunityWork(db, fixture.projectId, report(fixture.siblingSiteId, sibling.id, `sibling:${randomUUID()}`));

    const tasks = await db.task.findMany({
      where: { opportunityId: { in: [active.id, sibling.id] } },
      include: { baselines: true, opportunity: { select: { siteId: true } } },
      orderBy: { opportunityId: "asc" },
    });
    expect(tasks).toHaveLength(2);
    expect(tasks.every((task) => task.baselines.length === 1)).toBe(true);
    expect(new Set(tasks.map((task) => task.opportunity.siteId))).toEqual(new Set([fixture.siteId, fixture.siblingSiteId]));
    expect(await db.opportunityExecution.count({ where: { siteId: fixture.siteId } })).toBe(1);
    expect(await db.opportunityExecution.count({ where: { siteId: fixture.siblingSiteId } })).toBe(1);
  });

  it("rolls back initiative acceptance and earlier card/task writes when a later card write fails", async () => {
    const fixture = await createFixture("initiative-rollback");
    const initiative = await createInitiative(fixture, "rollback");
    const first = await createCard(fixture, fixture.siteId, "rollback-first", "accepted", initiative.id);
    const second = await createCard(fixture, fixture.siteId, "rollback-second", "accepted", initiative.id);
    const priorTask = await db.task.create({
      data: { opportunityId: first.id, title: "Prior fixture task", assignedTo: "fixture-owner", status: "in_progress" },
    });
    const beforeFirst = await db.opportunity.findUniqueOrThrow({ where: { id: first.id } });
    const beforeSecond = await db.opportunity.findUniqueOrThrow({ where: { id: second.id } });
    let creates = 0;
    const wrapped = transactionWithInjectedFailure((tx) => new Proxy(tx as object, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (property !== "opportunityExecution") return value;
        return new Proxy(value as object, {
          get(delegate, method, delegateReceiver) {
            const action = Reflect.get(delegate, method, delegateReceiver);
            if (method !== "create") return action;
            return (...args: unknown[]) => {
              creates += 1;
              if (creates === 2) throw new Error("forced later initiative execution write failure");
              return (action as (...values: unknown[]) => unknown)(...args);
            };
          },
        });
      },
    }));

    await expect(reportOpportunityWork(wrapped, fixture.projectId, report(
      fixture.siteId, initiative.id, `rollback:${randomUUID()}`,
    ))).rejects.toThrow("forced later initiative execution write failure");
    expect(creates).toBe(2);
    expect(await db.monthlyInitiative.findUniqueOrThrow({ where: { id: initiative.id } }))
      .toMatchObject({ decision: "pending", decidedBy: null, decidedAt: null });
    expect(await db.opportunityExecution.count({ where: { projectId: fixture.projectId } })).toBe(0);
    expect(await db.task.count({ where: { opportunityId: { in: [first.id, second.id] } } })).toBe(1);
    expect(await db.task.findUniqueOrThrow({ where: { id: priorTask.id } }))
      .toMatchObject({ status: "in_progress", assignedTo: "fixture-owner" });
    expect(await db.opportunity.findUniqueOrThrow({ where: { id: first.id } }))
      .toMatchObject({ status: beforeFirst.status, decidedBy: beforeFirst.decidedBy });
    expect(await db.opportunity.findUniqueOrThrow({ where: { id: second.id } }))
      .toMatchObject({ status: beforeSecond.status, decidedBy: beforeSecond.decidedBy });
  });

  it("rejects a stale card guard without changing prior decisions, tasks or executions", async () => {
    const fixture = await createFixture("stale-card");
    const initiative = await createInitiative(fixture, "stale");
    const first = await createCard(fixture, fixture.siteId, "stale-first", "accepted", initiative.id);
    const second = await createCard(fixture, fixture.siteId, "stale-second", "accepted", initiative.id);
    await db.opportunity.update({
      where: { id: first.id },
      data: { decidedBy: "fixture-prior-owner", decidedAt: new Date("2026-12-02T00:00:00.000Z") },
    });
    const priorFirst = await db.opportunity.findUniqueOrThrow({ where: { id: first.id } });
    const priorSecond = await db.opportunity.findUniqueOrThrow({ where: { id: second.id } });
    let updates = 0;
    const wrapped = transactionWithInjectedFailure((tx) => new Proxy(tx as object, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (property !== "opportunity") return value;
        return new Proxy(value as object, {
          get(delegate, method, delegateReceiver) {
            const action = Reflect.get(delegate, method, delegateReceiver);
            if (method !== "update") return action;
            return async (args: { where?: { id?: string; updatedAt?: Date } }) => {
              updates += 1;
              if (updates === 2 && args.where) {
                // Keep the guard's real Prisma update, but make its optimistic
                // timestamp stale so PostgreSQL returns a real zero-row update.
                args.where.updatedAt = new Date("2000-01-01T00:00:00.000Z");
              }
              return (action as (input: unknown) => unknown)(args);
            };
          },
        });
      },
    }));

    await expect(reportOpportunityWork(wrapped, fixture.projectId, report(
      fixture.siteId, initiative.id, `stale:${randomUUID()}`,
    ))).rejects.toMatchObject({ status: 409 });
    expect(await db.opportunityExecution.count({ where: { projectId: fixture.projectId } })).toBe(0);
    expect(await db.task.count({ where: { opportunityId: { in: [first.id, second.id] } } })).toBe(0);
    expect(await db.monthlyInitiative.findUniqueOrThrow({ where: { id: initiative.id } }))
      .toMatchObject({ decision: "pending", decidedBy: null, decidedAt: null });
    expect(await db.opportunity.findUniqueOrThrow({ where: { id: first.id } }))
      .toMatchObject({ decidedBy: priorFirst.decidedBy, decidedAt: priorFirst.decidedAt, status: priorFirst.status });
    expect(await db.opportunity.findUniqueOrThrow({ where: { id: second.id } }))
      .toMatchObject({ decidedBy: priorSecond.decidedBy, status: priorSecond.status });
  });

  it("rejects preparing sibling, unassigned and retired opportunity cards", async () => {
    const fixture = await createFixture("prepare-scope");
    stubAgentTaskCreator();
    const active = await createCard(fixture, fixture.siteId, "prepare-active");
    const sibling = await createCard(fixture, fixture.siblingSiteId, "prepare-sibling");
    const unassigned = await createCard(fixture, null, "prepare-unassigned");
    const retired = await createCard(fixture, fixture.retiredSiteId, "prepare-retired");
    await Promise.all([active, sibling, unassigned, retired].map((card) => createFunnelTask(card.id)));

    await expect(prepareOpportunityWithAgent(sibling.id, fixture.siteId)).rejects.toMatchObject({ status: 404 });
    await expect(prepareOpportunityWithAgent(unassigned.id, fixture.siteId)).rejects.toMatchObject({ status: 404 });
    await expect(prepareOpportunityWithAgent(retired.id, fixture.retiredSiteId)).rejects.toMatchObject({ status: 404 });
    expect(controlled.createAgentTaskForAction).not.toHaveBeenCalled();
    expect(await db.researchAction.count({ where: { projectId: fixture.projectId } })).toBe(0);
  });

  it("uses the accepted implementation snapshot and reuses its linked task idempotently", async () => {
    const fixture = await createFixture("prepare-snapshot");
    stubAgentTaskCreator();
    const accepted = {
      kind: "implementation",
      action: "Use the accepted wording and target.",
      target: { url: `https://${fixture.siteId}.fixture.invalid/guides/accepted`, newAsset: false },
    };
    const card = await createCard(fixture, fixture.siteId, "prepare-snapshot", "accepted", undefined, {
      kind: "implementation",
      action: "A later assessment changed this wording.",
      target: { url: `https://${fixture.siteId}.fixture.invalid/changed`, newAsset: false },
    });
    const funnelTask = await createFunnelTask(card.id, accepted);
    await db.opportunity.update({
      where: { id: card.id },
      data: {
        recommendationDecision: {
          kind: "implementation",
          action: "A later assessment changed this wording.",
          target: { url: `https://${fixture.siteId}.fixture.invalid/changed`, newAsset: false },
        },
      },
    });

    const prepared = await prepareOpportunityWithAgent(card.id, fixture.siteId);
    const action = await db.researchAction.findFirstOrThrow({ where: { siteId: fixture.siteId, dedupeKey: `opportunity:${card.id}` } });
    expect(action).toMatchObject({
      recommendation: "Use the accepted wording and target.",
      targetUrl: `https://${fixture.siteId}.fixture.invalid/guides/accepted`,
      evidence: { recommendationDecision: accepted },
    });
    expect(prepared).toMatchObject({ id: expect.any(String), kind: "component", route: null });
    expect(controlled.createAgentTaskForAction).toHaveBeenCalledTimes(1);
    const replay = await prepareOpportunityWithAgent(card.id, fixture.siteId);
    expect(replay).toEqual(prepared);
    expect(controlled.createAgentTaskForAction).toHaveBeenCalledTimes(1);
    expect(await db.task.findUniqueOrThrow({ where: { id: funnelTask.id } }))
      .toMatchObject({ status: "in_progress", plan: { kind: "implementation", agentTaskId: prepared.id } });
  });

  it("uses the accepted canonical update_page target rather than a later recommendation", async () => {
    const fixture = await createFixture("canonical-update-target");
    stubAgentTaskCreator();
    const acceptedUrl = `https://${fixture.siteId}.fixture.invalid/guides/accepted-canonical`;
    const laterUrl = `https://${fixture.siteId}.fixture.invalid/guides/later-recommendation`;
    const card = await createCard(fixture, fixture.siteId, "canonical-update-target", "accepted", undefined, {
      intervention: "update_page",
      change: "Later recommendation text.",
      targets: [{ pageUrl: laterUrl, role: "update" }],
    });
    await createFunnelTask(card.id, {
      kind: "implementation",
      intervention: "update_page",
      change: "The owner accepted a different page update.",
      targets: [{ pageUrl: acceptedUrl, role: "update" }],
    });

    const prepared = await prepareOpportunityWithAgent(card.id, fixture.siteId);
    const action = await db.researchAction.findFirstOrThrow({
      where: { siteId: fixture.siteId, dedupeKey: `opportunity:${card.id}` },
    });
    expect(action).toMatchObject({
      recommendation: "The owner accepted a different page update.",
      targetUrl: acceptedUrl,
      kind: "improve_page",
    });
    expect(prepared).toMatchObject({ kind: "component", route: null });
    expect(controlled.createAgentTaskForAction).toHaveBeenCalledWith(
      action.id,
      expect.any(String),
      { lane: "component", route: null, expectedRevision: action.revision },
    );
  });

  it("prepares a canonical create_asset target, not its link_from page", async () => {
    const fixture = await createFixture("canonical-create-asset");
    stubAgentTaskCreator();
    const sourceUrl = `https://${fixture.siteId}.fixture.invalid/guides/source-page`;
    const assetUrl = `https://${fixture.siteId}.fixture.invalid/guides/new-asset`;
    const card = await createCard(fixture, fixture.siteId, "canonical-create-asset", "accepted", undefined, {
      intervention: "update_page",
      change: "A later recommendation points back to the source.",
      targets: [{ pageUrl: sourceUrl, role: "update" }],
    });
    await createFunnelTask(card.id, {
      kind: "implementation",
      intervention: "create_asset",
      change: "Create the accepted new asset and link it from the existing guide.",
      targets: [
        { pageUrl: sourceUrl, role: "link_from" },
        { pageUrl: assetUrl, role: "new_asset" },
      ],
    });

    const prepared = await prepareOpportunityWithAgent(card.id, fixture.siteId);
    const action = await db.researchAction.findFirstOrThrow({
      where: { siteId: fixture.siteId, dedupeKey: `opportunity:${card.id}` },
    });
    const domain = (await db.site.findUniqueOrThrow({ where: { id: fixture.siteId } })).domain;
    expect(action).toMatchObject({
      targetUrl: `https://${domain}/guides/new-asset`,
      recommendation: "Create the accepted new asset and link it from the existing guide.",
    });
    expect(action.targetUrl).not.toBe(sourceUrl);
    expect(prepared).toMatchObject({ kind: "page", route: "/guides/new-asset" });
    expect(controlled.createAgentTaskForAction).toHaveBeenCalledWith(
      action.id,
      expect.any(String),
      { lane: "page", route: "/guides/new-asset", expectedRevision: action.revision },
    );
  });

  it("claims before drafting and prevents a concurrent request from starting a second draft", async () => {
    const { prepare, action, createPage } = await prepareFixture("concurrent");
    controlled.page.mockImplementationOnce(async (args) => {
      await expect(prepare()).rejects.toMatchObject({ status: 409 });
      return createPage(args);
    });
    const prepared = await prepare();
    expect(await prepare()).toEqual(prepared);
    expect(controlled.page).toHaveBeenCalledTimes(1);
    expect(await action()).toMatchObject({ localPreparationUntil: null, preparationRequestId: null });
  });

  it("releases a failed claim, recovers an expired lease and keeps the accepted action state", async () => {
    const { prepare, action } = await prepareFixture("recover");
    controlled.page.mockRejectedValueOnce(new Error("fixture dispatch failed"));
    await expect(prepare()).rejects.toThrow("fixture dispatch failed");
    const original = await action();
    expect(original.localPreparationUntil).toBeNull();
    await db.researchAction.update({
      where: { id: original.id },
      data: { localPreparationUntil: new Date(0), status: "DRAFT_READY", priority: 17 },
    });
    await prepare();
    expect(await action()).toMatchObject({
      id: original.id, revision: original.revision, status: "DRAFT_READY", priority: 17,
      evidence: original.evidence, localPreparationUntil: null,
    });
    expect(controlled.page).toHaveBeenCalledTimes(2);
  });

  it("never takes a connector request, even an old one whose opaque key starts with local:", async () => {
    const { prepare, action } = await prepareFixture("connector");
    controlled.page.mockRejectedValueOnce(new Error("fixture failure"));
    await expect(prepare()).rejects.toThrow("fixture failure");
    const { id } = await action();
    const preparationRequestId = `local:${randomUUID()}`;
    await db.researchAction.update({ where: { id }, data: { preparationRequestId, updatedAt: new Date(0) } });
    await expect(prepare()).rejects.toMatchObject({ status: 409 });
    expect(await action()).toMatchObject({ preparationRequestId, localPreparationUntil: null });
    expect(controlled.page).toHaveBeenCalledTimes(1);
  });

  it("does not release a successor's claim or replace an accepted brief on retry", async () => {
    const { prepare, action, task } = await prepareFixture("brief");
    const successor = new Date(Date.now() + 2 * 3600_000);
    controlled.page.mockImplementationOnce(async ({ actionId }) => {
      await db.researchAction.update({ where: { id: actionId }, data: { localPreparationUntil: successor } });
      throw new Error("superseded");
    });
    await expect(prepare()).rejects.toThrow("superseded");
    const original = await action();
    expect(original.localPreparationUntil).toEqual(successor);
    await db.task.update({ where: { id: task.id }, data: { plan: { kind: "implementation", action: "Different work" } } });
    await expect(prepare()).rejects.toThrow("different accepted brief");
    expect(await action()).toEqual(original);
    expect(controlled.page).toHaveBeenCalledTimes(1);
  });

  it.each(["FAILED", "CANCELLED"] as const)("requires explicit review for a %s task before and after linking", async (status) => {
    const { prepare, task, createPage } = await prepareFixture(`retry-${status}`);
    controlled.page.mockImplementationOnce(async (args) => {
      const previous = await createPage(args);
      return db.agentTask.update({ where: { id: previous.id }, data: { status } });
    });
    await expect(prepare()).rejects.toThrow(/cannot be reused/);
    await expect(prepare()).rejects.toThrow(/cannot be reused/);
    expect(await db.task.findUniqueOrThrow({ where: { id: task.id } })).toEqual(task);
    const previous = await controlled.page.mock.results[0].value;
    await db.agentTask.update({ where: { id: previous.id }, data: { status: "READY" } });
    await expect(prepare()).resolves.toMatchObject({ id: previous.id, status: "READY" });
    await db.agentTask.update({ where: { id: previous.id }, data: { status } });
    await expect(prepare()).rejects.toThrow(/cannot be reused/);
    expect(controlled.page).toHaveBeenCalledTimes(1);
  });

  it("does not link work if a same-domain site takes over execution during dispatch", async () => {
    const { prepare, task, createPage, fixture } = await prepareFixture("transfer");
    controlled.page.mockImplementationOnce(async (args) => {
      const prepared = await createPage(args);
      const { domain } = await db.site.findUniqueOrThrow({ where: { id: fixture.siteId } });
      await db.site.update({ where: { id: fixture.siblingSiteId }, data: { domain: `www.${domain}` } });
      await db.connectorBinding.create({
        data: { siteId: fixture.siblingSiteId, projectId: fixture.projectId, executor: "other" },
      });
      return prepared;
    });
    await expect(prepare()).rejects.toMatchObject({ status: 409 });
    expect(await db.task.findUniqueOrThrow({ where: { id: task.id } })).toEqual(task);
  });

  it("keeps the accepted task unlinked if the action revision changes during dispatch", async () => {
    const { prepare, task, createPage } = await prepareFixture("revision");
    controlled.page.mockImplementationOnce(async (args) => {
      const prepared = await createPage(args);
      await db.researchAction.update({ where: { id: args.actionId }, data: { revision: { increment: 1 }, localPreparationUntil: null } });
      return prepared;
    });
    await expect(prepare()).rejects.toMatchObject({ status: 409 });
    expect(await db.task.findUniqueOrThrow({ where: { id: task.id } })).toEqual(task);
  });

  it("rejects an investigation plan even when it carries a valid linked agent task", async () => {
    const fixture = await createFixture("linked-investigation");
    stubAgentTaskCreator();
    const card = await createCard(fixture, fixture.siteId, "linked-investigation");
    const funnelTask = await createFunnelTask(card.id, {
      kind: "implementation",
      action: "Create the first valid linked task.",
    });
    const prepared = await prepareOpportunityWithAgent(card.id, fixture.siteId);
    await db.task.update({
      where: { id: funnelTask.id },
      data: { plan: { kind: "investigation", agentTaskId: prepared.id } },
    });

    await expect(prepareOpportunityWithAgent(card.id, fixture.siteId)).rejects.toMatchObject({ status: 409 });
    expect(controlled.createAgentTaskForAction).toHaveBeenCalledTimes(1);
  });

  it("rejects linked tasks whose action identity or revision no longer matches", async () => {
    const fixture = await createFixture("prepare-invalid-link");
    stubAgentTaskCreator();
    const first = await createCard(fixture, fixture.siteId, "prepare-wrong-link-a");
    const wrong = await createCard(fixture, fixture.siteId, "prepare-wrong-link-b");
    const stale = await createCard(fixture, fixture.siteId, "prepare-stale-link");
    const firstTask = await createFunnelTask(first.id);
    const wrongFunnelTask = await createFunnelTask(wrong.id);
    const staleFunnelTask = await createFunnelTask(stale.id);
    const wrongPrepared = await prepareOpportunityWithAgent(wrong.id, fixture.siteId);
    await db.task.update({
      where: { id: firstTask.id },
      data: { plan: { kind: "implementation", agentTaskId: wrongPrepared.id } },
    });
    await expect(prepareOpportunityWithAgent(first.id, fixture.siteId)).rejects.toMatchObject({ status: 409 });

    const stalePrepared = await prepareOpportunityWithAgent(stale.id, fixture.siteId);
    const staleAgent = await db.agentTask.findUniqueOrThrow({ where: { id: stalePrepared.id } });
    await db.researchAction.update({
      where: { id: staleAgent.actionId! },
      data: { revision: { increment: 1 } },
    });
    await db.task.update({
      where: { id: staleFunnelTask.id },
      data: { plan: { kind: "implementation", agentTaskId: stalePrepared.id } },
    });
    await expect(prepareOpportunityWithAgent(stale.id, fixture.siteId)).rejects.toMatchObject({ status: 409 });
    expect(await db.task.findUniqueOrThrow({ where: { id: wrongFunnelTask.id } }))
      .toMatchObject({ status: "in_progress" });
  });

  it("uses persisted accepted initiative identity and rejects pending initiatives", async () => {
    const fixture = await createFixture("prepare-initiative");
    stubAgentTaskCreator();
    const accepted = await createInitiative(fixture, "accepted-identity");
    await db.monthlyInitiative.update({
      where: { id: accepted.id },
      data: { decision: "accepted", title: "Persisted initiative title", outcome: "Persisted initiative outcome", pages: ["/guides/persisted"] },
    });
    const prepared = await prepareInitiativeWithAgent({
      siteId: fixture.siteId,
      projectId: fixture.projectId,
      initiative: {
        id: accepted.id,
        title: "Caller supplied title",
        outcome: "Caller supplied outcome",
        pages: ["/caller-page"],
        doneWhen: "Caller done condition",
        successMeasure: "Caller metric",
        reviewDate: new Date("2030-01-01T00:00:00.000Z"),
        size: "large",
      },
    });
    const action = await db.researchAction.findFirstOrThrow({
      where: { siteId: fixture.siteId, dedupeKey: `monthly-initiative:${accepted.id}` },
    });
    expect(action).toMatchObject({
      title: "Persisted initiative title",
      recommendation: "Persisted initiative outcome",
      targetUrl: `https://${(await db.site.findUniqueOrThrow({ where: { id: fixture.siteId } })).domain}/guides/persisted`,
      evidence: { initiativeId: accepted.id, initiativeTitle: "Persisted initiative title", outcome: "Persisted initiative outcome" },
    });
    expect(prepared).toMatchObject({ id: expect.any(String), route: "/guides/persisted" });
    const replay = await prepareInitiativeWithAgent({
      siteId: fixture.siteId,
      projectId: fixture.projectId,
      initiative: { id: accepted.id, title: "different", outcome: "different", pages: [], doneWhen: "", successMeasure: "", reviewDate: new Date(), size: "small" },
    });
    expect(replay).toEqual(prepared);

    const pending = await createInitiative(fixture, "pending");
    await expect(prepareInitiativeWithAgent({
      siteId: fixture.siteId,
      projectId: fixture.projectId,
      initiative: { id: pending.id, title: "Pending", outcome: "Pending", pages: [], doneWhen: "", successMeasure: "", reviewDate: new Date(), size: "small" },
    })).rejects.toMatchObject({ status: 404 });
  });

  it("marks only the owning opportunity task delivered after verified page publication and safely replays", async () => {
    const { fixture, card: active, task: activeTask, prepared } = await verifiedPageFixture("mark-delivered");
    const sibling = await createCard(fixture, fixture.siblingSiteId, "mark-sibling");
    const siblingTask = await createFunnelTask(sibling.id, { kind: "implementation", agentTaskId: prepared.id }, "in_progress");

    await markOpportunityTaskDelivered(prepared.id, "fixture-reviewer");
    await markOpportunityTaskDelivered(prepared.id, "fixture-reviewer");
    expect(await db.task.findUniqueOrThrow({ where: { id: activeTask.id } }))
      .toMatchObject({ status: "delivered", humanConfirmedBy: "fixture-reviewer" });
    expect(await db.opportunity.findUniqueOrThrow({ where: { id: active.id } })).toMatchObject({ status: "delivered" });
    expect(await db.task.findUniqueOrThrow({ where: { id: siblingTask.id } }))
      .toMatchObject({ status: "in_progress", plan: { agentTaskId: prepared.id }, humanConfirmedBy: null });
    expect(await db.opportunity.findUniqueOrThrow({ where: { id: sibling.id } })).toMatchObject({ status: "accepted" });
  });

  it("does not close the funnel before page publication is fully verified", async () => {
    const { task, prepared } = await verifiedPageFixture("premature-close");
    await db.agentTask.update({
      where: { id: prepared.id },
      data: { status: "AWAITING_REVIEW", publishedUrl: null },
    });
    await markOpportunityTaskDelivered(prepared.id, "fixture-reviewer");
    expect(await db.task.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({ status: "in_progress" });
  });

  it("does not close the funnel when the published URL differs from the verified action target", async () => {
    const { task, prepared } = await verifiedPageFixture("url-mismatch");
    await db.agentTask.update({
      where: { id: prepared.id },
      data: { publishedUrl: "https://different.fixture.invalid/page" },
    });
    await markOpportunityTaskDelivered(prepared.id, "fixture-reviewer");
    expect(await db.task.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({ status: "in_progress" });
  });

  it("does not close the funnel without a nonempty owner confirmation", async () => {
    const { task, prepared } = await verifiedPageFixture("no-owner");
    await markOpportunityTaskDelivered(prepared.id, null);
    expect(await db.task.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({ status: "in_progress" });
  });

  it("does not close a different funnel task whose identity is not recorded on the action", async () => {
    const { card, task, prepared, action } = await verifiedPageFixture("task-identity");
    const otherTask = await createFunnelTask(card.id, { kind: "implementation", agentTaskId: prepared.id }, "in_progress");
    await db.researchAction.update({
      where: { id: action.id },
      data: { evidence: { funnelTaskId: `not-${otherTask.id}` } },
    });
    await markOpportunityTaskDelivered(prepared.id, "fixture-reviewer");
    expect(await db.task.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({ status: "in_progress" });
    expect(await db.task.findUniqueOrThrow({ where: { id: otherTask.id } })).toMatchObject({ status: "in_progress" });
  });

  it("does not close the funnel after same-domain external execution takes over", async () => {
    const { fixture, task, prepared } = await verifiedPageFixture("takeover-close");
    const { domain } = await db.site.findUniqueOrThrow({ where: { id: fixture.siteId } });
    await db.site.update({ where: { id: fixture.siblingSiteId }, data: { domain: `www.${domain}` } });
    await db.connectorBinding.create({
      data: { siteId: fixture.siblingSiteId, projectId: fixture.projectId, executor: "other" },
    });
    await markOpportunityTaskDelivered(prepared.id, "fixture-reviewer");
    expect(await db.task.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({ status: "in_progress" });
  });
});
