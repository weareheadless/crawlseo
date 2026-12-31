import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { JobKind } from "@prisma/client";
import { db } from "@/lib/db";
import { createResearchRun, ResearchServiceError } from "@/lib/research/service";
import { researchCadenceWindow } from "@/lib/research/schedule";
import type { CreateResearchRunInput } from "@/lib/research/types";
import { postgresIntegrationOptedIn } from "./helpers/postgres-test-guard";

const enabled = postgresIntegrationOptedIn("RUN_MONTHLY_CYCLE_POSTGRES_TESTS");
const integrationDescribe = enabled ? describe : describe.skip;

type Fixture = { workspaceId: string; projectId: string; siteId: string; domain: string };
const fixtures = new Set<Fixture>();
const input: CreateResearchRunInput = {
  title: "Disposable scheduled market research",
  kind: "MARKET" as const,
  trigger: "SCHEDULED" as const,
  topics: ["fixture topic"],
  audience: "fixture audience",
  language: "en",
  questions: [],
  recencyDays: 30,
  providers: ["reddit", "news"],
};

async function createFixture(): Promise<Fixture> {
  const suffix = randomUUID().replaceAll("-", "");
  const workspace = await db.workspace.create({
    data: { externalOrganizationId: `research-schedule:${suffix}`, name: `Research schedule ${suffix}` },
    select: { id: true },
  });
  const project = await db.project.create({
    data: {
      workspaceId: workspace.id,
      externalProjectId: `research-schedule:${suffix}`,
      name: `Research schedule ${suffix}`,
      researchBudgetTimeZone: "America/Los_Angeles",
    },
    select: { id: true },
  });
  const domain = `research-${suffix}.fixture.invalid`;
  const site = await db.site.create({
    data: { projectId: project.id, domain },
    select: { id: true },
  });
  await db.siteProfile.create({
    data: { siteId: site.id, projectId: project.id, topics: ["fixture topic"], audience: "fixture audience" },
  });
  await db.researchPolicy.create({
    data: { siteId: site.id, enabled: true, cadence: "monthly", monthlyBudget: 5 },
  });
  const fixture = { workspaceId: workspace.id, projectId: project.id, siteId: site.id, domain };
  fixtures.add(fixture);
  return fixture;
}

integrationDescribe("scheduled research PostgreSQL contract", () => {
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
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it("uses the current project-local window and reuses one queued run and job", async () => {
    const fixture = await createFixture();
    await db.researchPolicy.update({ where: { siteId: fixture.siteId }, data: { monthlyBudget: 1 } });
    const scheduleKey = researchCadenceWindow("monthly", new Date(), "America/Los_Angeles").key;
    const expectedSite = { projectId: fixture.projectId, domain: fixture.domain };

    const first = await createResearchRun(fixture.siteId, input, "schedule-integration", scheduleKey, expectedSite);
    const second = await createResearchRun(fixture.siteId, input, "schedule-integration", scheduleKey, expectedSite);

    expect(second.id).toBe(first.id);
    expect(first.projectId).toBe(fixture.projectId);
    expect(first.policyRevision).toBe(1);
    expect(await db.job.count({
      where: {
        siteId: fixture.siteId,
        projectId: fixture.projectId,
        kind: JobKind.RESEARCH_RUN,
        idempotencyKey: `research-run:${first.id}`,
      },
    })).toBe(1);
  });

  it("counts failed tasks, excludes derived runs and never queues over the monthly cap", async () => {
    const { siteId, projectId } = await createFixture();
    const scheduleKey = researchCadenceWindow("monthly", new Date(), "America/Los_Angeles").key;
    await db.researchPolicy.update({ where: { siteId }, data: { monthlyBudget: 1 } });
    await db.researchRun.create({
      data: { siteId, projectId, title: "Derived map", promptVersion: "topic-map-v1", kind: "SEO",
        status: "COMPLETED", brief: {}, requestedBy: "schedule-integration" },
    });
    const first = await createResearchRun(siteId, { ...input, trigger: "API" }, "schedule-integration");
    await db.researchRun.update({ where: { id: first.id }, data: { status: "FAILED" } });
    await expect(createResearchRun(siteId, input, "schedule-integration", scheduleKey)).rejects.toMatchObject({ status: 429 });
    expect(await db.researchRun.count({ where: { siteId, scheduleKey } })).toBe(0);
    expect(await db.job.count({ where: { siteId, kind: JobKind.RESEARCH_RUN } })).toBe(1);
  });

  it("rejects reuse after the policy revision changes", async () => {
    const fixture = await createFixture();
    const scheduleKey = researchCadenceWindow("monthly", new Date(), "America/Los_Angeles").key;
    const expectedSite = { projectId: fixture.projectId, domain: fixture.domain };
    await createResearchRun(fixture.siteId, input, "schedule-integration", scheduleKey, expectedSite);
    await db.researchPolicy.update({ where: { siteId: fixture.siteId }, data: { revision: { increment: 1 } } });

    await expect(createResearchRun(fixture.siteId, input, "schedule-integration", scheduleKey, expectedSite))
      .rejects.toBeInstanceOf(ResearchServiceError);
  });

  it.each([
    ["project", (fixture: Fixture) => ({ projectId: `${fixture.projectId}-wrong`, domain: fixture.domain })],
    ["domain", (fixture: Fixture) => ({ projectId: fixture.projectId, domain: `wrong-${fixture.domain}` })],
  ])("rejects a changed expected site %s", async (_label, expectedFor) => {
    const fixture = await createFixture();
    const scheduleKey = researchCadenceWindow("monthly", new Date(), "America/Los_Angeles").key;
    await expect(createResearchRun(
      fixture.siteId, input, "schedule-integration", scheduleKey, expectedFor(fixture),
    )).rejects.toBeInstanceOf(ResearchServiceError);
    expect(await db.researchRun.count({ where: { siteId: fixture.siteId } })).toBe(0);
  });

  it("rejects an inactive site", async () => {
    const fixture = await createFixture();
    const scheduleKey = researchCadenceWindow("monthly", new Date(), "America/Los_Angeles").key;
    await db.site.update({ where: { id: fixture.siteId }, data: { retiredAt: new Date() } });

    await expect(createResearchRun(
      fixture.siteId, input, "schedule-integration", scheduleKey,
      { projectId: fixture.projectId, domain: fixture.domain },
    )).rejects.toBeInstanceOf(ResearchServiceError);
    expect(await db.researchRun.count({ where: { siteId: fixture.siteId } })).toBe(0);
  });

  it("rejects a valid but out-of-window schedule key", async () => {
    const fixture = await createFixture();

    await expect(createResearchRun(
      fixture.siteId, input, "schedule-integration", "monthly:2000-01-01",
      { projectId: fixture.projectId, domain: fixture.domain },
    )).rejects.toBeInstanceOf(ResearchServiceError);
    expect(await db.researchRun.count({ where: { siteId: fixture.siteId } })).toBe(0);
  });
});
