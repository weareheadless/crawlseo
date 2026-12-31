import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const controlled = vi.hoisted(() => ({
  probeStatus: 404,
  delivery: vi.fn(),
  placement: vi.fn(),
  publish: vi.fn(),
  navigation: vi.fn(),
  readEmbed: vi.fn(async () => ({ embed: { htmlSha256: "a".repeat(64) } })),
}));

vi.mock("@/lib/bridge/client", () => ({ readBridgeEmbed: controlled.readEmbed }));
vi.mock("@/lib/delivery/wix-page", () => ({
  probeWixRoute: vi.fn(async () => controlled.probeStatus),
}));
vi.mock("@/lib/delivery/wix-early-packet", () => ({
  deliverWixPageComponent: controlled.delivery,
  checkComponentPlacement: controlled.placement,
  publishDeliveredPages: controlled.publish,
}));
vi.mock("@/lib/delivery/page-seo", () => ({
  preparePageSeo: vi.fn(async () => ({
    result: { status: "updated", route: "/fixture-page", pageId: "fixture-page" },
    wrote: true,
    liveMatched: false,
  })),
  verifyPageSeo: vi.fn(async () => ({ status: "updated", route: "/fixture-page", pageId: "fixture-page" })),
}));
vi.mock("@/lib/delivery/wix-navigation", () => ({
  applyNavigationEdit: controlled.navigation,
}));
vi.mock("@/lib/agent-tasks/code-sync", () => ({
  commitAndPushFiles: vi.fn(async () => ({ status: "pushed", files: ["component.js"], commitSha: "sha" })),
}));

import { JobKind } from "@prisma/client";
import { db } from "@/lib/db";
import { pageReview } from "@/lib/agent-tasks/wix-page-review";
import { markerFor } from "@/lib/agent-tasks/wix-page-prompt";
import { approveAndDeliverWixPage, resumeWixPageDelivery } from "@/lib/agent-tasks/wix-page";
import { postgresIntegrationOptedIn } from "./helpers/postgres-test-guard";

const enabled = postgresIntegrationOptedIn("RUN_MONTHLY_CYCLE_POSTGRES_TESTS");
const integrationDescribe = enabled ? describe : describe.skip;

type Fixture = { workspaceId: string; projectId: string; siteId: string; actionId: string; taskId: string };
const fixtures = new Set<Fixture>();

async function createFixture(label: string): Promise<Fixture> {
  const suffix = randomUUID().replaceAll("-", "");
  const workspace = await db.workspace.create({
    data: { externalOrganizationId: `wix-page-approval:${label}:${suffix}`, name: `Wix page ${label} ${suffix}` },
    select: { id: true },
  });
  const project = await db.project.create({
    data: { workspaceId: workspace.id, externalProjectId: `wix-page-approval:${suffix}`, name: `Wix page ${label}` },
    select: { id: true },
  });
  const site = await db.site.create({
    data: { projectId: project.id, domain: `${suffix}.fixture.invalid` },
    select: { id: true, domain: true },
  });
  const action = await db.researchAction.create({
    data: {
      siteId: site.id,
      projectId: project.id,
      source: "fixture",
      kind: "page",
      title: `Fixture page ${label}`,
      targetUrl: `https://${site.domain}/fixture-page`,
      recommendation: "Publish this isolated fixture page.",
      status: "APPROVED",
      approvedBy: "human-reviewer",
      approvedAt: new Date(),
      dedupeKey: `wix-page-approval:${suffix}`,
      revision: 1,
    },
    select: { id: true },
  });
  const task = await db.agentTask.create({
    data: {
      siteId: site.id,
      actionId: action.id,
      actionRevision: 1,
      kind: "wix_page",
      status: "AWAITING_REVIEW",
      title: `Fixture page ${label}`,
      goal: "Verify page delivery lifecycle.",
      prompt: "Fixture",
      repoPath: "",
      route: "/fixture-page",
    },
    select: { id: true },
  });
  await db.siteDeliveryConfig.create({
    data: { siteId: site.id, bridgeAlias: `fixture-${suffix}`, repoPath: `/fixture/${suffix}`, enabled: true },
  });
  await db.agentTaskArtifact.create({
    data: {
      taskId: task.id,
      kind: "page_html",
      content: `<section ${markerFor(task.id)}><h1>fixture-marker-${suffix}</h1><p>Reviewed page content.</p></section>`,
    },
  });
  const fixture = { workspaceId: workspace.id, projectId: project.id, siteId: site.id, actionId: action.id, taskId: task.id };
  fixtures.add(fixture);
  return fixture;
}

async function reviewVersion(taskId: string) {
  const task = await db.agentTask.findUniqueOrThrow({
    where: { id: taskId },
    include: {
      site: { select: { domain: true } },
      action: { select: { revision: true, status: true, targetUrl: true, projectId: true } },
      draft: { select: { updatedAt: true } },
      artifacts: {
        where: { OR: [{ kind: { startsWith: "page_html" } }, { kind: "navigation_edits" }] },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { kind: true, content: true },
      },
    },
  });
  const reviewed = await pageReview(task);
  return { taskUpdatedAt: task.updatedAt.toISOString(), pageDigest: reviewed.pageDigest };
}

async function park(fixture: Fixture) {
  controlled.probeStatus = 404;
  const version = await reviewVersion(fixture.taskId);
  const result = await approveAndDeliverWixPage(fixture.taskId, "human-reviewer", version);
  expect(result).toMatchObject({ status: "awaiting_target", route: "/fixture-page", httpStatus: 404 });
  const task = await db.agentTask.findUniqueOrThrow({ where: { id: fixture.taskId } });
  expect(task).toMatchObject({ status: "AWAITING_TARGET", pageApproval: { confirmedBy: "human-reviewer" } });
  return task.pageApproval as { claimId: string; confirmedBy: string };
}

integrationDescribe("Wix page approval and resume PostgreSQL integration", () => {
  beforeAll(async () => {
    const identity = await db.$queryRaw<Array<{ db: string; user: string }>>`
      select current_database() as db, current_user as "user"
    `;
    expect(identity).toEqual([{ db: "mi_cycle", user: "postgres" }]);
    controlled.delivery.mockResolvedValue({
      tag: "fixture-page-element",
      placement: "found",
      packets: [{ id: "component", readback: "match", htmlSha256: "a".repeat(64) }],
      sourcePath: "/fixture/component.js",
      packetKey: "fixture-packet-key",
    });
    controlled.placement.mockResolvedValue("found");
    controlled.publish.mockResolvedValue({
      status: "verified",
      attempts: 1,
      publishes: 1,
      pages: [{ url: "https://fixture.invalid/fixture-page", packet: true }],
    });
    controlled.navigation.mockResolvedValue({ status: "unchanged", packets: [] });
  });

  afterEach(async () => {
    for (const fixture of fixtures) {
      await db.workspace.deleteMany({ where: { id: fixture.workspaceId } });
      fixtures.delete(fixture);
    }
    vi.clearAllMocks();
    controlled.probeStatus = 404;
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it("parks a reviewed page on 404 with approval and a site-scoped WIX_DELIVERY job", async () => {
    const fixture = await createFixture("park");
    await park(fixture);
    const jobs = await db.job.findMany({
      where: { projectId: fixture.projectId, kind: JobKind.WIX_DELIVERY },
      select: { siteId: true, payload: true },
    });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ siteId: fixture.siteId, payload: { agentTaskId: fixture.taskId } });
    expect(controlled.delivery).not.toHaveBeenCalled();
  });

  it("rejects the wrong job site and a changed reviewed artifact without remote writes", async () => {
    const wrongSite = await createFixture("wrong-site");
    await park(wrongSite);
    controlled.probeStatus = 200;
    await expect(resumeWixPageDelivery(wrongSite.taskId, `${wrongSite.siteId}-wrong`)).rejects.toMatchObject({ status: 409 });

    const stale = await createFixture("stale-artifact");
    await park(stale);
    await db.agentTaskArtifact.create({
      data: { taskId: stale.taskId, kind: "page_html", content: "<main>different reviewed bytes</main>" },
    });
    await expect(resumeWixPageDelivery(stale.taskId, stale.siteId)).rejects.toMatchObject({ status: 409 });
    expect(controlled.delivery).not.toHaveBeenCalled();
    expect(controlled.publish).not.toHaveBeenCalled();
  });

  it("allows only one concurrent approval claim", async () => {
    const fixture = await createFixture("concurrent");
    controlled.probeStatus = 404;
    const version = await reviewVersion(fixture.taskId);
    const results = await Promise.allSettled([
      approveAndDeliverWixPage(fixture.taskId, "human-reviewer", version),
      approveAndDeliverWixPage(fixture.taskId, "human-reviewer", version),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(await db.agentTask.count({ where: { id: fixture.taskId, status: "AWAITING_TARGET" } })).toBe(1);
  });

  it("resumes to verified publication, retaining the original human approver", async () => {
    const fixture = await createFixture("publish");
    const approval = await park(fixture);
    controlled.probeStatus = 200;
    const result = await resumeWixPageDelivery(fixture.taskId, fixture.siteId, approval.claimId);
    expect(result).toMatchObject({ status: "published" });
    const task = await db.agentTask.findUniqueOrThrow({ where: { id: fixture.taskId } });
    expect(task).toMatchObject({
      status: "PUBLISHED",
      publishedUrl: `https://${(await db.site.findUniqueOrThrow({ where: { id: fixture.siteId } })).domain}/fixture-page`,
      pageApproval: { confirmedBy: "human-reviewer" },
    });
    const action = await db.researchAction.findUniqueOrThrow({ where: { id: fixture.actionId } });
    expect(action).toMatchObject({ status: "VERIFIED", approvedBy: "human-reviewer" });
    expect(controlled.delivery).toHaveBeenCalledTimes(1);
    expect(controlled.publish).toHaveBeenCalledTimes(1);
  });
});
