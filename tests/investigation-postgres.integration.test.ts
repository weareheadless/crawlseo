import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { openInvestigation } from "@/lib/research/investigation";
import { buildResearchPlan } from "@/lib/research/plan";
import { postgresIntegrationOptedIn } from "./helpers/postgres-test-guard";

const chat = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ai/chat", () => ({ chatJson: chat }));
vi.mock("@/lib/ai-seo/writer", () => ({ contentWriterConfig: () => ({ model: "fixture" }) }));

it.runIf(postgresIntegrationOptedIn("RUN_MONTHLY_CYCLE_POSTGRES_TESTS"))(
  "lets the planner inspect deferred originals and carries only scoped, as-of questions and versions", async () => {
    expect(await db.$queryRaw`select current_database() as name`).toEqual([{ name: "mi_cycle" }]);
    const suffix = randomUUID();
    const workspace = await db.workspace.create({ data: { externalOrganizationId: suffix, name: suffix } });
    const project = await db.project.create({ data: { workspaceId: workspace.id, externalProjectId: suffix, name: suffix } });
    const projectId = project.id;
    const rawIds: string[] = [];
    try {
      const site = await db.site.create({ data: { projectId, domain: `${suffix}.invalid` } });
      const sibling = await db.site.create({ data: { projectId, domain: `other-${suffix}.invalid` } });
      const siteId = site.id;
      const before = new Date("2026-01-01Z");
      const cutoff = new Date("2026-02-01Z");
      const after = new Date("2026-03-01Z");
      const scope = { projectId, siteId, cutoff };
      await db.keyword.createMany({ data: Array.from({ length: 23 }, (_, i) => ({
        siteId: i === 22 ? sibling.id : siteId, date: i === 21 ? after : before, query: `q${i}`, recordedAt: before,
      })) });
      await db.page.create({ data: { siteId, date: before, url: "/landing", recordedAt: null } });
      await db.keyword.create({ data: { siteId, date: before, query: "late", recordedAt: after } });
      await db.page.create({ data: { siteId, date: before, url: "/late", recordedAt: after } });
      await db.analyticsSnapshot.createMany({ data: [
        { siteId, periodEnd: before, capturedAt: before },
        { siteId, periodEnd: cutoff, capturedAt: after },
        { siteId: sibling.id, periodEnd: before, capturedAt: before },
      ].map(row => ({ ...row, source: "GA4" as const, periodStart: before, data: { sessions: 0, detail: "x".repeat(6900) } })) });
      const analytics = await openInvestigation(db, scope);
      const firstRows = await analytics.read({ tool: "gsc" });
      expect(firstRows).toMatchObject({ total: 22, returned: 20 });
      expect((firstRows.data as unknown[])[0]).toMatchObject({ kind: "page", recordedAt: null, metrics: { clicks: 0 } });
      const rest = await analytics.read({ tool: "gsc", offset: 20 });
      expect(new Set([...firstRows.ids, ...rest.ids]).size).toBe(22);
      const snapshots = await analytics.read({ tool: "ga4" });
      expect(snapshots.total).toBe(1);
      const lead = { leads: [{ question: "Question", uncertainty: "Unknown", sources: snapshots.ids }] };
      expect(() => analytics.finish(lead)).toThrow(/inspected/);
      await db.analyticsSnapshot.update({ where: { id: snapshots.ids[0] }, data: { data: { sessions: 99 } } });
      await db.page.update({ where: { id: firstRows.ids[0] }, data: { clicks: 99 } });
      const unchanged = await db.keyword.update({ where: { id: firstRows.ids[1] }, data: { clicks: 0 } });
      expect(unchanged.recordedAt).toEqual(before);
      const corrected = await db.keyword.update({ where: { id: unchanged.id }, data: { clicks: 99 } });
      expect(corrected.recordedAt!.getTime()).toBeGreaterThan(cutoff.getTime());
      const replay = await (await openInvestigation(db, scope)).read({ tool: "gsc" });
      expect(replay.total).toBe(20);
      expect(replay.ids).not.toContain(unchanged.id);
      expect(replay.ids).not.toContain(firstRows.ids[0]);
      const excerpt = await analytics.read({ tool: "analyticsExcerpt", id: snapshots.ids[0], offset: 6000 });
      expect(JSON.stringify(excerpt.data)).toContain("sessions");
      expect(analytics.finish(lead).reads).toHaveLength(4);
      const crawl = (siteId: string, finishedAt: Date) => db.crawl.create({ data: { siteId, status: "COMPLETED", finishedAt } });
      const first = await crawl(siteId, before);
      const url = (i: number) => `https://${site.domain}/${String(i).padStart(5, "0")}`;
      await db.auditPage.createMany({ data: Array.from({ length: 2501 }, (_, i) => ({
        crawlId: first.id, url: url(i), contentHash: `${i}`, statusCode: 200, contentText: `original ${i}`,
      })) });
      const foreign = await db.auditPage.create({ data: {
        crawlId: (await crawl(sibling.id, before)).id, url: url(3000), statusCode: 200, contentText: "private",
      } });
      const changed = await db.auditPage.create({ data: {
        crawlId: (await crawl(siteId, after)).id, url: url(0), contentHash: "changed", statusCode: 200, contentText: "future",
      } });
      const raw = await db.rawProviderResponse.create({ data: {
        provider: "dataforseo", product: "serp", endpoint: "serp", status: "succeeded", locale: "en:2840",
        requestedAt: before, deliveredAt: before, createdAt: before, costMicros: BigInt(0),
        payload: { query: "example", organic: [{ url: "https://other.invalid/article", rank: 2, title: "original result" }] },
      } });
      rawIds.push(raw.id);
      const observation = await db.evidenceRecord.create({ data: {
        siteId, projectId, rawResponseId: raw.id, observedAt: before, createdAt: before, kind: "serp_snapshot",
        producer: "dataforseo", dimensions: { query: "example", locale: "en:2840" }, metrics: {}, observationHash: suffix,
      } });
      const inspect = await openInvestigation(db, scope);
      expect(inspect.initial).toMatchObject({ totalPages: 2501, unseenVersions: 2501 });
      for (const id of [foreign.id, changed.id]) expect((await inspect.read({ tool: "page", id })).data).toBeNull();
      expect(() => inspect.finish({ leads: [{ question: "?", uncertainty: "?", sources: [foreign.id] }] })).toThrow();
      const last = await db.auditPage.findFirstOrThrow({ where: { crawlId: first.id, url: url(2500) } });
      chat.mockResolvedValueOnce({ read: { tool: "inventory", offset: 2500 } })
        .mockResolvedValueOnce({ read: { tool: "page", id: last.id } })
        .mockResolvedValueOnce({ read: { tool: "competition", field: "query", value: "example" } })
        .mockResolvedValueOnce({
          questions: [{ id: "q1", lens: "demand", question: "What changes influence the decision?",
            whyNow: "A new result appeared.", horizon: "90d", sources: ["news"], queries: ["example"],
            decision: "Whether to revise the page.", successMeasure: "Qualified leads." }],
          leads: [{ question: "What changed?", uncertainty: "Earlier period missing", sources: [last.id, observation.id] }],
        });
      const planned = await buildResearchPlan({
        brief: { siteId, projectId, domain: site.domain, language: "en", country: "US", market: "US",
          audience: null, audienceMarket: null, audienceCountry: null, topics: [], goals: [], facts: [], unconfirmedFacts: [], withheldFields: [] },
        policy: { cadence: "weekly", goals: [], exclusions: [], recencyDays: 90, monthlyBudget: 9 },
        context: { location: null, audienceCountries: [], audienceLanguages: [] },
        signals: { now: cutoff, topQueries: [], topQueryCount: 0, topPages: [], topPageCount: 0, priorFindings: [], crawl: null, competitors: [] },
      }, undefined, () => openInvestigation(db, scope));
      expect(planned.omissions).toEqual({ plan_inventory: 2460, plan_threads: 0 });
      const transcript = chat.mock.calls[3][0].messages.map((m: { content: string }) => m.content).join("\n");
      expect(transcript).toContain("original 2500");
      expect(transcript).toContain("original result");
      expect(transcript).toContain('"responseCostMicros":"0"');
      const save = (investigation: unknown, completedAt: Date) => db.researchRun.create({ data: {
        projectId, siteId, status: "PARTIAL", title: "fixture", brief: {}, createdAt: completedAt, updatedAt: completedAt,
        completedAt, report: JSON.parse(JSON.stringify({ plan: { investigation } })),
      } });
      const run = await save(planned.investigation, after);
      const source = await db.researchSource.create({ data: {
        runId: run.id, provider: "fixture", retrievedAt: after, createdAt: after,
        url: "https://other.invalid/article", excerpt: "x".repeat(6000) + "final passage",
      } });
      expect((await inspect.read({ tool: "source", id: source.id })).data).toBeNull();
      expect((await inspect.read({ tool: "sources" })).total).toBe(0);
      await expect(inspect.read({ tool: "inventory" })).rejects.toThrow("allowance exhausted");
      expect((await openInvestigation(db, scope)).initial.openQuestions).toBe(0);
      const later = { ...scope, cutoff: new Date("2026-04-01Z") };
      const saved = await save(analytics.finish({ leads: [{ ...lead.leads[0],
        sources: [firstRows.ids[0], snapshots.ids[0]] }] }), after);
      const archived = await openInvestigation(db, later);
      const thread = `${saved.id}:0`;
      const prior = await archived.read({ tool: "priorAnalytics", thread, id: firstRows.ids[0] });
      expect(prior.data).toMatchObject({ original: expect.stringContaining('"clicks":0') });
      expect((await archived.read({ tool: "priorAnalytics", thread, id: snapshots.ids[0] })).data)
        .toMatchObject({ origin: { offset: 6000, runId: saved.id, id: snapshots.ids[0] },
          original: expect.stringContaining('"sessions":0') });
      for (const hidden of [scope, { ...later, siteId: sibling.id }]) {
        await expect((await openInvestigation(db, hidden)).read({ tool: "priorAnalytics", thread, id: firstRows.ids[0] }))
          .rejects.toThrow("Unknown thread citation");
      }
      const archivedResolution = archived.finish({ resolved: [{ id: thread, reason: "Original inspected", sources: prior.ids }] });
      const review = await db.monthlySiteReview.create({ data: {
        projectId, siteId, cutoff: before, periodStart: before, periodEnd: before, status: "valid",
        pack: {}, packHash: suffix, createdAt: before, updatedAt: before,
      } });
      const initiative = await db.monthlyInitiative.create({ data: {
        reviewId: review.id, key: suffix, title: "Work", outcome: "More visits", pages: [], evidence: [],
        successMeasure: "Visits", reviewDate: after, size: "small", createdAt: before,
        decision: "accepted", decidedAt: after,
      } });
      const task = await db.task.create({ data: {
        title: "Task", assignedTo: "fixture", createdAt: before, updatedAt: after,
        status: "delivered", plan: { targets: [{ role: "update", pageUrl: "/landing" }], privateNotes: "excluded" },
        opportunity: { create: {
          projectId, siteId, type: "O1_winnable_rank", dimension: "seo", title: "Work", summary: "Work",
          dedupKey: suffix, scoreInputs: {}, detectedBy: "fixture", createdAt: before, updatedAt: before,
          status: "accepted", decidedAt: before,
        } },
      } });
      const outcome = await db.outcomeObservation.create({ data: {
        taskId: task.id, baselineObservedAt: before, afterObservedAt: after, createdAt: after,
        baselineMetrics: { clicks: 0 }, afterMetrics: { clicks: 3 }, verdict: "inconclusive", measuredBy: "fixture",
      } });
      for (const hidden of [scope, { ...later, siteId: sibling.id }]) {
        const reader = await openInvestigation(db, hidden);
        expect((await reader.read({ tool: "decisions" })).total).toBe(0);
        expect((await reader.read({ tool: "work" })).total).toBe(0);
        expect((await reader.read({ tool: "outcomes" })).total).toBe(0);
        expect((await reader.read({ tool: "outcome", id: outcome.id })).data).toBeNull();
      }
      const reader = await openInvestigation(db, later);
      expect(await reader.read({ tool: "work" })).toMatchObject({
        total: 1, ids: [task.id], data: [{ status: "delivered", target: { pageUrl: "/landing" } }],
      });
      expect((await reader.read({ tool: "decisions" })).ids).toEqual([initiative.id]);
      expect((await reader.read({ tool: "outcomes" })).ids).toEqual([outcome.id]);
      expect(await reader.read({ tool: "outcome", id: outcome.id })).toMatchObject({
        data: { excerpt: expect.stringContaining('"baselineMetrics":{"clicks":0}') },
      });
      const workReceipt = reader.finish({ leads: [{ question: "What changed?", uncertainty: "Impact", sources: [task.id] }] });
      expect(workReceipt.reads[0].work?.[0].original).toContain('"status":"delivered"');
      expect(JSON.stringify(workReceipt)).not.toContain("excluded");
      const next = await openInvestigation(db, later);
      expect((await next.read({ tool: "sources", url: source.url })).ids).toEqual([source.id]);
      expect(await next.read({ tool: "source", id: source.id, offset: 6000 })).toMatchObject({
        data: { excerpt: "final passage" }, remaining: 0, total: 6013,
      });
      expect(next.initial.unseenVersions).toBe(2461);
      expect(next.initial.inventory[0].url).toBe(url(40));
      expect((await next.read({ tool: "inventory", offset: 2460 })).ids[0]).toBe(changed.id);
      expect(next.initial.threads).toContainEqual(expect.objectContaining({ id: `${run.id}:0`, uncertainty: "Earlier period missing" }));
      await save(archivedResolution, later.cutoff);
      const other = await openInvestigation(db, { ...later, siteId: sibling.id });
      expect(other.initial.openQuestions).toBe(0);
      expect((await other.read({ tool: "source", id: source.id })).data).toBeNull();
      const resolution = { resolved: [{ id: `${run.id}:0`, reason: "Updated text", sources: [changed.id] }] };
      const empty = await openInvestigation(db, later);
      await empty.read({ tool: "page", id: changed.id, offset: 6000 });
      await empty.read({ tool: "source", id: source.id, offset: 6013 });
      expect(() => empty.finish(resolution)).toThrow();
      expect(() => empty.finish({ resolved: [{ ...resolution.resolved[0], sources: [source.id] }] })).toThrow();
      expect(() => next.finish(resolution)).toThrow();
      await next.read({ tool: "page", id: changed.id });
      // More than one history batch with identical timestamps must still
      // reach the subsequent resolution exactly once.
      await db.researchRun.createMany({ data: Array.from({ length: 65 }, () => ({
        projectId, siteId, status: "COMPLETED" as const, title: "fixture", brief: {},
        createdAt: after, updatedAt: after, completedAt: after,
        report: { plan: { investigation: {
          version: 1, cutoff: after.toISOString(), presented: [], leads: [], resolved: [],
        } } },
      })) });
      expect((await openInvestigation(db, later)).initial.openQuestions).toBe(1);
      const final = { ...later, cutoff: new Date(+later.cutoff + 1000) };
      await save(next.finish(resolution), final.cutoff);
      expect((await openInvestigation(db, final)).initial.openQuestions).toBe(0);
      await db.site.update({ where: { id: siteId }, data: { retiredAt: new Date() } });
      await expect(next.read({ tool: "inventory" })).rejects.toThrow("Invalid investigation scope");
    } finally {
      await db.evidenceRecord.deleteMany({ where: { projectId } });
      await db.site.deleteMany({ where: { projectId } });
      await db.project.delete({ where: { id: projectId } });
      await db.rawProviderResponse.deleteMany({ where: { id: { in: rawIds } } });
      await db.workspace.delete({ where: { id: workspace.id } });
    }
  },
);
