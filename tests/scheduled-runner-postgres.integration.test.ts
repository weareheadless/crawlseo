import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  queries: [] as string[],
  chatJson: vi.fn(),
}));

vi.mock("@/lib/research/providers/google-news-rss", () => ({
  fetchGoogleNewsRssSearch: vi.fn(async ({ query }: { query: string }) => {
    fixture.queries.push(query);
    return [{
      provider: "google_news_rss",
      url: "https://news.fixture.invalid/story",
      title: "Fixture market observation",
      publishedAt: new Date(Date.now() - 60_000).toISOString(),
      excerpt: "A current fixture observation for scheduled research.",
      contentHash: "scheduled-runner-fixture-content",
      language: "en",
      metadata: { publisher: "Fixture News" },
    }];
  }),
}));
vi.mock("@/lib/research/synthesizer", () => ({
  synthesizeResearch: vi.fn(async () => ({
    findings: [],
    actions: [],
    model: "fixture-model",
    provider: "fixture",
  })),
}));
vi.mock("@/lib/research/news-takes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/research/news-takes")>();
  return {
    ...actual,
    synthesizeNewsTakes: vi.fn(async () => ({ takes: [], model: "fixture-model", provider: "fixture" })),
  };
});
vi.mock("@/lib/ai/chat", () => ({ chatJson: fixture.chatJson, ChatDispatchError: class extends Error {} }));
vi.mock("@/lib/ai-seo/writer", () => ({ contentWriterConfig: () => ({ model: "fixture-model" }) }));

import { JobKind, JobStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { runSiteCycle } from "@/lib/jobs/site-cycle";
import { openInvestigation } from "@/lib/research/investigation";
import { processNextJob } from "../scripts/job-worker";
import { postgresIntegrationOptedIn } from "./helpers/postgres-test-guard";

const enabled = postgresIntegrationOptedIn("RUN_SCHEDULED_RUNNER_POSTGRES_TESTS");
const integrationDescribe = enabled ? describe : describe.skip;
const workspaces = new Set<string>();

integrationDescribe("scheduled research through the real runner on disposable PostgreSQL", () => {
  beforeAll(async () => {
    await db.$connect();
    const identity = await db.$queryRaw<Array<{ db: string; user: string }>>`
      select current_database() as db, current_user as "user"
    `;
    expect(identity).toEqual([{ db: "mi_cycle", user: "postgres" }]);
  });

  afterEach(async () => {
    if (workspaces.size) {
      await db.workspace.deleteMany({
        where: { externalOrganizationId: { in: [...workspaces] } },
      });
    }
    workspaces.clear();
    fixture.queries.length = 0;
    fixture.chatJson.mockReset();
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it("runs a scheduler retry through the real worker and makes the completed run eligible on the next tick", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const externalOrganizationId = `scheduled-runner:${suffix}`;
    workspaces.add(externalOrganizationId);
    const workspace = await db.workspace.create({
      data: { externalOrganizationId, name: `Scheduled runner ${suffix}` },
    });
    const project = await db.project.create({
      data: { workspaceId: workspace.id, externalProjectId: `scheduled-runner:${suffix}`, name: "Scheduled runner fixture" },
    });
    const site = await db.site.create({
      data: { projectId: project.id, domain: `scheduled-${suffix}.fixture.invalid` },
    });
    const policy = await db.researchPolicy.create({
      data: { siteId: site.id, enabled: true, cadence: "weekly", providers: ["news"], monthlyBudget: 10, recencyDays: 90 },
    });
    await db.siteProfile.create({
      data: { siteId: site.id, projectId: project.id, topics: ["fixture topic"], audience: "fixture audience", constraints: { market: "United States" } },
    });
    const knowledge = await db.businessKnowledgeDocument.create({
      data: { projectId: project.id, logicalId: `scheduled-runner:${suffix}`, revision: 1, acceptedRevision: 1 },
    });
    await db.businessKnowledgeRevision.create({
      data: {
        documentId: knowledge.id,
        revision: 1,
        state: "accepted",
        fields: {
          businessName: {
            value: "Fixture business",
            provenance: {
              kind: "owner_input",
              sourceId: "fixture-owner",
              originSystem: "fixture",
              originRecordId: suffix,
              originRevision: 1,
              actor: { type: "owner", id: "fixture-owner" },
              status: "owner_confirmed",
              recordedAt: "2026-12-01T00:00:00.000Z",
              observedAt: "2026-12-01T00:00:00.000Z",
              evidenceUri: "https://fixture.invalid/owner",
            },
            publicationUse: "approved",
          },
        },
        reason: "Disposable scheduled-runner fixture",
        changedFields: ["businessName"],
        affectedActionIds: [],
        serviceCaller: "fixture",
      },
    });

    const now = new Date("2026-11-04T12:00:00.000Z");
    const scheduleKey = "weekly:2026-11-02";
    const query = "fixture scheduled market query";
    const run = await db.researchRun.create({
      data: {
        siteId: site.id,
        projectId: project.id,
        kind: "MARKET",
        trigger: "SCHEDULED",
        scheduleKey,
        policyRevision: policy.revision,
        title: "Scheduled runner integration fixture",
        brief: { language: "en", market: "United States", topics: ["fixture topic"] },
        topics: ["fixture topic"],
        recencyDays: 90,
        providerSet: ["news"],
        planVersion: "research-plan/1",
        plan: {
          schemaVersion: "research-plan/1",
          siteId: site.id,
          domain: site.domain,
          generatedAt: now.toISOString(),
          language: "en",
          market: "United States",
          audience: "fixture audience",
          exclusions: [],
          notes: null,
          questions: [{
            id: "fixture-demand",
            lens: "demand",
            question: `What is changing around ${query}?`,
            whyNow: "Exercise the real scheduled research runner.",
            segment: null,
            horizon: "90d",
            sources: ["news"],
            queries: [query],
            competitors: [],
            decision: "Choose what to investigate next.",
            successMeasure: "Persist the returned source.",
          }],
        },
        status: "FAILED",
        errorCode: "PROVIDER_FAILED",
        completedAt: new Date("2026-11-03T12:00:00.000Z"),
        dispatchAttempt: 1,
        dispatchJobKey: `research-run:${suffix}:previous`,
      },
    });

    const scheduled = await runSiteCycle(db, { siteIds: [site.id], now });
    expect(scheduled[0]?.stages.find(({ stage }) => stage === "research")).toMatchObject({ status: "queued" });
    const retryKey = `research-run:${run.id}:retry`;
    const retryJob = await db.job.findFirstOrThrow({
      where: { siteId: site.id, kind: JobKind.RESEARCH_RUN, idempotencyKey: retryKey },
    });
    expect(retryJob).toMatchObject({ status: JobStatus.PENDING, maxAttempts: 1, payload: { researchRunId: run.id } });

    vi.setSystemTime(now);
    try {
      expect(await processNextJob({ jobId: retryJob.id })).toBe(true);
    } finally {
      vi.useRealTimers();
    }

    const terminal = await db.researchRun.findUniqueOrThrow({
      where: { id: run.id },
      select: { status: true, errorCode: true, dispatchJobKey: true, dispatchAttempt: true, sourceCount: true, report: true },
    });
    expect(terminal).toMatchObject({
      status: "COMPLETED",
      errorCode: null,
      dispatchJobKey: retryKey,
      dispatchAttempt: 1,
      sourceCount: 1,
    });
    expect(fixture.queries).toContain(query);
    expect(await db.researchSource.count({ where: { runId: run.id, provider: "google_news_rss" } })).toBe(1);
    expect(await db.job.findUniqueOrThrow({ where: { id: retryJob.id } })).toMatchObject({
      status: JobStatus.COMPLETED,
      attempts: 1,
    });
    expect(await db.syncRun.findMany({
      where: { jobId: retryJob.id },
      select: { status: true, attempt: true },
    })).toEqual([{ status: "COMPLETED", attempt: 1 }]);

    const nextTick = await runSiteCycle(db, { siteIds: [site.id], now });
    expect(nextTick[0]?.stages.find(({ stage }) => stage === "research")).toMatchObject({ status: "skipped" });
    expect(await db.job.count({
      where: { siteId: site.id, kind: JobKind.RESEARCH_RUN, idempotencyKey: retryKey },
    })).toBe(1);
  }, 60_000);

  it.each([false, true])("persists inspection and inference receipts across daily planning (invalid plan: %s)", async (invalid) => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("Unexpected network access in scheduled-runner integration test");
    }));
    const suffix = randomUUID().replaceAll("-", "");
    const externalOrganizationId = `scheduled-plan:${suffix}`;
    workspaces.add(externalOrganizationId);
    try {
      const workspace = await db.workspace.create({
        data: { externalOrganizationId, name: `Scheduled plan ${suffix}` },
      });
      const project = await db.project.create({
        data: { workspaceId: workspace.id, externalProjectId: `scheduled-plan:${suffix}`, name: "Scheduled plan fixture" },
      });
      const site = await db.site.create({
        data: { projectId: project.id, domain: `scheduled-plan-${suffix}.fixture.invalid` },
      });
      await db.researchPolicy.create({
        data: { siteId: site.id, enabled: true, cadence: "daily", providers: ["news"], monthlyBudget: 10, recencyDays: 90 },
      });
      await db.siteProfile.create({
        data: {
          siteId: site.id,
          projectId: project.id,
          topics: ["fixture topic"],
          audience: "fixture audience",
          constraints: { market: "United States" },
        },
      });
      const knowledge = await db.businessKnowledgeDocument.create({
        data: { projectId: project.id, logicalId: `scheduled-plan:${suffix}`, revision: 1, acceptedRevision: 1 },
      });
      await db.businessKnowledgeRevision.create({
        data: {
          documentId: knowledge.id,
          revision: 1,
          state: "accepted",
          fields: {
            businessName: {
              value: "Fixture business",
              provenance: {
                kind: "owner_input",
                sourceId: "fixture-owner",
                originSystem: "fixture",
                originRecordId: suffix,
                originRevision: 1,
                actor: { type: "owner", id: "fixture-owner" },
                status: "owner_confirmed",
                recordedAt: "2026-12-01T00:00:00.000Z",
                observedAt: "2026-12-01T00:00:00.000Z",
                evidenceUri: "https://fixture.invalid/owner",
              },
              publicationUse: "approved",
            },
          },
          reason: "Disposable scheduled-plan fixture",
          changedFields: ["businessName"],
          affectedActionIds: [],
          serviceCaller: "fixture",
        },
      });

      const now = new Date();
      const crawl = await db.crawl.create({
        data: { siteId: site.id, status: "COMPLETED", finishedAt: new Date(now.getTime() - 60_000) },
      });
      const page = await db.auditPage.create({
        data: {
          crawlId: crawl.id,
          url: `https://${site.domain}/fixture-page`,
          title: "Fixture inspected page",
          statusCode: 200,
          contentHash: `fixture-page:${suffix}`,
          contentText: "The fixture page explains the service and the unresolved buyer decision.",
        },
      });
      fixture.chatJson
        .mockImplementationOnce(async (input: import("@/lib/ai/chat").ChatJsonInput) => {
          input.onUsage?.({ model: "fixture-chat", promptTokens: 70, completionTokens: 12, costMicros: 0 });
          input.onAttempt?.({ attempt: 1, status: "ok", model: "fixture-chat" });
          return { read: { tool: "page", id: page.id } };
        })
        .mockImplementationOnce(async (input: { onAttempt?: (record: { status: string; model: string }) => void }) => {
          input.onAttempt?.({ status: "ok", model: "fixture-chat" });
          return {
            questions: [{
              id: "fixture-question",
              lens: "demand",
              question: "What should the buyer understand before choosing this service?",
              whyNow: "The fixture page leaves the buyer decision unclear.",
              horizon: "90d",
              sources: ["news"],
              queries: ["fixture service buyer decision"],
              decision: "Clarify the next page improvement.",
              successMeasure: "A more informed buyer decision.",
            }],
            leads: [{
              question: "Which buyer concern is not answered on the page?",
              uncertainty: "The fixture page does not establish the buyer's main concern.",
              sources: [page.id],
            }],
          };
        });

      if (invalid) {
        fixture.chatJson.mockReset();
        fixture.chatJson.mockImplementation(async (input: import("@/lib/ai/chat").ChatJsonInput) => {
          input.onUsage?.({ model: "fixture", promptTokens: 10, completionTokens: 2, costMicros: 3 });
          input.onAttempt?.({ attempt: 1, status: "ok", model: "fixture" });
          return { questions: [] };
        });
      }
      const scheduled = await runSiteCycle(db, { siteIds: [site.id], now });
      expect(scheduled[0]?.stages.find(({ stage }) => stage === "research")).toMatchObject({ status: "queued" });
      const job = await db.job.findFirstOrThrow({
        where: { siteId: site.id, kind: JobKind.RESEARCH_RUN, status: JobStatus.PENDING },
        orderBy: { createdAt: "desc" },
      });
      expect(await processNextJob({ jobId: job.id })).toBe(true);

      if (invalid) {
        const failed = await db.researchRun.findFirstOrThrow({ where: { siteId: site.id, status: "FAILED" } });
        expect(failed.report).toMatchObject({ plan: { failedInvestigations: [{
          inference: [{ costMicros: 3 }, { costMicros: 3 }], leads: [], resolved: [],
        }] } });
        return;
      }
      const run = await db.researchRun.findFirstOrThrow({
        where: { siteId: site.id, status: "COMPLETED", scheduleKey: { startsWith: "daily:" } },
        orderBy: { createdAt: "desc" },
      });
      expect(run.plan).toMatchObject({
        questions: [{ id: "fixture-question", queries: ["fixture service buyer decision"] }],
      });
      expect(fixture.chatJson).toHaveBeenCalledTimes(2);
      const inspectionInput = fixture.chatJson.mock.calls[1]?.[0] as { messages: Array<{ content: string }> };
      expect(inspectionInput.messages.map(({ content }) => content).join("\n"))
        .toContain("The fixture page explains the service and the unresolved buyer decision.");

      const cutoff = new Date(run.completedAt!.getTime() + 1_000);
      const investigation = (run.report as { plan?: { investigation?: unknown } }).plan?.investigation;
      expect(investigation).toMatchObject({
        version: 1,
        leads: [{
          question: "Which buyer concern is not answered on the page?",
          uncertainty: "The fixture page does not establish the buyer's main concern.",
          sources: [page.id],
        }],
        reads: [{ tool: "page", ids: [page.id] }],
        inference: [
          { model: "fixture-chat", costMicros: 0, promptTokens: 70, completionTokens: 12 },
          { model: "fixture-chat", costMicros: null },
        ],
      });
      const reopened = await openInvestigation(db, { siteId: site.id, projectId: project.id, cutoff });
      expect(reopened.initial.openQuestions).toBe(1);
      expect(reopened.initial.threads[0]).toMatchObject({
        id: `${run.id}:0`,
        question: "Which buyer concern is not answered on the page?",
        uncertainty: "The fixture page does not establish the buyer's main concern.",
        sources: [page.id],
      });
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  }, 60_000);
});
