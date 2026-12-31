import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { JobKind } from "@prisma/client";
import { db } from "@/lib/db";
import { reapStaleResearchRuns } from "@/lib/research/recovery";
import { postgresIntegrationOptedIn } from "./helpers/postgres-test-guard";

const enabled = postgresIntegrationOptedIn("RUN_MONTHLY_CYCLE_POSTGRES_TESTS");
const integrationDescribe = enabled ? describe : describe.skip;
const ownedWorkspaces = new Set<string>();

integrationDescribe("scheduled bundle recovery PostgreSQL predicate", () => {
  beforeAll(async () => {
    const identity = await db.$queryRaw<Array<{ db: string; user: string }>>`
      select current_database() as db, current_user as "user"
    `;
    expect(identity).toEqual([{ db: "mi_cycle", user: "postgres" }]);
  });

  afterEach(async () => {
    for (const id of ownedWorkspaces) {
      await db.workspace.deleteMany({ where: { id } });
      ownedWorkspaces.delete(id);
    }
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it("fails terminal and missing-job runs, but preserves live runs and their data", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const workspace = await db.workspace.create({
      data: { externalOrganizationId: `recovery:${suffix}`, name: `Recovery ${suffix}` },
      select: { id: true },
    });
    ownedWorkspaces.add(workspace.id);
    const project = await db.project.create({
      data: {
        workspaceId: workspace.id,
        externalProjectId: `recovery:${suffix}`,
        name: `Recovery ${suffix}`,
        researchBudgetTimeZone: "UTC",
      },
      select: { id: true },
    });
    const domain = `recovery-${suffix}.fixture.invalid`;
    const site = await db.site.create({
      data: { projectId: project.id, domain },
      select: { id: true },
    });

    const now = new Date();
    const cases = [
      { month: "2026-10", jobStatus: "FAILED" as const, shouldFail: true },
      { month: "2026-11", jobStatus: null, shouldFail: true },
      { month: "2026-12", jobStatus: "RUNNING" as const, shouldFail: false },
    ];
    const originalBriefs = new Map<string, object>();
    const runIds = new Map<string, string>();
    for (const scenario of cases) {
      const idempotencyKey = `monthly:${site.id}:${scenario.month}:bundle`;
      const brief = {
        month: scenario.month,
        domain,
        attemptToken: randomUUID(),
        approvalReference: `scheduled:site-cycle:${scenario.month}`,
        idempotencyKey,
      };
      originalBriefs.set(scenario.month, brief);
      const run = await db.researchRun.create({
        data: {
          siteId: site.id,
          projectId: project.id,
          kind: "SEO",
          status: "RUNNING",
          title: `Scheduled bundle ${scenario.month}`,
          brief,
          promptVersion: "monthly-bundle-v1",
          idempotencyKey,
          startedAt: new Date("2026-01-01T00:00:00.000Z"),
          sourceCount: 7,
          findingCount: 5,
          actionCount: 3,
          costMicros: 1234,
        },
        select: { id: true },
      });
      runIds.set(scenario.month, run.id);
      if (scenario.jobStatus) {
        await db.job.create({
          data: {
            siteId: site.id,
            projectId: project.id,
            kind: JobKind.BUNDLE,
            status: scenario.jobStatus,
            idempotencyKey: `cycle:${scenario.month}:bundle`,
            attempts: 2,
            payload: {
              month: scenario.month,
              domain,
              approval: `scheduled:site-cycle:${scenario.month}`,
            },
          },
        });
      }
    }

    const result = await reapStaleResearchRuns(db, { now, runningGraceMs: 0 });
    expect(result.failed).toBe(2);

    for (const scenario of cases) {
      const run = await db.researchRun.findUniqueOrThrow({
        where: { id: runIds.get(scenario.month)! },
        select: {
          status: true,
          errorCode: true,
          brief: true,
          sourceCount: true,
          findingCount: true,
          actionCount: true,
          costMicros: true,
        },
      });
      expect(run.status).toBe(scenario.shouldFail ? "FAILED" : "RUNNING");
      expect(run.brief).toEqual(originalBriefs.get(scenario.month));
      expect(run).toMatchObject({
        sourceCount: 7,
        findingCount: 5,
        actionCount: 3,
        costMicros: 1234,
      });
      expect(run.errorCode).toBe(
        scenario.jobStatus === "FAILED" ? "JOB_FAILED" : scenario.shouldFail ? "WORKER_LOST" : null,
      );
    }
  });
});
