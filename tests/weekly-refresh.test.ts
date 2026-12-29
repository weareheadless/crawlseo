import { buildNewsQueriesForSite } from "@/lib/research/monthly-bundle";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  fetchPlatformWeeklyMarketResearch,
  isoWeekKey,
  renderWeeklyReport,
  runWeeklyRefresh,
  type WeeklyDeps,
} from "@/lib/research/weekly-refresh";

const now = new Date("2026-11-05T12:00:00Z");

const originalPlatformUrl = process.env.HEADLESS_PLATFORM_URL;
const originalPlatformToken = process.env.PLATFORM_INTERNAL_TOKEN;

afterEach(() => {
  vi.unstubAllGlobals();
  if (originalPlatformUrl === undefined) delete process.env.HEADLESS_PLATFORM_URL;
  else process.env.HEADLESS_PLATFORM_URL = originalPlatformUrl;
  if (originalPlatformToken === undefined) delete process.env.PLATFORM_INTERNAL_TOKEN;
  else process.env.PLATFORM_INTERNAL_TOKEN = originalPlatformToken;
});

function platformFeed(overrides: Record<string, unknown> = {}) {
  return {
    siteId: "site-1",
    runId: "market-run-1",
    finishedAt: new Date(now.getTime() - 2 * 86_400_000).toISOString(),
    status: "completed" as const,
    sources: [{
      sourceId: "market-src-1",
      url: "https://market.example/prices-rise",
      title: "Market prices rise this week",
      excerpt: "Literal quote from the market article.",
      publishedAt: "2026-11-03T08:30:00Z",
      contentHash: "sha256:market-hash-1",
    }],
    findings: [{
      findingId: "market-finding-1",
      statement: "The model read the market as tightening supply.",
      sourceIds: ["market-src-1"],
    }],
    ...overrides,
  };
}

function emptyResult() {
  return {
    proposals: [],
    errors: [],
    rejected: [],
    truncations: [],
    summary: null,
    model: "test-model",
    pageDecisions: [],
    undecided: [],
  };
}

function completedWeeklyRun(market?: Record<string, unknown>) {
  const news = recentNews();
  return {
    id: "weekly-run-1",
    status: "COMPLETED",
    report: {
      projectId: "proj-1",
      version: 1,
      week: "2026-W45",
      site: { id: "site-1", domain: "atelier-harmonie.example" },
      evidence: { crawl: 1, gsc: 2, knowledge: 3, questionCoverage: 4 },
      evidenceSelection: { notes: [], truncations: [] },
      news: {
        fetched: 1,
        stored: 1,
        omitted: 0,
        items: [{
          provider: news.provider,
          title: news.title,
          url: news.url,
          publishedAt: news.publishedAt,
          excerpt: news.excerpt,
          contentHash: news.contentHash,
        }],
      },
      ...(market ? { market } : {}),
      gaps: [],
      timely: { proposals: [], stored: 0, dropped: [], rejected: [], errors: [], truncations: [], undecided: [], expired: 0, superseded: 0, reason: "existing run" },
    },
  };
}

function recentNews(daysAgo = 5) {
  return {
    provider: "google_news_rss",
    title: "Un atelier de tapisserie ouvre en Normandie",
    url: "https://news.example/atelier",
    publishedAt: new Date(now.getTime() - daysAgo * 86_400_000).toISOString(),
    excerpt: "Une nouvelle exposition.",
    contentHash: "hash-1",
  };
}

function mapReport() {
  return {
    map: {
      siteId: "site-1",
      projectId: "proj-1",
      domain: "atelier-harmonie.example",
      month: "2026-11",
      generatedAt: now.toISOString(),
      locale: { language: "fr", country: "FR" },
      business: { name: "Atelier", services: [], location: null, serviceArea: [], audience: null, differentiators: [] },
      clusters: [{
        slug: "local-normandie",
        name: "Local",
        topicSummary: "",
        intent: "local",
        relevance: "high",
        rationale: "",
        actionHint: "",
        confidence: 0.8,
        metrics: { queries: 1, impressions: 1, clicks: 0, volume: 0, difficulty: null, position: null, aeoQuestions: 0, aeoCited: 0 },
        queries: [],
        pages: [],
        coverage: "strong",
        gaps: [],
      }],
      unmapped: [],
      news: [],
      ai: { available: false, model: null, summary: null, review: null, priorityTopics: [], weakTopics: [], error: null },
      counts: { queries: 0, clusteredQueries: 0, unmappedQueries: 0, pages: 0, news: 0 },
    },
  };
}

function makeDb(options: {
  clusterRows?: Array<Record<string, unknown>>;
  bumpUpdatedAtOnClaim?: boolean;
  topicReport?: Record<string, unknown>;
  mapRevisionValid?: boolean;
} = {}) {
  const state = {
    created: 0,
    updated: 0,
    runs: [] as Array<Record<string, unknown>>,
    expired: [] as Array<Record<string, unknown>>,
    parked: [] as string[],
    opportunityWhere: [] as Array<Record<string, unknown>>,
    runWhere: [] as Array<Record<string, unknown>>,
    runUpdateWhere: [] as Array<Record<string, unknown>>,
    clusterWhere: [] as Array<Record<string, unknown>>,
    retirementWhere: [] as Array<Record<string, unknown>>,
    evidenceWhere: [] as Array<Record<string, unknown>>,
  };
  const db = {
    site: {
      findUnique: async () => ({ id: "site-1", domain: "atelier-harmonie.example", projectId: "proj-1", retiredAt: null }),
    },
    siteProfile: {
      findUnique: async () => ({ language: "fr", topics: [], audience: null, constraints: { market: "France" } }),
    },
    businessKnowledgeDocument: {
      findUnique: async () => ({
        revision: 1,
        acceptedRevision: 1,
        revisions: [{
          revision: 1,
          fields: {
            businessName: { value: "Atelier de l'harmonie" },
            services: { value: ["Restauration de siège", "Restauration d'abat-jour"] },
            location: { value: "Saint-Pierre-en-Port, France" },
            serviceArea: { value: ["Normandie"] },
          },
        }],
      }),
    },
    researchRun: {
      findFirst: async ({ where }: { where: { idempotencyKey?: string } }) => {
        state.runWhere.push(where);
        if (where.idempotencyKey?.startsWith("topic-map:")) {
          return {
            id: "topic-run",
            status: "COMPLETED",
            projectId: "proj-1",
            siteId: "site-1",
            kind: "SEO",
            updatedAt: new Date(now.getTime()),
            report: options.topicReport ?? mapReport(),
          };
        }
        if (where.idempotencyKey?.startsWith("weekly:")) return state.runs[0] ?? null;
        return null;
      },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        state.created += 1;
        const run = { id: "weekly-run-1", ...data };
        state.runs.push(run);
        return run;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        state.updated += 1;
        const run = state.runs.find((entry) => entry.id === where.id);
        if (run) Object.assign(run, data);
        return run ?? { id: where.id, ...data };
      },
      updateMany: async ({ where, data }: { where: { id: string; status?: unknown; updatedAt?: unknown }; data: Record<string, unknown> }) => {
        state.updated += 1;
        state.runUpdateWhere.push(where);
        const run = state.runs.find((entry) => entry.id === where.id);
        if (run && options.bumpUpdatedAtOnClaim && data.status === "RUNNING") {
          run.updatedAt = new Date(now.getTime() + 1);
        }
        if (run && run.status !== where.status) return { count: 0 };
        if (run && where.updatedAt !== undefined && run.updatedAt !== where.updatedAt) return { count: 0 };
        if (run) Object.assign(run, data);
        return { count: run ? 1 : 0 };
      },
    },
    demandMapCluster: {
      findMany: async ({ where }: { where: Record<string, unknown> }) => {
        state.clusterWhere.push(where);
        return [{ id: "cluster-1", slug: "local-normandie" }];
      },
    },
    opportunity: {
      findMany: async ({ where }: { where: Record<string, unknown> }) => {
        state.opportunityWhere.push(where);
        return state.expired;
      },
      updateMany: async ({ where }: { where: { id: { in: string[] } | string; [key: string]: unknown } }) => {
        state.retirementWhere.push(where);
        const ids = typeof where.id === "string" ? [where.id] : where.id.in;
        state.parked.push(...ids);
        return { count: ids.length };
      },
    },
    evidenceRecord: {
      findMany: async ({ where }: { where: Record<string, unknown> & { kind?: unknown } }) => {
        state.evidenceWhere.push(where);
        if (where.kind === "knowledge_fact") return [{ id: "knowledge-1" }, { id: "knowledge-2" }];
        if (where.kind && typeof where.kind === "object") return options.clusterRows ?? [];
        if (where.kind === "keyword_universe_membership") return [{ id: "local-1" }];
        return [{ id: "knowledge-1" }, { id: "knowledge-2" }, { id: "local-1" }];
      },
    },
    $transaction: async <T>(callback: (tx: Record<string, unknown>) => Promise<T>) => callback({
      $queryRaw: async () => options.mapRevisionValid === false ? [] : [{ id: "topic-run" }],
      opportunity: {
        findMany: async ({ where }: { where: Record<string, unknown> }) => {
          state.opportunityWhere.push(where);
          return state.expired;
        },
        updateMany: async ({ where }: { where: { id: { in: string[] } } }) => {
          state.retirementWhere.push(where);
          state.parked.push(...where.id.in);
          return { count: where.id.in.length };
        },
      },
    }),
  };
  return { db, state };
}

function makeDeps(overrides: Partial<WeeklyDeps> = {}): WeeklyDeps {
  return {
    backfill: async () => ({
      projectId: "proj-1",
      crawlEvidence: 10,
      rankEvidence: 20,
      pageEvidence: 5,
      window: { start: "2026-10-01", end: "2026-10-28", days: 28 },
      skipped: [],
    }),
    bridgeKnowledge: async () => ({ document: true, revision: 1, stored: 2, skipped: [] }),
    bridgeCoverage: async () => ({ document: true, questions: 3, stored: 3, keywords: 0, omitted: 0 }),
    fetchNews: async () => [recentNews()],
    fetchMarketResearch: async () => ({ ok: false, gap: "weekly market research feed unavailable in test" }),
    saveNews: async () => [{ id: "source-1" }],
    storeProposals: async (_db, input) => {
      // The focused assertions inspect exactly the active evidence supplied by the draft path.
      return { stored: [{ id: "opp-1", dedupKey: input.proposals[0]?.dedupKey ?? "phase5:timely" }], dropped: [], reproposedClosed: [] };
    },
    // Test double for the drafting call: it keeps the 21-day rule the real
    // call is given, so the weekly flow is exercised without a model.
    draftTimely: async (input) => {
      const fresh = input.news.filter(
        (item) => item.publishedAt && input.now.getTime() - Date.parse(item.publishedAt) <= 21 * 86_400_000
      );
      if (fresh.length === 0) {
        return { proposals: [], errors: ["no news source within 21 days"], rejected: [], truncations: [], summary: null, model: "test-model", pageDecisions: [], undecided: [] };
      }
      return {
        proposals: [
          {
            dedupKey: "phase3:timely:abc",
            lane: "timely" as const,
            kind: "article" as const,
            title: "Réagir à la presse locale",
            summary: "Local press is current.",
            whyNow: `Published ${fresh[0].publishedAt?.slice(0, 10)}.`,
            evidenceRefs: ["knowledge-1"],
            target: { url: "/blog", newAsset: true, section: "news" },
            action: "Write a dated note.",
            expectedOutcome: "A dated, linkable story.",
            effort: "small" as const,
            confidence: "low" as const,
            confidenceReason: "Local query demand is thin.",
            expiresAt: new Date(input.now.getTime() + 20 * 86_400_000).toISOString(),
            topicSlug: "local-normandie",
            sources: [{ title: fresh[0].title, url: fresh[0].url, publishedAt: fresh[0].publishedAt }],
            critique: null,
          },
        ],
        errors: [],
        rejected: [],
        truncations: [],
        summary: "One current local story.",
        model: "test-model",
        pageDecisions: [],
        undecided: [],
      };
    },
    // The monthly review is not part of the weekly contract; auto-attach is
    // exercised against its own fake in monthly-initiative-attach.test.ts.
    attachInitiatives: async () => ({ attached: 0, scanned: 0, ambiguous: 0, initiatives: 0 }),
    ...overrides,
  };
}

describe("weekly refresh", () => {
  it("computes the ISO week key", () => {
    expect(isoWeekKey(now)).toBe("2026-W45");
  });

  it("builds business and event news queries", () => {
    const queries = buildNewsQueriesForSite({
      businessName: "Atelier de l'harmonie",
      services: ["Restauration de siège", "Restauration d'abat-jour"],
      location: "Saint-Pierre-en-Port, France",
      serviceArea: ["Normandie"],
      domain: "atelier-harmonie.example",
      taxonomyQueries: ["Normandie salon artisanat 2026", "Normandie portes ouvertes atelier 2026"],
    });
    expect(queries[0]).toContain("Atelier de l'harmonie");
    // Tenant-specific event searches now come from the approved taxonomy.
    expect(queries.join(" ")).toContain("salon artisanat 2026");
    expect(queries.join(" ")).toContain("portes ouvertes atelier 2026");
    expect(new Set(queries).size).toBe(queries.length);
  });

  it("stores the timely proposal the drafting call returns", async () => {
    const { db } = makeDb();
    const drafted = {
      proposals: [
        {
          dedupKey: "phase3:timely:abc",
          lane: "timely" as const,
          kind: "article" as const,
          title: "Réagir à la presse locale",
          summary: "Local press is current.",
          whyNow: "Published 2026-10-31.",
          evidenceRefs: ["knowledge-1"],
          target: { url: "/blog", newAsset: true, section: "news" },
          action: "Write a dated note.",
          expectedOutcome: "A dated, linkable story.",
          effort: "small" as const,
          confidence: "low" as const,
          confidenceReason: "Local query demand is thin.",
          expiresAt: new Date(now.getTime() + 20 * 86_400_000).toISOString(),
          topicSlug: "local-normandie",
          sources: [{ title: recentNews().title, url: recentNews().url, publishedAt: recentNews().publishedAt }],
          critique: null,
        },
      ],
      errors: [],
      rejected: [],
      truncations: [],
      summary: "One current local story.",
      model: "test-model",
      pageDecisions: [],
      undecided: [],
    };
    const result = await runWeeklyRefresh(
      db as never,
      { siteId: "site-1", mode: "execute", now, approval: "test" },
      makeDeps({ draftTimely: async () => drafted })
    );
    expect(result.timely.proposals).toHaveLength(1);
    expect(result.timely.stored).toBe(1);
  });

  it("records why no timely proposal was drafted", async () => {
    const { db } = makeDb();
    const result = await runWeeklyRefresh(
      db as never,
      { siteId: "site-1", mode: "execute", now, approval: "test" },
      makeDeps({ draftTimely: async () => ({ proposals: [], errors: ["no news source within 21 days"], rejected: [], truncations: [], summary: null, model: "test-model", pageDecisions: [], undecided: [] }) })
    );
    expect(result.timely.proposals).toHaveLength(0);
    expect(result.timely.reason).toMatch(/21 days/);
  });

  it("dry run makes no writes", async () => {
    const { db, state } = makeDb();
    const result = await runWeeklyRefresh(db as never, { siteId: "site-1", mode: "dry-run", now }, makeDeps());
    expect(result.status).toBe("planned");
    expect(state.created).toBe(0);
    expect(state.updated).toBe(0);
    expect(result.queries.length).toBeGreaterThan(0);
  });

  it("refreshes evidence, stores news and a current timely proposal", async () => {
    const { db, state } = makeDb();
    let storedProposals = 0;
    const result = await runWeeklyRefresh(
      db as never,
      { siteId: "site-1", mode: "execute", approval: "weekly-test", now },
      makeDeps({
        storeProposals: async (_db, input) => {
          storedProposals = input.proposals.length;
          return { stored: input.proposals.map((proposal) => ({ id: "opp-1", dedupKey: proposal.dedupKey })), dropped: [], reproposedClosed: [] };
        },
      })
    );
    expect(result.status).toBe("completed");
    expect(result.runId).toBe("weekly-run-1");
    expect(result.evidence.crawl).toBe(10);
    expect(result.news.stored).toBe(1);
    expect(result.timely.proposals).toHaveLength(1);
    expect(result.timely.stored).toBe(1);
    expect(storedProposals).toBe(1);
    expect(state.created).toBe(1);
    expect(state.runs[0]).toMatchObject({ status: "COMPLETED" });
  });

  it("records an empty timely lane when the news is old", async () => {
    const { db } = makeDb();
    const result = await runWeeklyRefresh(
      db as never,
      { siteId: "site-1", mode: "execute", now },
      makeDeps({ fetchNews: async () => [recentNews(25)] })
    );
    expect(result.status).toBe("partial");
    expect(result.timely.proposals).toHaveLength(0);
    expect(result.timely.stored).toBe(0);
    expect(result.timely.errors.length).toBeGreaterThan(0);
    expect(result.timely.reason).toMatch(/21 days/);
  });

  it("parks an expired timely item instead of leaving it on the board", async () => {
    const { db, state } = makeDb();
    state.expired.push({
      id: "opp-old",
      recommendationDecision: {
        schemaVersion: "phase3-v1",
        source: "phase3-topic-map",
        readiness: "actionable",
        lane: "timely",
        kind: "article",
        title: "Old timely item",
        summary: "",
        whyNow: "",
        evidenceRefs: [],
        target: { url: "/blog", newAsset: true, section: null },
        action: "",
        expectedOutcome: "",
        effort: "small",
        confidence: "low",
        expiresAt: "2020-01-01T00:00:00.000Z",
        topicSlug: "local-normandie",
        sources: [],
        critique: null,
      },
    });
    const result = await runWeeklyRefresh(db as never, { siteId: "site-1", mode: "execute", now }, makeDeps());
    expect(result.timely.expired).toBe(1);
    expect(state.parked).toContain("opp-old");
  });

  it("scopes weekly clusters and retirement to the current project and site", async () => {
    const { db, state } = makeDb();
    state.expired.push({ id: "opp-stale", dedupKey: "old-weekly", recommendationDecision: {} });
    const result = await runWeeklyRefresh(
      db as never,
      { siteId: "site-1", mode: "execute", now },
      makeDeps({
        fetchMarketResearch: async () => ({
          ok: true,
          feed: {
            runId: "market-run-1",
            finishedAt: now.toISOString(),
            status: "completed",
            sources: [],
            findings: [],
            rejectedSources: 0,
            rejectedFindings: 0,
          },
        }),
        draftTimely: async () => ({
          proposals: [],
          errors: [],
          rejected: [],
          truncations: [],
          summary: null,
          model: "test-model",
          pageDecisions: [],
          undecided: [],
        }),
      })
    );
    expect(result.status).toBe("completed");
    expect(state.clusterWhere[0]).toMatchObject({ projectId: "proj-1", siteId: "site-1" });
    expect(state.opportunityWhere[0]).toMatchObject({ projectId: "proj-1", siteId: "site-1" });
    expect(state.opportunityWhere[1]).toMatchObject({
      projectId: "proj-1",
      siteId: "site-1",
      detectedBy: "phase5:weekly",
      status: "detected",
    });
    expect(state.retirementWhere[0]).toMatchObject({
      projectId: "proj-1",
      siteId: "site-1",
      detectedBy: "phase5:weekly",
      status: "detected",
      id: { in: ["opp-stale"] },
      updatedAt: { lt: expect.any(Date) },
      site: {
        is: {
          id: "site-1",
          projectId: "proj-1",
          domain: "atelier-harmonie.example",
          retiredAt: null,
          project: { is: { retiredAt: null } },
        },
      },
    });
    expect(result.timely.superseded).toBe(1);
  });

  it("uses active evidence only and gives storage only evidence supplied to drafting", async () => {
    const { db, state } = makeDb();
    let draftIds: string[] = [];
    let storageIds: string[] = [];
    const defaultDraft = makeDeps().draftTimely;
    const result = await runWeeklyRefresh(
      db as never,
      { siteId: "site-1", mode: "execute", now },
      makeDeps({
        draftTimely: async (input) => {
          draftIds = [
            ...input.knowledgeEvidenceIds,
            ...(Object.values(input.evidenceByCluster) as Array<Array<{ id: string }>>).flatMap((items) => items.map((item: { id: string }) => item.id)),
          ];
          return defaultDraft(input);
        },
        storeProposals: async (_db, input) => {
          storageIds = [...input.evidenceIds];
          return { stored: [], dropped: [], reproposedClosed: [] };
        },
      })
    );
    expect(result.status).toBe("completed");
    expect(state.runWhere).toContainEqual(expect.objectContaining({
      projectId: "proj-1", siteId: "site-1", kind: "SEO", status: "COMPLETED",
    }));
    expect(state.evidenceWhere.every((where) => where.site && where.supersededById === null)).toBe(true);
    expect(state.evidenceWhere.some((where) => Object.hasOwn(where, "take"))).toBe(false);
    expect(storageIds).toEqual(draftIds);
  });

  it("does not supersede existing work when drafting has errors, rejections, truncation, or drops", async () => {
    for (const partial of [
      { errors: ["model partial"] },
      { rejected: [{ title: "bad", reason: "invalid" }] },
      { truncations: ["some evidence omitted"] },
      { undecided: ["local-normandie"] },
    ]) {
      const { db, state } = makeDb();
      state.expired.push({ id: "opp-stale", dedupKey: "old-weekly", recommendationDecision: {} });
      const defaultDraft = makeDeps().draftTimely;
      await runWeeklyRefresh(
        db as never,
        { siteId: "site-1", mode: "execute", now },
        makeDeps({
          draftTimely: async (input) => ({ ...await defaultDraft(input), ...partial }),
        })
      );
      expect(state.retirementWhere).toHaveLength(0);
    }

    const { db, state } = makeDb();
    state.expired.push({ id: "opp-stale", dedupKey: "old-weekly", recommendationDecision: {} });
    const defaultDraft = makeDeps().draftTimely;
    await runWeeklyRefresh(
      db as never,
      { siteId: "site-1", mode: "execute", now },
      makeDeps({
        draftTimely: async (input) => defaultDraft(input),
        storeProposals: async () => ({
          stored: [],
          dropped: [{ title: "proposal", reason: "invalid reference" }],
          reproposedClosed: [],
        }),
      })
    );
    expect(state.retirementWhere).toHaveLength(0);
  });

  it("marks an empty-input drafting error partial", async () => {
    const { db, state } = makeDb();
    const result = await runWeeklyRefresh(
      db as never,
      { siteId: "site-1", mode: "execute", now },
      makeDeps({
        fetchNews: async () => [],
        fetchMarketResearch: async () => ({
          ok: true,
          feed: {
            runId: "market-run-1",
            finishedAt: now.toISOString(),
            status: "completed",
            sources: [],
            findings: [],
            rejectedSources: 0,
            rejectedFindings: 0,
          },
        }),
        draftTimely: async () => ({ ...emptyResult(), errors: ["draft failed"] }),
      })
    );
    expect(result.status).toBe("partial");
    expect(state.runs[0]).toMatchObject({ status: "PARTIAL" });
  });

  it("guards expiry and completion against owner edits and inactive site ownership", async () => {
    const { db, state } = makeDb();
    state.expired.push({
      id: "opp-expired",
      detectedBy: "phase5:weekly",
      recommendationDecision: {
        schemaVersion: "phase3-v1",
        source: "phase3-topic-map",
        readiness: "actionable",
        lane: "timely",
        kind: "article",
        title: "Old timely item",
        summary: "",
        whyNow: "",
        evidenceRefs: [],
        target: { url: "/blog", newAsset: true, section: null },
        action: "",
        expectedOutcome: "",
        effort: "small",
        confidence: "low",
        expiresAt: "2026-11-04T00:00:00.000Z",
        topicSlug: "local-normandie",
        sources: [],
        critique: null,
      },
      updatedAt: new Date(now.getTime() - 1000),
    });
    await runWeeklyRefresh(
      db as never,
      { siteId: "site-1", mode: "execute", now },
      makeDeps()
    );
    const expiryWhere = state.retirementWhere.find((where) => where.id === "opp-expired");
    expect(expiryWhere?.updatedAt).toMatchObject({ lt: expect.any(Date) });
    expect(expiryWhere?.site).toMatchObject({
      is: {
        id: "site-1",
        projectId: "proj-1",
        domain: "atelier-harmonie.example",
        retiredAt: null,
        project: { is: { retiredAt: null } },
      },
    });
    expect(state.runUpdateWhere.at(-1)?.site).toMatchObject({
      is: {
        id: "site-1",
        projectId: "proj-1",
        domain: "atelier-harmonie.example",
        retiredAt: null,
        project: { is: { retiredAt: null } },
      },
    });
  });

  it("returns partial metadata, keeps usable proposals and does not automatically repeat the draft", async () => {
    const { db, state } = makeDb();
    const base = makeDeps().draftTimely;
    let draftCalls = 0;
    const result = await runWeeklyRefresh(
      db as never,
      { siteId: "site-1", mode: "execute", now },
      makeDeps({
        draftTimely: async (input) => {
          draftCalls += 1;
          return {
            ...await base(input),
            errors: ["model batch failed"],
            rejected: [{ title: "Bad proposal", reason: "invalid" }],
            truncations: ["one cluster omitted"],
            undecided: ["local-normandie"],
          };
        },
      })
    );

    expect(result.status).toBe("partial");
    expect(result.timely.proposals).toHaveLength(1);
    expect(result.timely.errors).toEqual(["model batch failed"]);
    expect(result.timely.rejected).toEqual([{ title: "Bad proposal", reason: "invalid" }]);
    expect(result.timely.truncations).toEqual(["one cluster omitted"]);
    expect(result.timely.undecided).toEqual(["local-normandie"]);
    const markdown = renderWeeklyReport({
      ...result,
      evidenceSelection: { notes: ["review decision retained"], truncations: ["cluster evidence omitted"] },
      timely: {
        ...result.timely,
        dropped: [{ title: "Dropped", reason: "invalid" }],
      },
    }, "site.example");
    expect(markdown).toContain("review decision retained");
    expect(markdown).toContain("cluster evidence omitted");
    expect(markdown).toContain("model batch failed");
    expect(markdown).toContain("Bad proposal — invalid");
    expect(markdown).toContain("Dropped — invalid");
    expect(markdown).toContain("Undecided topic: local-normandie");
    expect(state.runs[0]).toMatchObject({
      status: "PARTIAL",
      report: {
        timely: {
          proposals: [{ dedupKey: "phase3:timely:abc" }],
          errors: ["model batch failed"],
          rejected: [{ title: "Bad proposal", reason: "invalid" }],
          truncations: ["one cluster omitted"],
          undecided: ["local-normandie"],
        },
      },
    });
    const before = state.updated;
    const existing = await runWeeklyRefresh(db as never, { siteId: "site-1", mode: "execute", now }, makeDeps());
    expect(existing.status).toBe("partial");
    expect(existing.timely.errors).toEqual(["model batch failed"]);
    expect(existing.timely.rejected).toEqual([{ title: "Bad proposal", reason: "invalid" }]);
    expect(existing.timely.truncations).toEqual(["one cluster omitted"]);
    expect(existing.timely.undecided).toEqual(["local-normandie"]);
    expect(draftCalls).toBe(1);
    expect(state.created).toBe(1);
    expect(state.updated).toBe(before);
  });

  it("does not reclaim a RUNNING weekly run", async () => {
    const { db, state } = makeDb();
    state.runs.push({ id: "weekly-run-1", status: "RUNNING", report: null });

    await expect(
      runWeeklyRefresh(db as never, { siteId: "site-1", mode: "execute", now, refresh: true }, makeDeps())
    ).rejects.toThrow(/already running/);
    expect(state.updated).toBe(0);
  });

  it("requires the exact UTC-month topic map identity before drafting", async () => {
    const { db, state } = makeDb();
    let drafted = false;
    await runWeeklyRefresh(
      db as never,
      { siteId: "site-1", mode: "execute", now: new Date("2026-12-01T00:15:00Z") },
      makeDeps({
        draftTimely: async () => {
          drafted = true;
          return emptyResult();
        },
      })
    );

    expect(state.runWhere).toContainEqual(expect.objectContaining({
      idempotencyKey: "topic-map:site-1:2026-12",
      projectId: "proj-1",
      siteId: "site-1",
      kind: "SEO",
      status: "COMPLETED",
    }));
    expect(drafted).toBe(false);
  });

  it("rejects a completed map for another domain before weekly drafting", async () => {
    const topicReport = mapReport();
    topicReport.map.domain = "other.example";
    const { db } = makeDb({ topicReport });
    let drafted = false;
    await runWeeklyRefresh(
      db as never,
      { siteId: "site-1", mode: "execute", now },
      makeDeps({
        draftTimely: async () => {
          drafted = true;
          return emptyResult();
        },
      })
    );
    expect(drafted).toBe(false);
  });

  it("revalidates map identity before storing or superseding after inference", async () => {
    const options: { mapRevisionValid?: boolean } = { mapRevisionValid: true };
    const { db, state } = makeDb(options);
    const defaultDraft = makeDeps().draftTimely;
    let storeCalls = 0;
    await expect(
      runWeeklyRefresh(
        db as never,
        { siteId: "site-1", mode: "execute", now },
        makeDeps({
          fetchMarketResearch: async () => ({
            ok: true,
            feed: {
              runId: "market-run-1",
              finishedAt: now.toISOString(),
              status: "completed",
              sources: [],
              findings: [],
              rejectedSources: 0,
              rejectedFindings: 0,
            },
          }),
          draftTimely: async (input) => {
            const result = await defaultDraft(input);
            options.mapRevisionValid = false;
            return result;
          },
          storeProposals: async (_db, input) => {
            storeCalls += 1;
            await input.checkRevision?.({ $queryRaw: async () => [] } as never);
            return { stored: [], dropped: [], reproposedClosed: [] };
          },
        })
      )
    ).rejects.toThrow(/topic map changed/);

    expect(storeCalls).toBe(1);
    expect(state.retirementWhere).toHaveLength(0);
  });

  it("revalidates map identity inside the supersession transaction", async () => {
    const options: { mapRevisionValid?: boolean } = { mapRevisionValid: true };
    const { db, state } = makeDb(options);
    state.expired.push({ id: "opp-stale", dedupKey: "old-weekly", recommendationDecision: {} });
    await expect(
      runWeeklyRefresh(
        db as never,
        { siteId: "site-1", mode: "execute", now },
        makeDeps({
          fetchMarketResearch: async () => ({
            ok: true,
            feed: {
              runId: "market-run-1",
              finishedAt: now.toISOString(),
              status: "completed",
              sources: [],
              findings: [],
              rejectedSources: 0,
              rejectedFindings: 0,
            },
          }),
          draftTimely: async () => {
            options.mapRevisionValid = false;
            return emptyResult();
          },
        })
      )
    ).rejects.toThrow(/topic map changed/);
    expect(state.retirementWhere).toHaveLength(0);
  });

  it("reports cluster-evidence omissions and persists the draft as partial", async () => {
    const clusterRows = Array.from({ length: 13 }, (_, index) => ({
      id: `competitor-${index}`,
      kind: "competitor_rank",
      dimensions: {
        query: `query ${index}`,
        cluster: "local-normandie",
        domain: `competitor-${index}.example`,
        rankAbsolute: index + 1,
      },
      metrics: {},
      observedAt: now,
    }));
    const { db, state } = makeDb({ clusterRows });
    const result = await runWeeklyRefresh(
      db as never,
      { siteId: "site-1", mode: "execute", now },
      makeDeps({ draftTimely: async () => emptyResult() })
    );

    expect(result.evidenceSelection.truncations).toContainEqual(
      expect.stringMatching(/queries with competitor data were not sent/)
    );
    expect(result.gaps).not.toContainEqual(expect.stringMatching(/cluster evidence omitted/));
    expect(state.runs[0]).toMatchObject({ status: "PARTIAL" });
    expect(state.retirementWhere).toHaveLength(0);
    expect((state.runs[0].report as { evidenceSelection: { truncations: string[] } }).evidenceSelection.truncations).toContainEqual(
      expect.stringMatching(/queries with competitor data were not sent/)
    );
  });

  it("renders every news item and one total stored count", () => {
    const base = completedWeeklyRun();
    const result = {
      ...base,
      status: "completed" as const,
      week: "2026-W45",
      queries: [],
      evidence: { crawl: 0, gsc: 0, knowledge: 0, questionCoverage: 0 },
      news: {
        fetched: 20,
        stored: 20,
        omitted: 0,
        items: Array.from({ length: 20 }, (_, index) => ({
          provider: "rss",
          title: `News item ${index + 1}`,
          url: `https://example.test/${index + 1}`,
          publishedAt: null,
          excerpt: null,
          contentHash: null,
        })),
      },
      market: {
        status: "skipped" as const,
        runId: null,
        finishedAt: null,
        sourceCount: 0,
        findingCount: 0,
        usedSourceCount: 0,
        usedFindingCount: 0,
        gap: null,
        findings: [],
        notes: [],
      },
      gaps: [],
      evidenceSelection: { notes: [], truncations: [] },
      timely: {
        proposals: [],
        stored: 1,
        dropped: [],
        rejected: [],
        errors: [],
        truncations: [],
        undecided: [],
        expired: 0,
        superseded: 0,
        reason: null,
      },
      initiatives: { attached: 0, ambiguous: 0 },
    } as never;
    const markdown = renderWeeklyReport(result, "site.example");
    expect(markdown).toContain("News item 20");
    expect(markdown.match(/Stored proposals:/g)).toHaveLength(1);
    expect(markdown).not.toContain("  - Stored:");
  });

  it("reports failed weekly source coverage and keeps pending work", async () => {
    const { db, state } = makeDb();
    state.expired.push({ id: "opp-stale", dedupKey: "old-weekly", recommendationDecision: {} });
    let calls = 0;
    const result = await runWeeklyRefresh(
      db as never,
      { siteId: "site-1", mode: "execute", now },
      makeDeps({
        fetchNews: async () => {
          calls += 1;
          if (calls === 1) throw new Error("offline source");
          return [recentNews()];
        },
      })
    );
    expect(result.status).toBe("completed");
    expect(result.gaps).toContainEqual(expect.stringMatching(/weekly news queries failed; source coverage is incomplete/));
    expect(state.retirementWhere).toHaveLength(0);
    expect(result.timely.proposals).toHaveLength(1);
  });

  it("keeps a completed-with-gaps market collection visible and does not supersede", async () => {
    const { db, state } = makeDb();
    state.expired.push({ id: "opp-stale", dedupKey: "old-weekly", recommendationDecision: {} });
    const result = await runWeeklyRefresh(
      db as never,
      { siteId: "site-1", mode: "execute", now },
      makeDeps({
        fetchMarketResearch: async () => ({
          ok: true,
          feed: {
            runId: "market-run-1",
            finishedAt: now.toISOString(),
            status: "completed_with_gaps",
            sources: [],
            findings: [],
            rejectedSources: 0,
            rejectedFindings: 0,
          },
        }),
      })
    );
    expect(result.gaps).toContainEqual(expect.stringMatching(/completed with gaps/));
    expect(state.retirementWhere).toHaveLength(0);
  });

  it("returns an existing weekly run without redoing the work", async () => {
    const { db, state } = makeDb();
    const cached = completedWeeklyRun();
    const report = cached.report as Record<string, unknown>;
    state.runs.push({ ...cached, report: { ...report, evidence: { crawl: 1, gsc: 2, knowledge: 3, questionCoverage: 4 }, timely: { proposals: [], stored: 0, dropped: [], rejected: [], errors: [], truncations: [], undecided: [], expired: 0, superseded: 0, reason: "old" } } });
    let backfills = 0;
    const result = await runWeeklyRefresh(
      db as never,
      { siteId: "site-1", mode: "execute", now },
      makeDeps({ backfill: async () => { backfills += 1; return { projectId: "proj-1", crawlEvidence: 0, rankEvidence: 0, pageEvidence: 0, window: null, skipped: [] }; } })
    );
    expect(result.status).toBe("existing");
    expect(backfills).toBe(0);
    expect(result.evidence.crawl).toBe(1);
  });

  it("refuses a refresh claim if updatedAt changed after the run was read", async () => {
    const { db, state } = makeDb({ bumpUpdatedAtOnClaim: true });
    const existing = { ...completedWeeklyRun(), updatedAt: new Date(now.getTime()) };
    state.runs.push(existing);

    await expect(
      runWeeklyRefresh(db as never, { siteId: "site-1", mode: "execute", now, refresh: true }, makeDeps())
    ).rejects.toThrow(/ownership or status changed/);
    expect(state.runs[0].status).toBe("COMPLETED");
  });

  it("reads the platform weekly market feed with bearer auth, no redirects and a timeout, before RSS", async () => {
    process.env.HEADLESS_PLATFORM_URL = "https://platform.example/";
    process.env.PLATFORM_INTERNAL_TOKEN = "platform-secret";
    const feed = platformFeed();
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(feed), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const base = makeDeps();
    const { db } = makeDb();
    let savedSources: Array<{ provider: string; url: string; publishedAt?: string; contentHash: string; metadata?: Record<string, unknown> }> = [];
    type DraftCall = Parameters<WeeklyDeps["draftTimely"]>[0];
    const captured: { draft: DraftCall | null } = { draft: null };
    const result = await runWeeklyRefresh(
      db as never,
      { siteId: "site-1", mode: "execute", approval: "weekly-test", now },
      makeDeps({
        fetchMarketResearch: undefined,
        fetchNews: async () => [recentNews()],
        saveNews: async (_runId, sources) => {
          savedSources = sources as typeof savedSources;
          return sources.map((_source, index) => ({ id: `source-${index + 1}` }));
        },
        draftTimely: async (input) => {
          captured.draft = input;
          return base.draftTimely(input);
        },
      })
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(calledUrl).toBe("https://platform.example/api/internal/platform/sites/site-1/market-research");
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("manual");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer platform-secret");
    expect(init.signal).toBeInstanceOf(AbortSignal);

    expect(savedSources).toHaveLength(2);
    expect(savedSources[0]).toMatchObject({
      provider: "market_research",
      url: "https://market.example/prices-rise",
      publishedAt: "2026-11-03T08:30:00Z",
      contentHash: "sha256:market-hash-1",
    });
    expect(savedSources[0].metadata).toMatchObject({
      source_id: "market-src-1",
      origin: "platform_market_research",
      runId: "market-run-1",
      finishedAt: feed.finishedAt,
      status: "completed",
      finding_ids: ["market-finding-1"],
    });
    expect(savedSources.map((source) => source.url)).toEqual([
      "https://market.example/prices-rise",
      recentNews().url,
    ]);

    expect(captured.draft?.news.map((item) => item.url)).toEqual([
      "https://market.example/prices-rise",
      recentNews().url,
    ]);
    expect(captured.draft?.news[0]).toMatchObject({
      title: "Market prices rise this week",
      publishedAt: "2026-11-03T08:30:00Z",
      excerpt: "Literal quote from the market article.",
    });
    expect(captured.draft?.marketFindings).toEqual([{
      findingId: "market-finding-1",
      statement: "The model read the market as tightening supply.",
      sourceIds: ["market-src-1"],
      sources: [{
        sourceId: "market-src-1",
        url: "https://market.example/prices-rise",
        title: "Market prices rise this week",
        publishedAt: "2026-11-03T08:30:00Z",
      }],
    }]);
    expect(result.market).toMatchObject({
      status: "completed",
      runId: "market-run-1",
      finishedAt: feed.finishedAt,
      sourceCount: 1,
      findingCount: 1,
      usedSourceCount: 1,
      usedFindingCount: 1,
      gap: null,
    });
    expect(result.gaps).toEqual([]);
    expect(result.timely.proposals).toHaveLength(1);
    expect(result.timely.stored).toBe(1);
  });

  it("rejects a stale or wrong-site feed but still runs the existing weekly work", async () => {
    process.env.HEADLESS_PLATFORM_URL = "https://platform.example";
    process.env.PLATFORM_INTERNAL_TOKEN = "platform-secret";
    const stale = platformFeed({ finishedAt: new Date(now.getTime() - 9 * 86_400_000).toISOString() });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(stale), {
      status: 200,
      headers: { "content-type": "application/json" },
    })));
    const { db } = makeDb();
    let saved: Array<{ provider: string; url: string }> = [];
    const result = await runWeeklyRefresh(
      db as never,
      { siteId: "site-1", mode: "execute", approval: "weekly-test", now },
      makeDeps({
        fetchMarketResearch: undefined,
        fetchNews: async () => [recentNews()],
        saveNews: async (_runId, sources) => {
          saved = sources;
          return sources.map((_source, index) => ({ id: `source-${index + 1}` }));
        },
      })
    );

    expect(result.status).toBe("completed");
    expect(result.market.status).toBe("unavailable");
    expect(result.market.gap).toMatch(/8 days/);
    expect(result.gaps).toEqual([result.market.gap]);
    expect(saved.map((source) => source.url)).toEqual([recentNews().url]);
    expect(result.news.stored).toBe(1);
    expect(result.timely.proposals).toHaveLength(1);
    expect(result.timely.stored).toBe(1);

    const wrongSite = await fetchPlatformWeeklyMarketResearch({
      siteId: "site-1",
      now,
      baseUrl: "https://platform.example",
      token: "platform-secret",
      fetchImpl: (async () => new Response(JSON.stringify(platformFeed({ siteId: "site-2" })), { status: 200 })) as unknown as typeof fetch,
    });
    expect(wrongSite.ok).toBe(false);
    if (!wrongSite.ok) expect(wrongSite.gap).toMatch(/site/);
  });

  it("reports a missing market feed as an explicit gap and still runs weekly work", async () => {
    delete process.env.HEADLESS_PLATFORM_URL;
    delete process.env.PLATFORM_INTERNAL_TOKEN;
    const fetchMock = vi.fn(async () => {
      throw new Error("must not be called without configuration");
    });
    vi.stubGlobal("fetch", fetchMock);
    const { db } = makeDb();
    const result = await runWeeklyRefresh(
      db as never,
      { siteId: "site-1", mode: "execute", approval: "weekly-test", now },
      makeDeps({ fetchMarketResearch: undefined })
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.status).toBe("completed");
    expect(result.market.status).toBe("unavailable");
    expect(result.market.gap).toMatch(/not configured/);
    expect(result.gaps).toEqual([result.market.gap]);
    expect(result.news.stored).toBe(1);
    expect(result.timely.stored).toBe(1);
  });

  it("dedupes market and RSS sources and binds only findings whose cited sources survive", async () => {
    process.env.HEADLESS_PLATFORM_URL = "https://platform.example";
    process.env.PLATFORM_INTERNAL_TOKEN = "platform-secret";
    const feed = platformFeed({
      sources: [
        {
          sourceId: "s1",
          url: "https://news.example/story?utm_source=weekly",
          title: "Market story",
          excerpt: "Literal market excerpt.",
          publishedAt: "2026-11-03T08:30:00Z",
          contentHash: "h1",
        },
        {
          sourceId: "s2",
          url: "https://NEWS.example/story/",
          title: "Same story duplicate URL",
          excerpt: "Duplicate URL.",
          publishedAt: "2026-11-02T08:30:00Z",
          contentHash: "h2",
        },
        {
          sourceId: "s3",
          url: "https://other.example/copy",
          title: "Same content hash",
          excerpt: "Duplicate hash.",
          publishedAt: "2026-11-02T08:30:00Z",
          contentHash: "h1",
        },
        {
          sourceId: "s4",
          url: "https://market.example/undated",
          title: "Market note without a date",
          excerpt: "No date supplied.",
          publishedAt: null,
          contentHash: "h4",
        },
      ],
      findings: [
        { findingId: "f1", statement: "Bound model finding.", sourceIds: ["s1"] },
        { findingId: "f2", statement: "Cites a missing source.", sourceIds: ["missing"] },
        { findingId: "f3", statement: "Cites a source removed by dedupe.", sourceIds: ["s2"] },
      ],
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(feed), {
      status: 200,
      headers: { "content-type": "application/json" },
    })));
    const { db } = makeDb();
    const base = makeDeps();
    let saved: Array<{ provider: string; url: string; metadata?: Record<string, unknown> }> = [];
    type DraftCall = Parameters<WeeklyDeps["draftTimely"]>[0];
    const captured: { draft: DraftCall | null } = { draft: null };
    const result = await runWeeklyRefresh(
      db as never,
      { siteId: "site-1", mode: "execute", approval: "weekly-test", now },
      makeDeps({
        fetchMarketResearch: undefined,
        fetchNews: async () => [
          { ...recentNews(), url: "https://news.example/story/", contentHash: "h-rss-1", title: "RSS duplicate" },
          { ...recentNews(), url: "https://rss.example/unique", contentHash: "h-rss-2", title: "RSS unique" },
        ],
        saveNews: async (_runId, sources) => {
          saved = sources;
          return sources.map((_source, index) => ({ id: `source-${index + 1}` }));
        },
        draftTimely: async (input) => {
          captured.draft = input;
          return base.draftTimely(input);
        },
      })
    );

    expect(saved.map((source) => source.url)).toEqual([
      "https://news.example/story?utm_source=weekly",
      "https://market.example/undated",
      "https://rss.example/unique",
    ]);
    expect(saved.map((source) => source.provider)).toEqual([
      "market_research",
      "market_research",
      "google_news_rss",
    ]);
    expect(saved[0].metadata?.finding_ids).toEqual(["f1"]);
    expect(saved[1].metadata?.finding_ids).toEqual([]);
    expect(captured.draft?.marketFindings).toHaveLength(1);
    expect(captured.draft?.marketFindings?.[0]).toMatchObject({ findingId: "f1", sourceIds: ["s1"] });
    expect(captured.draft?.news.map((item) => item.url)).toEqual([
      "https://news.example/story?utm_source=weekly",
      "https://market.example/undated",
      "https://rss.example/unique",
    ]);
    expect(result.news.fetched).toBe(6);
    expect(result.news.stored).toBe(3);
    expect(result.news.omitted).toBe(3);
    expect(result.market.sourceCount).toBe(4);
    expect(result.market.findingCount).toBe(2);
    expect(result.market.usedSourceCount).toBe(2);
    expect(result.market.usedFindingCount).toBe(1);
    expect(result.market.notes?.join(" ")).toMatch(/invalid/);
    expect(result.market.notes?.join(" ")).toMatch(/outside the weekly bound/);
  });

  it("bounds market and RSS sources together at 20, with market evidence first", async () => {
    process.env.HEADLESS_PLATFORM_URL = "https://platform.example";
    process.env.PLATFORM_INTERNAL_TOKEN = "platform-secret";
    const feed = platformFeed({
      sources: Array.from({ length: 20 }, (_, index) => ({
        sourceId: `m-${index}`,
        url: `https://market.example/${index}`,
        title: `Market ${index}`,
        excerpt: `Excerpt ${index}`,
        publishedAt: "2026-11-03T08:30:00Z",
        contentHash: `mh-${index}`,
      })),
      findings: [],
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(feed), { status: 200 })));
    const { db } = makeDb();
    let saved: Array<{ provider: string; url: string }> = [];
    const result = await runWeeklyRefresh(
      db as never,
      { siteId: "site-1", mode: "execute", approval: "weekly-test", now },
      makeDeps({
        fetchMarketResearch: undefined,
        fetchNews: async () => [recentNews()],
        saveNews: async (_runId, sources) => {
          saved = sources;
          return sources.map((_source, index) => ({ id: `source-${index + 1}` }));
        },
      })
    );

    expect(saved).toHaveLength(20);
    expect(saved.every((source) => source.provider === "market_research")).toBe(true);
    expect(saved[0].url).toBe("https://market.example/0");
    expect(saved.some((source) => source.url === recentNews().url)).toBe(false);
    expect(result.news.items).toHaveLength(20);
    expect(result.news.fetched).toBe(21);
    expect(result.news.stored).toBe(20);
    expect(result.news.omitted).toBe(1);
  });

  it("preserves a missing published date as null and never treats the source as new", async () => {
    const { db } = makeDb();
    const base = makeDeps();
    let saved: Array<{ publishedAt?: string }> = [];
    type DraftCall = Parameters<WeeklyDeps["draftTimely"]>[0];
    const captured: { draft: DraftCall | null } = { draft: null };
    const result = await runWeeklyRefresh(
      db as never,
      { siteId: "site-1", mode: "execute", approval: "weekly-test", now },
      makeDeps({
        fetchMarketResearch: async () => ({
          ok: true,
          feed: {
            runId: "market-run-1",
            finishedAt: new Date(now.getTime() - 86_400_000).toISOString(),
            status: "completed",
            sources: [{
              sourceId: "undated",
              url: "https://market.example/undated",
              title: "Undated market item",
              excerpt: "No publication date.",
              publishedAt: null,
              contentHash: "undated-hash",
            }],
            findings: [],
            rejectedSources: 0,
            rejectedFindings: 0,
          },
        }),
        fetchNews: async () => [],
        saveNews: async (_runId, sources) => {
          saved = sources;
          return sources.map((_source, index) => ({ id: `source-${index + 1}` }));
        },
        draftTimely: async (input) => {
          captured.draft = input;
          return base.draftTimely(input);
        },
      })
    );

    expect(saved).toHaveLength(1);
    expect(saved[0].publishedAt).toBeUndefined();
    expect(result.news.items[0].publishedAt).toBeNull();
    expect(captured.draft?.news[0].publishedAt).toBeNull();
    expect(result.timely.proposals).toHaveLength(0);
    expect(result.timely.reason).toMatch(/21 days/);
  });

  it("dry run makes no network call, including the platform market read", async () => {
    process.env.HEADLESS_PLATFORM_URL = "https://platform.example";
    process.env.PLATFORM_INTERNAL_TOKEN = "platform-secret";
    const fetchMock = vi.fn(async () => {
      throw new Error("dry run must not touch the network");
    });
    vi.stubGlobal("fetch", fetchMock);
    const { db, state } = makeDb();
    const result = await runWeeklyRefresh(
      db as never,
      { siteId: "site-1", mode: "dry-run", now },
      makeDeps({ fetchMarketResearch: undefined })
    );
    expect(result.status).toBe("planned");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.market.status).toBe("skipped");
    expect(result.market.gap).toBeNull();
    expect(result.gaps).toEqual([]);
    expect(state.created).toBe(0);
    expect(state.updated).toBe(0);
  });

  it("does not follow redirects and times out the platform market read", async () => {
    const redirectFetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, {
      status: 302,
      headers: { location: "https://elsewhere.example/market" },
    }));
    const redirected = await fetchPlatformWeeklyMarketResearch({
      siteId: "site-1",
      now,
      baseUrl: "https://platform.example",
      token: "platform-secret",
      fetchImpl: redirectFetch as unknown as typeof fetch,
    });
    expect(redirected.ok).toBe(false);
    if (!redirected.ok) expect(redirected.gap).toMatch(/redirect/i);
    const redirectInit = redirectFetch.mock.calls[0][1] as unknown as RequestInit;
    expect(redirectInit.redirect).toBe("manual");
    expect((redirectInit.headers as Record<string, string>).Authorization).toBe("Bearer platform-secret");

    const timeoutFetch = vi.fn(async (_url: string, _init?: RequestInit) => {
      const error = new Error("aborted");
      error.name = "TimeoutError";
      throw error;
    });
    const timedOut = await fetchPlatformWeeklyMarketResearch({
      siteId: "site/with space",
      now,
      baseUrl: "https://platform.example/",
      token: "platform-secret",
      fetchImpl: timeoutFetch as unknown as typeof fetch,
    });
    expect(timeoutFetch.mock.calls[0][0]).toBe(
      "https://platform.example/api/internal/platform/sites/site%2Fwith%20space/market-research"
    );
    const timeoutInit = timeoutFetch.mock.calls[0][1] as unknown as RequestInit;
    expect(timeoutInit.signal).toBeInstanceOf(AbortSignal);
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) expect(timedOut.gap).toMatch(/timed out/i);

    const failed = await fetchPlatformWeeklyMarketResearch({
      siteId: "site-1",
      now,
      baseUrl: "https://platform.example",
      token: "platform-secret",
      fetchImpl: (async () => new Response("{}", { status: 503 })) as unknown as typeof fetch,
    });
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.gap).toMatch(/HTTP 503/);
  });

  it("accepts a feed at the 8-day boundary and rejects one just past it", async () => {
    const boundary = new Date(now.getTime() - 8 * 86_400_000).toISOString();
    const accepted = await fetchPlatformWeeklyMarketResearch({
      siteId: "site-1",
      now,
      baseUrl: "https://platform.example",
      token: "platform-secret",
      fetchImpl: (async () => new Response(JSON.stringify(platformFeed({ finishedAt: boundary })), { status: 200 })) as unknown as typeof fetch,
    });
    expect(accepted.ok).toBe(true);

    const stale = new Date(now.getTime() - 8 * 86_400_000 - 1).toISOString();
    const rejected = await fetchPlatformWeeklyMarketResearch({
      siteId: "site-1",
      now,
      baseUrl: "https://platform.example",
      token: "platform-secret",
      fetchImpl: (async () => new Response(JSON.stringify(platformFeed({ finishedAt: stale })), { status: 200 })) as unknown as typeof fetch,
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.gap).toMatch(/8 days/);
  });

  it("rechecks a completed run once for a late current-week market feed and reuses that run", async () => {
    const { db, state } = makeDb();
    state.runs.push(completedWeeklyRun());
    const feed = platformFeed();
    const marketReader = vi.fn(async () => ({ ok: true as const, feed: {
      runId: feed.runId,
      finishedAt: feed.finishedAt,
      status: feed.status,
      sources: feed.sources.map((source) => ({
        sourceId: source.sourceId,
        url: source.url,
        title: source.title,
        excerpt: source.excerpt,
        publishedAt: source.publishedAt,
        contentHash: source.contentHash,
      })),
      findings: feed.findings,
      rejectedSources: 0,
      rejectedFindings: 0,
    } }));
    const fetchNews = vi.fn(async () => [recentNews()]);
    const saveNews = vi.fn(async (_runId: string, sources: Array<{ url: string; provider: string }>) =>
      sources.map((_source, index) => ({ id: `source-${index + 1}` }))
    );
    const base = makeDeps();
    type DraftCall = Parameters<WeeklyDeps["draftTimely"]>[0];
    const captured: { draft: DraftCall | null } = { draft: null };
    const deps = makeDeps({
      fetchMarketResearch: marketReader,
      fetchNews,
      saveNews,
      draftTimely: async (input) => {
        captured.draft = input;
        return base.draftTimely(input);
      },
    });

    const result = await runWeeklyRefresh(
      db as never,
      { siteId: "site-1", mode: "execute", approval: "weekly-retry", now },
      deps
    );

    expect(marketReader).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("completed");
    expect(result.runId).toBe("weekly-run-1");
    expect(state.created).toBe(0);
    expect(state.updated).toBeGreaterThan(0);
    expect(state.runs[0]).toMatchObject({ id: "weekly-run-1", status: "COMPLETED" });
    expect((state.runs[0].report as { market?: { runId?: string } }).market?.runId).toBe("market-run-1");
    expect(saveNews).toHaveBeenCalledTimes(1);
    const savedSources = saveNews.mock.calls[0][1] as Array<{ url: string; provider: string; contentHash?: string }>;
    expect(new Set(savedSources.map((source) => source.url)).size).toBe(savedSources.length);
    expect(new Set(savedSources.map((source) => source.contentHash)).size).toBe(savedSources.length);
    expect(savedSources[0]).toMatchObject({
      provider: "market_research",
      url: "https://market.example/prices-rise",
    });
    expect(captured.draft?.news[0].url).toBe("https://market.example/prices-rise");
    expect(captured.draft?.marketFindings).toHaveLength(1);

    // The refreshed report now carries this week's market run, so a second
    // execute reads it back without touching the feed again.
    const marketCalls = marketReader.mock.calls.length;
    const newsCalls = fetchNews.mock.calls.length;
    const again = await runWeeklyRefresh(
      db as never,
      { siteId: "site-1", mode: "execute", approval: "weekly-retry", now },
      deps
    );
    expect(again.status).toBe("existing");
    expect(again.runId).toBe("weekly-run-1");
    expect(marketReader.mock.calls.length).toBe(marketCalls);
    expect(fetchNews.mock.calls.length).toBe(newsCalls);
  });

  it("leaves a completed run unchanged when the rechecked feed is missing, same, or older", async () => {
    for (const scenario of ["missing", "same", "older"] as const) {
      const { db, state } = makeDb();
      const existingMarket = scenario === "missing"
        ? undefined
        : {
            status: "completed",
            runId: "old-run",
            finishedAt: new Date(now.getTime() - 4 * 86_400_000).toISOString(), // previous ISO week
            sourceCount: 1,
            findingCount: 0,
            usedSourceCount: 1,
            usedFindingCount: 0,
            gap: null,
            findings: [],
            notes: [],
          };
      state.runs.push(completedWeeklyRun(existingMarket));
      const marketReader = vi.fn(async () => {
        if (scenario === "missing") return { ok: false as const, gap: "platform down" };
        const feed = platformFeed({
          runId: scenario === "same" ? "old-run" : "older-run",
          finishedAt: scenario === "same"
            ? new Date(now.getTime() - 1 * 86_400_000).toISOString()
            : new Date(now.getTime() - 5 * 86_400_000).toISOString(),
        });
        return { ok: true as const, feed: {
          runId: feed.runId,
          finishedAt: feed.finishedAt,
          status: feed.status,
          sources: feed.sources,
          findings: feed.findings,
          rejectedSources: 0,
          rejectedFindings: 0,
        } };
      });
      const fetchNews = vi.fn(async () => [recentNews()]);
      const saveNews = vi.fn(async () => [{ id: "source-1" }]);
      const result = await runWeeklyRefresh(
        db as never,
        { siteId: "site-1", mode: "execute", approval: "weekly-retry", now },
        makeDeps({ fetchMarketResearch: marketReader, fetchNews, saveNews })
      );

      expect(marketReader).toHaveBeenCalledTimes(1);
      expect(result.status).toBe("existing");
      expect(result.runId).toBe("weekly-run-1");
      expect(result.evidence.crawl).toBe(1);
      expect(result.news.items).toHaveLength(1);
      expect(state.created).toBe(0);
      expect(state.updated).toBe(0);
      expect(fetchNews).not.toHaveBeenCalled();
      expect(saveNews).not.toHaveBeenCalled();
    }
  });

  it("does no market read on dry run or when the completed report already has this week's feed", async () => {
    const currentMarket = {
      status: "completed",
      runId: "market-run-1",
      finishedAt: new Date(now.getTime() - 1 * 86_400_000).toISOString(),
      sourceCount: 1,
      findingCount: 1,
      usedSourceCount: 1,
      usedFindingCount: 1,
      gap: null,
      findings: [],
      notes: [],
    };
    const stored = makeDb();
    stored.state.runs.push(completedWeeklyRun(currentMarket));
    const storedReader = vi.fn(async () => ({ ok: false as const, gap: "must not be called" }));
    const storedResult = await runWeeklyRefresh(
      stored.db as never,
      { siteId: "site-1", mode: "execute", now },
      makeDeps({ fetchMarketResearch: storedReader })
    );
    expect(storedResult.status).toBe("existing");
    expect(storedReader).not.toHaveBeenCalled();
    expect(stored.state.updated).toBe(0);

    const dry = makeDb();
    dry.state.runs.push(completedWeeklyRun());
    const dryReader = vi.fn(async () => ({ ok: false as const, gap: "must not be called" }));
    const dryResult = await runWeeklyRefresh(
      dry.db as never,
      { siteId: "site-1", mode: "dry-run", now },
      makeDeps({ fetchMarketResearch: dryReader })
    );
    expect(dryResult.status).toBe("existing");
    expect(dryReader).not.toHaveBeenCalled();
    expect(dry.state.updated).toBe(0);
  });
});
