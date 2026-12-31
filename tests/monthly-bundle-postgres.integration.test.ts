import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { db } from "@/lib/db";
import { buildCompetitiveRequest } from "@/lib/dataforseo/competitive-requests";
import { storeEvidenceRecord } from "@/lib/funnel/evidence";
import { collectCompetitiveMeasurements } from "@/lib/research/competitive-collection";
import { lookupCompetitiveObservations } from "@/lib/research/competitive-observations";
import { runMonthlyBundle, type BundleDeps } from "@/lib/research/monthly-bundle";
import { loadResearchPlanInput } from "@/lib/research/plan-context";
import { buildResearchPlanPrompt } from "@/lib/research/plan";
import { saveResearchSources } from "@/lib/research/service";

const enabled = process.env.RUN_MONTHLY_BUNDLE_DB_TESTS === "1";
const fixtureDatabase = (() => {
  try {
    const url = new URL(process.env.DATABASE_URL ?? "");
    return (
      url.protocol.startsWith("postgres") &&
      new Set(["127.0.0.1", "localhost", "::1", "[::1]"]).has(url.hostname) &&
      url.pathname.slice(1).endsWith("_validation")
    );
  } catch {
    return false;
  }
})();
if (enabled && !fixtureDatabase) {
  throw new Error("RUN_MONTHLY_BUNDLE_DB_TESTS requires the disposable PostgreSQL fixture DATABASE_URL");
}
const dbDescribe = enabled ? describe : describe.skip;

const ownedWorkspaces = new Set<string>();
const ownedRawResponses = new Set<string>();

function depsFor(
  run: { projectId: string; siteId: string },
  options: {
    measuredQueries?: string[];
    zeroVolumeQuery?: string;
    discoveryDispatches?: string[];
    serpQueries?: string[];
    competitiveRequests?: string[];
    aiQuestions?: string[];
  } = {},
): BundleDeps {
  const observedAt = new Date("2026-11-05T10:00:00Z");

  const storeRaw = async (endpoint: string, costMicros: number, payload: object = { fixture: true }) => {
    const raw = await db.rawProviderResponse.create({
      data: {
        provider: "dataforseo",
        product: endpoint.includes("google/organic") ? "serp" : "dataforseo_labs",
        endpoint,
        providerTaskId: randomUUID(),
        locale: "fr:2250",
        requestedAt: observedAt,
        deliveredAt: observedAt,
        costMicros: BigInt(costMicros),
        status: "succeeded",
        payload: payload as never,
      },
      select: { id: true },
    });
    ownedRawResponses.add(raw.id);
    return raw.id;
  };

  return {
    // Only the model and provider are fixtures. Use the real bundle claim,
    // project ledger, accepted points, reader, validation and evidence writer.
    collectCompetitive: async (client, input) => {
      const section = await collectCompetitiveMeasurements(client, input, {
        investigate: async ({ observations }) => {
          const source = observations.find((row) => row.targets.includes("rival.example"))!;
          const sourceEvidenceIds = [source.evidenceId];
          return { requests: [
            { kind: "maps", keyword: source.queries[0], device: "desktop", depth: 10, pointId: "point", sourceEvidenceIds },
            { kind: "relevant_pages", target: "rival.example", offset: 0, limit: 10, sourceEvidenceIds },
          ] };
        },
        execute: async (_, request) => {
          options.competitiveRequests?.push(request.kind);
          const data = buildCompetitiveRequest(request).task;
          const providerTaskId = randomUUID();
          const item = request.kind === "maps"
            ? { place_id: "place-1", rank_group: 3, title: "Atelier", domain: "rival.example" }
            : { page_address: "https://rival.example/guide", metrics: { organic: { etv: 12, count: 2 } } };
          const taskResult = { items: [item] };
          const rawResponse = { status_code: 20000, tasks: [{ id: providerTaskId, status_code: 20000, data, result: [taskResult] }] };
          return { kind: "response", providerTaskId, rawResponse, taskResult, costMicros: request.kind === "maps" ? 2000 : 12120 };
        },
      });
      for (const row of (section.detail as { receipts: { rawResponseId?: string }[] }).receipts) {
        if (row.rawResponseId) ownedRawResponses.add(row.rawResponseId);
      }
      return section;
    },
    proposeDiscoverySeeds: async () => ({
      seeds: ["freediving Playa del Carmen", "AIDA 3 Playa del Carmen"],
      source: "model" as const,
      model: "test-model",
      error: null,
    }),
    collectKeywordMetrics: async (_db, input) => {
      options.measuredQueries?.push(...input.queries);
      const rawResponseId = await storeRaw("keyword_overview/live", input.queries.length * 1_400);
      const evidence = [];
      for (const query of input.queries) {
        const stored = await storeEvidenceRecord(db, {
          projectId: run.projectId,
          siteId: run.siteId,
          kind: "keyword_metrics",
          observedAt,
          producer: "dataforseo",
          rawResponseId,
          dimensions: { query, locale: "fr:2250", product: "keyword_overview" },
          metrics: {
            "provider:volume": {
              value: query === options.zeroVolumeQuery ? 0 : 120,
              unit: "searches/month",
              source: "provider",
            },
          },
        });
        evidence.push({
          id: stored.id,
          kind: "keyword_metrics",
          observedAt,
          dimensions: { query },
          metrics: {},
        });
      }
      return { evidence, spentMicros: input.queries.length * 1_400 };
    },
    collectKeywordDiscovery: async (_db, input) => {
      const product = input.discoveryProduct;
      if (!product) throw new Error("Expected one discovery product per dispatch");
      options.discoveryDispatches?.push(`${product}:${input.queries.length}`);
      const endpoint = product === "keyword_related" ? "related_keywords/live" : "keyword_suggestions/live";
      const rawResponseId = await storeRaw(endpoint, 12_000);
      const evidence = [];
      for (const seed of input.queries) {
        const query = `${seed} condos`;
        const stored = await storeEvidenceRecord(db, {
          projectId: run.projectId,
          siteId: run.siteId,
          kind: "keyword_metrics",
          observedAt,
          producer: "dataforseo",
          rawResponseId,
          dimensions: { query, seed, locale: "fr:2250", product },
          metrics: { "provider:volume": { value: 90, unit: "searches/month", source: "provider" } },
        });
        evidence.push({ id: stored.id, kind: "keyword_metrics", observedAt, dimensions: { query }, metrics: {} });
      }
      return { evidence, spentMicros: 12_000 };
    },
    collectSerpSnapshots: async (_db, input) => {
      options.serpQueries?.push(...input.queries);
      const evidence = [];
      for (const query of input.queries) {
        const rawResponseId = await storeRaw("google/organic/live/advanced", 2_000, {
          query, organic: [{ domain: "rival.example", url: "https://rival.example/guide", title: "Guide", rank: 2 }],
        });
        const stored = await storeEvidenceRecord(db, {
          projectId: run.projectId,
          siteId: run.siteId,
          kind: "serp_snapshot",
          observedAt,
          producer: "dataforseo",
          rawResponseId,
          dimensions: { query, device: "desktop", locale: "fr:2250", competitorCovered: "false" },
          metrics: {
            "provider:organicResults": { value: 10, unit: "count", source: "provider" },
          },
        });
        evidence.push({
          id: stored.id,
          kind: "serp_snapshot",
          observedAt,
          dimensions: { query },
          metrics: {},
        });
      }
      return { evidence, spentMicros: input.queries.length * 2_000 };
    },
    collectAiOverviews: async (_db, input) => {
      options.aiQuestions?.push(...input.questions);
      const rawResponseId = await storeRaw("serp/google/organic/live/advanced", 2_000);
      const evidence = [];
      for (const question of input.questions) {
        const stored = await storeEvidenceRecord(db, {
          projectId: run.projectId,
          siteId: run.siteId,
          kind: "ai_visibility_observation",
          observedAt,
          producer: "dataforseo",
          rawResponseId,
          dimensions: {
            question,
            surface: "google_ai_overview",
            model: null,
            locale: "fr:2250",
            dataset: "fixture-task",
            rawExportReference: "dataforseo:fixture-task",
            answered: "true",
            device: "desktop",
          },
          metrics: {
            "provider:citedCount": { value: 1, unit: "count", source: "provider" },
            "provider:samples": { value: 1, unit: "count", source: "provider" },
          },
        });
        evidence.push({
          id: stored.id,
          kind: "ai_visibility_observation",
          observedAt,
          dimensions: { question },
          metrics: {},
        });
      }
      return { evidence, spentMicros: input.questions.length * 2_000, absent: [], failed: [] };
    },
    backfill: async () => {
      await storeEvidenceRecord(db, {
        projectId: run.projectId,
        siteId: run.siteId,
        kind: "onpage_crawl",
        observedAt,
        producer: "crawler",
        dimensions: { url: "https://fixture.example/", issueType: "MISSING_TITLE" },
        metrics: { "first_party:issueCount": { value: 1, unit: "count", source: "first_party" } },
      });
      await storeEvidenceRecord(db, {
        projectId: run.projectId,
        siteId: run.siteId,
        kind: "gsc_page",
        observedAt,
        producer: "search_console",
        dimensions: { url: "https://fixture.example/", windowDays: 28 },
        metrics: { "first_party:impressions": { value: 10, unit: "count", source: "first_party" } },
      });
      return {
        projectId: run.projectId,
        crawlEvidence: 1,
        rankEvidence: 0,
        pageEvidence: 1,
        window: { start: "2026-11-01", end: "2026-11-28", days: 28 },
        skipped: [],
      };
    },
    bridgeKnowledge: async () => {
      await storeEvidenceRecord(db, {
        projectId: run.projectId,
        siteId: run.siteId,
        kind: "knowledge_fact",
        observedAt,
        producer: "business_knowledge",
        dimensions: { field: "businessName", question: "businessName", value: "Fixture Atelier" },
        metrics: {},
      });
      return { document: true, revision: 1, stored: 1, skipped: [] };
    },
    fetchNews: async () => [
      {
        provider: "google_news_rss",
        url: "https://news.example/fixture-news",
        title: "Fixture news",
        contentHash: "fixture-news-hash",
      },
    ],
    saveNews: saveResearchSources,
    resolveLocale: async () => ({ language: "fr", languageCode: "fr", country: "FR", locationCode: 2250 }),
    hasCredentials: async () => true,
  };
}

dbDescribe("monthly bundle on disposable PostgreSQL", () => {
  beforeAll(async () => {
    await db.$connect();
  });
  afterEach(async () => {
    if (ownedRawResponses.size > 0) {
      await db.rawProviderResponse.deleteMany({ where: { id: { in: [...ownedRawResponses] } } });
      ownedRawResponses.clear();
    }
    if (ownedWorkspaces.size > 0) {
      await db.workspace.deleteMany({ where: { id: { in: [...ownedWorkspaces] } } });
      ownedWorkspaces.clear();
    }
  });
  afterAll(async () => {
    await db.$disconnect();
  });

  it.each([
    { lineage: false, label: "baseline bundle coverage" },
    { lineage: true, label: "research source lineage" },
  ])("stores one bundle, records the receipt, and does not pay twice ($label)", async ({ lineage }) => {
    const suffix = randomUUID().replaceAll("-", "");
    const workspace = await db.workspace.create({
      data: { externalOrganizationId: `monthly-bundle:${suffix}`, name: `Monthly bundle ${suffix}` },
    });
    ownedWorkspaces.add(workspace.id);
    const project = await db.project.create({
      data: {
        workspaceId: workspace.id,
        externalProjectId: `monthly-bundle:${suffix}`,
        name: "Monthly bundle fixture",
        monthlyResearchAllowanceMicros: BigInt(1_000_000),
        maxResearchOperationMicros: BigInt(100_000),
        researchBudgetCurrency: "USD",
        researchBudgetTimeZone: "UTC",
      },
    });
    const site = await db.site.create({
      data: { projectId: project.id, domain: `bundle-${suffix}.example` },
    });
    const timestamp = "2026-01-01T00:00:00Z";
    await db.businessKnowledgeDocument.create({ data: {
      projectId: project.id, logicalId: suffix, revision: 1, acceptedRevision: 1,
      revisions: { create: {
        revision: 1, state: "accepted", reason: "Fixture", serviceCaller: "fixture",
        changedFields: ["mapsPoints"], affectedActionIds: [],
        fields: { mapsPoints: {
          value: [{ siteId: site.id, id: "point", label: "Centre", latitude: 41, longitude: 2, zoom: 13 }],
          publicationUse: "internal_only",
          provenance: {
            kind: "owner_input", status: "owner_confirmed", actor: { type: "owner", id: "owner" },
            sourceId: suffix, originSystem: "fixture", originRecordId: suffix, originRevision: 1,
            recordedAt: timestamp, observedAt: timestamp, evidenceUri: null,
          },
        } },
      } },
      acceptances: { create: {
        revision: 1, actorId: "owner", actorType: "owner", reason: "Fixture", requestHash: suffix, idempotencyKey: suffix,
      } },
    } });
    await db.siteProfile.create({
      data: {
        siteId: site.id,
        projectId: project.id,
        language: "fr",
        topics: ["luminaires artisanaux"],
        audience: "Particuliers",
        constraints: lineage ? {
          market: "France",
          topicTaxonomy: {
            version: 1,
            proposedBy: "human",
            model: null,
            generatedAt: "2026-11-01T00:00:00.000Z",
            topics: [{
              slug: "lampes-artisanales",
              name: "Lampes artisanales",
              kind: "market",
              intent: "commercial",
              relevance: "high",
              coverageKind: "service",
              offerKey: "lampes",
              market: { scope: "international", places: [], localIntent: [] },
              need: { terms: ["lampe"] },
              rationale: "Fixture market need.",
              requireAny: ["lampe"],
              terms: ["lampe", "lampes"],
              pageTerms: ["lampes"],
              actionHint: "Review the fixture service page.",
            }],
            pageTypeRules: [],
            excludePaths: [],
            newsQueries: [],
            summary: null,
          },
        } : { market: "France" },
      },
    });
    let validFindingEvidenceId: string | undefined;
    let crossRunFindingEvidenceId: string | undefined;
    if (lineage) {
      const researchRun = await db.researchRun.create({
        data: {
          projectId: project.id,
          siteId: site.id,
          title: "Demand lineage fixture",
          brief: { language: "fr", market: "France" },
          status: "COMPLETED",
        },
      });
      const citedSource = await db.researchSource.create({
        data: {
          runId: researchRun.id,
          provider: "fixture",
          url: `https://source.example/${suffix}/finding`,
          title: "Observed buyer demand",
        },
      });
      const unrelatedRun = await db.researchRun.create({
        data: {
          projectId: project.id,
          siteId: site.id,
          title: "Unrelated source run",
          brief: {},
          status: "COMPLETED",
        },
      });
      const crossRunSource = await db.researchSource.create({
        data: {
          runId: unrelatedRun.id,
          provider: "fixture",
          url: `https://source.example/${suffix}/other-run`,
          title: "Unrelated run source",
        },
      });
      const finding = await db.researchFinding.create({
        data: {
          runId: researchRun.id,
          type: "CONCERN",
          theme: "Buyer demand",
          summary: "Buyers search for artisan lamps.",
          primaryQuery: "lampe artisanale",
          demandQueries: ["lampe en bois"],
          evidenceSourceIds: [citedSource.id],
        },
      });
      const validFindingEvidence = await storeEvidenceRecord(db, {
        projectId: project.id,
        siteId: site.id,
        kind: "research_finding",
        observedAt: new Date("2026-11-04T00:00:00Z"),
        producer: "research",
        dimensions: {
          findingId: finding.id,
          sourceIds: [citedSource.id],
          market: "France",
          language: "fr",
          locale: "fr:2250",
          query: "lampe artisanale",
        },
        metrics: {},
      });
      const crossRunFindingEvidence = await storeEvidenceRecord(db, {
        projectId: project.id,
        siteId: site.id,
        kind: "research_finding",
        observedAt: new Date("2026-11-04T00:00:00Z"),
        producer: "research",
        dimensions: {
          findingId: finding.id,
          sourceIds: [crossRunSource.id],
          market: "France",
          language: "fr",
          locale: "fr:2250",
          query: "lampe en bois",
        },
        metrics: {},
      });
      validFindingEvidenceId = validFindingEvidence.id;
      crossRunFindingEvidenceId = crossRunFindingEvidence.id;
    }
    // The bundle selects from stored Search Console evidence.
    for (let index = 0; index < 40; index += 1) {
      await storeEvidenceRecord(db, {
        projectId: project.id,
        siteId: site.id,
        kind: "keyword_rank",
        observedAt: new Date("2026-11-04T00:00:00Z"),
        producer: "search_console",
        dimensions: { query: `requete ${index + 1}`, windowRole: "current", windowDays: 28 },
        metrics: {
          "first_party:impressions": { value: 500 - index, unit: "count", source: "first_party" },
          "first_party:clicks": { value: 10, unit: "count", source: "first_party" },
        },
      });
    }
    await storeEvidenceRecord(db, {
      projectId: project.id,
      siteId: site.id,
      kind: "question_coverage",
      observedAt: new Date("2026-11-04T00:00:00Z"),
      producer: "research",
      dimensions: { question: "comment réparer un abat jour", intent: "how" },
      metrics: {},
    });

    const measuredQueries: string[] = [];
    const discoveryDispatches: string[] = [];
    const serpQueries: string[] = [];
    const competitiveRequests: string[] = [];
    const aiQuestions: string[] = [];
    const zeroVolumeQuery = lineage ? "lampe artisanale" : undefined;
    const deps = depsFor(
      { projectId: project.id, siteId: site.id },
      { measuredQueries, zeroVolumeQuery, discoveryDispatches, serpQueries, competitiveRequests, aiQuestions },
    );
    const first = await runMonthlyBundle(
      db,
      { siteId: site.id, month: "2026-11", mode: "execute", approval: "fixture-approval" },
      deps
    );

    expect(first.status).toBe("completed");
    if (lineage) {
      expect(first.plan.selected.researchCandidateEvidence).toContainEqual({
        query: zeroVolumeQuery,
        evidenceId: validFindingEvidenceId,
        locale: "fr:2250",
      });
      expect(first.plan.selected.researchCandidateEvidence).not.toContainEqual({
        query: "lampe en bois",
        evidenceId: crossRunFindingEvidenceId,
        locale: "fr:2250",
      });
      expect(first.plan.coverage.researchCandidatesScopeExcluded).toBe(1);
      expect(measuredQueries).toContain(zeroVolumeQuery);
      expect(measuredQueries).not.toContain("lampe en bois");
    } else {
      expect(first.plan.selected.keywordQueries).toHaveLength(30);
      expect(measuredQueries).toHaveLength(30);
      expect(discoveryDispatches).toEqual([
        "keyword_related:1",
        "keyword_suggestions:1",
        "keyword_related:1",
        "keyword_suggestions:1",
      ]);
      expect(serpQueries).toHaveLength(10);
      expect(competitiveRequests).toHaveLength(2);
      expect([...competitiveRequests].sort()).toEqual(["maps", "relevant_pages"]);
      expect(aiQuestions).toEqual([]);
      expect(first.paidCalls).toBe(18);
    }
    if (lineage) {
      const zeroVolumeEvidence = await db.evidenceRecord.findFirstOrThrow({
        where: {
          projectId: project.id,
          siteId: site.id,
          kind: "keyword_metrics",
          dimensions: { path: ["query"], equals: zeroVolumeQuery },
        },
        orderBy: { observedAt: "desc" },
      });
      expect(zeroVolumeEvidence.metrics).toMatchObject({
        "provider:volume": { value: 0, unit: "searches/month", source: "provider" },
      });
      const plannerInput = await loadResearchPlanInput(site.id);
      expect(plannerInput.brief.market).toBe("France");
      const observations = plannerInput.signals.demandTrends?.observations;
      const plannerObservation = observations?.find((row) => row.query === zeroVolumeQuery);
      const expectedObservation = {
        query: zeroVolumeQuery,
        locale: "fr:2250",
        volume: 0,
        evidenceId: zeroVolumeEvidence.id,
        rawResponseId: zeroVolumeEvidence.rawResponseId,
        observedAt: zeroVolumeEvidence.observedAt.toISOString(),
        producer: "dataforseo",
        product: "keyword_overview",
      };
      expect(plannerObservation).toEqual(expectedObservation);
      const prompt = buildResearchPlanPrompt(plannerInput);
      expect(prompt.user).toContain("Market: France");
      expect(prompt.user.split(/\r?\n/)).toContain(JSON.stringify(expectedObservation));
    }
    const run = await db.researchRun.findFirstOrThrow({
      where: { siteId: site.id, idempotencyKey: `monthly:${site.id}:2026-11:bundle` },
    });
    expect(run.status).toBe("COMPLETED");
    expect(run.costMicros).toBe(lineage ? 49_400 : 124_120);
    expect((run.brief as { approvalReference?: string }).approvalReference).toBe("fixture-approval");
    expect((run.report as { bundle?: { month?: string } }).bundle?.month).toBe("2026-11");

    const byKind = await db.evidenceRecord.groupBy({
      by: ["kind"],
      where: { projectId: project.id, siteId: site.id },
      _count: { _all: true },
    });
    const counts = Object.fromEntries(byKind.map((row) => [row.kind, row._count._all]));
    if (lineage) {
      expect(counts.keyword_metrics).toBeGreaterThan(0);
    } else {
      expect(counts.keyword_metrics).toBe(34);
      expect(counts.serp_snapshot).toBe(10);
      expect(counts.competitive_snapshot).toBe(2);
      expect(counts.ai_visibility_observation ?? 0).toBe(0);
      const history = await lookupCompetitiveObservations(db, {
        projectId: project.id, siteId: site.id, cutoff: new Date(), pageSize: 3,
      });
      expect(history.coverage).toMatchObject({ dedicatedMaps: "observed", competitiveLabs: "observed" });
      expect(history.competitiveSnapshots.flatMap((row) => row.mapsItems)).toMatchObject([{ item: { place_id: "place-1" } }]);
      expect(history.competitiveSnapshots.flatMap((row) => row.relevantPageItems)).toMatchObject([{ item: { etv: 12 } }]);
      const planning = await loadResearchPlanInput(site.id);
      const prompt = buildResearchPlanPrompt(planning).user;
      for (const snapshot of history.competitiveSnapshots) {
        expect(prompt).toContain(snapshot.evidenceId);
        expect(prompt).toContain(snapshot.rawResponseId!);
      }
      expect(prompt).toContain('"place_id":"place-1"');
      expect(prompt).toContain('"etv":12');
      expect(planning.signals.competition?.rows.some(row => row.surface === "organic")).toBe(true);
      expect(first.sections.find((section) => section.name === "competitive"))
        .toMatchObject({ status: "stored", stored: 2, costMicros: 14_120, paidCalls: 2 });
      expect(first.sections.find((section) => section.name === "keyword_discovery"))
        .toMatchObject({ status: "stored", stored: 4, costMicros: 48_000 });
      expect(await db.researchSource.count({ where: { runId: run.id } })).toBe(1);
    }
    expect(counts.onpage_crawl).toBe(1);
    expect(counts.gsc_page).toBe(1);
    expect(counts.knowledge_fact).toBe(1);
    const reservations = await db.researchBudgetReservation.findMany({ where: { projectId: project.id, siteId: site.id } });
    expect(reservations).toHaveLength(lineage ? 0 : 2);
    if (!lineage) {
      expect(reservations.every((row) => row.status === "SETTLED")).toBe(true);
      expect(reservations.reduce((sum, row) => sum + Number(row.actualCostMicros), 0)).toBe(14_120);
    }
    expect(await db.researchSource.count({ where: { runId: run.id } })).toBe(1);

    const evidenceBefore = await db.evidenceRecord.count({ where: { projectId: project.id } });
    const rawBefore = await db.rawProviderResponse.count();
    const second = await runMonthlyBundle(
      db,
      { siteId: site.id, month: "2026-11", mode: "execute", approval: "fixture-approval" },
      deps
    );
    expect(second.status).toBe("existing");
    expect(second.paidCalls).toBe(0);
    expect(await db.researchRun.count({ where: { siteId: site.id } })).toBe(lineage ? 3 : 1);
    expect(await db.evidenceRecord.count({ where: { projectId: project.id } })).toBe(evidenceBefore);
    expect(await db.rawProviderResponse.count()).toBe(rawBefore);
  }, 120_000);
});
