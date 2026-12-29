import { describe, expect, it, vi } from "vitest";

import {
  BundleApprovalError,
  BundleCapError,
  BundleCredentialsError,
  buildNewsQueries,
  planPaidCalls,
  rankQueries,
  resolveBundleCaps,
  resolveBundleLocale,
  selectQueriesForBundle,
  selectSerpQueries,
  commercialIntentScore,
  runMonthlyBundle,
  selectAeoQuestions,
  withinBundleCap,
  type BundleDeps,
} from "@/lib/research/monthly-bundle";

type RunRow = {
  id: string;
  siteId: string;
  projectId: string;
  status: string;
  idempotencyKey: string;
  title: string;
  brief: unknown;
  report: unknown;
  costMicros: number;
  sourceCount: number;
  findingCount: number;
  actionCount: number;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  errorCode: string | null;
};

type State = {
  runs: RunRow[];
  evidence: Array<{
    id: string;
    kind: string;
    observedAt: Date;
    dimensions: unknown;
    metrics: unknown;
    rawResponseId?: string | null;
    rawResponse?: unknown;
  }>;
  reservations: Array<{ status: string; amountMicros: bigint; actualCostMicros: bigint | null }>;
  creates: number;
};

function makeState(): State {
  return { runs: [], evidence: [], reservations: [], creates: 0 };
}

function makeDb(state: State, options: { coverage?: unknown[] } = {}) {
  const site = {
    id: "site-1",
    domain: "atelier.example",
    projectId: "proj-1",
    retiredAt: null,
  };
  const profile = {
    language: "fr",
    topics: ["luminaires artisanaux"],
    audience: "Particuliers",
    constraints: { market: "France, Normandie" },
  };
  const knowledge = {
    revision: 1,
    acceptedRevision: 1,
    revisions: [
      {
        revision: 1,
        createdAt: new Date("2026-11-01T00:00:00Z"),
        fields: {
          businessName: { value: "Atelier Test" },
          location: { value: "Saint-Pierre-en-Port, France" },
          services: { value: ["Restauration de siège", "Restauration d'abat-jour"] },
        },
      },
    ],
  };
  const ranks = Array.from({ length: 40 }, (_, index) => ({
    dimensions: { query: `query ${index + 1}`, windowRole: "current" },
    metrics: { "first_party:impressions": { value: 1_000 - index * 10 } },
  }));
  const coverage = options.coverage ?? [
    { dimensions: { question: "How does Atelier Test compare with other providers?", intent: "comparison" } },
    { dimensions: { question: "comment réparer un abat jour", intent: "how" } },
  ];

  return {
    site: {
      findUnique: async () => site,
    },
    siteProfile: {
      findUnique: async () => profile,
    },
    businessKnowledgeDocument: {
      findUnique: async () => knowledge,
    },
    evidenceRecord: {
      findMany: async (args: { where: { kind: string; observedAt?: { gte?: Date } } }) => {
        const { kind, observedAt } = args.where;
        if (kind === "keyword_rank") return ranks;
        if (kind === "question_coverage") return coverage;
        return state.evidence.filter(
          (row) =>
            row.kind === kind &&
            (!observedAt?.gte || row.observedAt.getTime() >= observedAt.gte.getTime())
        );
      },
      groupBy: async () => {
        const counts = new Map<string, number>();
        for (const row of state.evidence) counts.set(row.kind, (counts.get(row.kind) ?? 0) + 1);
        return [...counts.entries()].map(([kind, count]) => ({ kind, _count: { _all: count } }));
      },
    },
    project: {
      findUnique: async () => ({
        monthlyResearchAllowanceMicros: BigInt(1_000_000),
        researchBudgetCurrency: "USD",
        researchBudgetTimeZone: "UTC",
      }),
    },
    researchBudgetReservation: {
      findMany: async () => state.reservations,
    },
    crawl: {
      findFirst: async () => null,
    },
    auditPage: {
      findMany: async () => [],
    },
    projectApiKeyGrant: {
      findFirst: async () => ({
        apiKeyId: "key-1",
        providerCredentialId: null,
        providerCredential: null,
      }),
    },
    researchRun: {
      findFirst: async (args: { where: { id?: string; siteId?: string; idempotencyKey?: string } }) => {
        if (args.where.id) return state.runs.find((run) => run.id === args.where.id) ?? null;
        return (
          state.runs.find(
            (run) =>
              run.siteId === args.where.siteId && run.idempotencyKey === args.where.idempotencyKey
          ) ?? null
        );
      },
      create: async (args: { data: Omit<RunRow, "id" | "createdAt" | "updatedAt" | "sourceCount" | "findingCount" | "actionCount" | "completedAt" | "costMicros" | "errorCode" | "report"> }) => {
        const run: RunRow = {
          id: `run-${state.runs.length + 1}`,
          createdAt: new Date("2026-11-05T10:00:00Z"),
          updatedAt: new Date("2026-11-05T10:00:00Z"),
          sourceCount: 0,
          findingCount: 0,
          actionCount: 0,
          completedAt: null,
          costMicros: 0,
          errorCode: null,
          report: null,
          ...args.data,
        };
        state.runs.push(run);
        state.creates += 1;
        return run;
      },
      update: async (args: { where: { id: string }; data: Partial<RunRow> }) => {
        const run = state.runs.find((row) => row.id === args.where.id);
        if (!run) throw new Error("run not found");
        Object.assign(run, args.data);
        return run;
      },
      updateMany: async (args: {
        where: { id: string; status: { in: string[] }; updatedAt: Date };
        data: Partial<RunRow>;
      }) => {
        const run = state.runs.find(
          (row) =>
            row.id === args.where.id &&
            args.where.status.in.includes(row.status) &&
            row.updatedAt.getTime() === args.where.updatedAt.getTime()
        );
        if (!run) return { count: 0 };
        Object.assign(run, args.data);
        return { count: 1 };
      },
    },
  };
}

function makeDeps(state: State, overrides: Partial<BundleDeps> = {}): BundleDeps {
  const calls = { keyword: 0, discovery: 0, serp: 0, aeo: 0, news: 0, save: 0 };
  const deps: BundleDeps = {
    proposeDiscoverySeeds: async () => ({
      seeds: ["freediving Playa del Carmen", "AIDA 3 Playa del Carmen", "freediving course Playa del Carmen"],
      source: "model" as const,
      model: "test-model",
      error: null,
    }),
    collectKeywordMetrics: async (_db, input) => {
      calls.keyword += 1;
      return {
        evidence: input.queries.map((query) => ({
          id: `kw-${query}`,
          kind: "keyword_metrics",
          observedAt: new Date("2026-11-05T10:00:00Z"),
          dimensions: { query },
          metrics: {},
        })),
        spentMicros: input.queries.length * 1_400,
      };
    },
    collectKeywordDiscovery: async (_db, input) => {
      calls.discovery = (calls.discovery ?? 0) + 1;
      return {
        evidence: input.queries.flatMap((seed) => ({
          id: `discovery-${seed}`,
          kind: "keyword_metrics",
          observedAt: new Date("2026-11-05T10:00:00Z"),
          dimensions: { query: `${seed} idea`, seed, product: "keyword_related" },
          metrics: {},
        })),
        spentMicros: input.queries.length * 24_000,
      };
    },
    collectSerpSnapshots: async (_db, input) => {
      calls.serp += 1;
      return {
        evidence: input.queries.map((query) => ({
          id: `serp-${query}`,
          kind: "serp_snapshot",
          observedAt: new Date("2026-11-05T10:00:00Z"),
          dimensions: { query },
          metrics: {},
        })),
        spentMicros: input.queries.length * 2_000,
      };
    },
    collectAiOverviews: async (_db, input) => {
      calls.aeo += 1;
      return {
        evidence: input.questions.map((question) => ({
          id: `aeo-${question}`,
          kind: "ai_visibility_observation",
          observedAt: new Date("2026-11-05T10:00:00Z"),
          dimensions: { question },
          metrics: {},
        })),
        spentMicros: input.questions.length * 2_000,
        absent: [],
        failed: [],
      };
    },
    backfill: async () => ({
      projectId: "proj-1",
      crawlEvidence: 2,
      rankEvidence: 3,
      pageEvidence: 1,
      window: { start: "2026-11-01", end: "2026-11-28", days: 28 },
      skipped: [],
    }),
    bridgeKnowledge: async () => ({ document: true, revision: 1, stored: 2, skipped: [] }),
    fetchNews: async () => {
      calls.news += 1;
      return [
        {
          provider: "google_news_rss",
          url: "https://example.com/news/1",
          title: "Atelier news",
          contentHash: "hash-1",
        },
      ];
    },
    saveNews: async (_runId, sources) => {
      calls.save += 1;
      return sources.map((_source, index) => ({ id: `news-${index + 1}` }));
    },
    resolveLocale: async () => ({
      language: "fr",
      languageCode: "fr",
      country: "FR",
      locationCode: 2250,
    }),
    hasCredentials: async () => true,
  };
  return Object.assign(deps, overrides, { calls });
}

function seedCompletedRun(state: State, month = "2026-11") {
  state.runs.push({
    id: "run-existing",
    siteId: "site-1",
    projectId: "proj-1",
    status: "COMPLETED",
    idempotencyKey: `monthly:site-1:${month}:bundle`,
    title: "Monthly evidence bundle",
    brief: { month },
    report: { bundle: { month }, counts: { evidenceByKind: { keyword_metrics: 3 } } },
    costMicros: 12_345,
    sourceCount: 4,
    findingCount: 0,
    actionCount: 0,
    startedAt: new Date("2026-11-01T10:00:00Z"),
    completedAt: new Date("2026-11-01T10:05:00Z"),
    createdAt: new Date("2026-11-01T10:00:00Z"),
    updatedAt: new Date("2026-11-01T10:05:00Z"),
    errorCode: null,
  });
}

describe("monthly bundle selection", () => {
  it("buys unmeasured queries before re-buying the head, and counts what it left out", () => {
    const ranked = ["a", "b", "c", "d", "e"];
    const first = selectQueriesForBundle(ranked, new Set(), 2);
    expect(first.selected).toEqual(["a", "b"]);
    expect(first.omitted).toBe(3);
    // Next month the head is already measured, so the tail rotates in.
    const second = selectQueriesForBundle(ranked, new Set(["a", "b"]), 2);
    expect(second.selected).toEqual(["c", "d"]);
    expect(second.unmeasuredBefore).toBe(3);
  });

  it("buys SERP snapshots for commercial market queries, not brand terms", () => {
    const ranked = ["brand name", "brand name official", "generic topic", "generic topic price", "generic topic near me"];
    const volume = new Map([
      ["brand name", 5000],
      ["brand name official", 4000],
      ["generic topic", 1200],
      ["generic topic price", 300],
      ["generic topic near me", 200],
    ]);
    const selection = selectSerpQueries({
      ranked,
      measured: new Set(),
      cap: 2,
      volume: (query) => volume.get(query) ?? 0,
      impressions: () => 0,
      isBrand: (query) => query.startsWith("brand name"),
    });
    // Commercial intent outranks raw volume: "price" before the bare head
    // term, and the brand terms are not bought at all. "near me" is a location
    // modifier, not a buying signal, so it does not outrank the larger term.
    expect(selection.selected).toEqual(["generic topic price", "generic topic"]);
    expect(selection.brandSkipped).toBe(2);
  });

  it("buys one snapshot for two variants of the same query", () => {
    const selection = selectSerpQueries({
      ranked: ["freediving course", "freediving courses", "freediving course near me"],
      measured: new Set(),
      cap: 2,
      volume: () => 0,
      impressions: () => 0,
      isBrand: () => false,
    });
    // Same intent and volume, so the shorter query is the one bought first.
    expect(selection.selected).toEqual(["freediving course", "freediving course near me"]);
  });

  it("counts buying signals, not location modifiers", () => {
    expect(commercialIntentScore("freediving course price")).toBeGreaterThan(commercialIntentScore("freediving course"));
    expect(commercialIntentScore("freediving course near me")).toBe(commercialIntentScore("freediving course"));
    expect(commercialIntentScore("freediving")).toBe(0);
  });

  it("measures the audience market, not the business address", async () => {
    const locale = await resolveBundleLocale({
      mode: "dry-run",
      // A stated audience market never reaches the measured path, so this db is never
      // queried. Passing it makes the seam explicit without inventing a mock.
      db: {} as never,
      siteId: "site-1",
      projectId: "project-1",
      context: {
        siteId: "site-1",
        projectId: "project-1",
        domain: "www.example.com",
        language: "en",
        country: "MX",
        market: "Mexico",
        location: "Playa del Carmen",
        audienceMarket: "United States",
        audienceCountry: "US",
        audienceCountries: ["US", "CA"],
        audienceLanguages: ["en"],
        topics: [],
        audience: null,
        source: {
          language: "site_profile",
          country: "business_knowledge",
          location: "business_knowledge",
          audienceCountry: "site_profile",
        },
      },
      deps: {} as never,
    });
    expect(locale.country).toBe("US");
    expect(locale.marketSource).toBe("audience");
  });

  it("ranks queries by first-party impressions and removes duplicates", () => {
    const queries = rankQueries([
      { dimensions: { query: "b", windowRole: "current" }, metrics: { "first_party:impressions": { value: 10 } } },
      { dimensions: { query: "a", windowRole: "current" }, metrics: { "first_party:impressions": { value: 30 } } },
      { dimensions: { query: "B", windowRole: "current" }, metrics: { "first_party:impressions": { value: 20 } } },
      { dimensions: { query: "old", windowRole: "previous" }, metrics: { "first_party:impressions": { value: 999 } } },
    ]);
    expect(queries).toEqual(["a", "b"]);
  });

  it("selects only verbatim, attributed PAA questions scoped to the exact locale", () => {
    const evidence = [{
      id: "evidence-1",
      rawResponseId: "raw-1",
      dimensions: { query: "lampe artisanale", locale: "fr:2257" },
      rawResponse: {
        provider: "dataforseo",
        product: "serp",
        endpoint: "google/organic/live/advanced",
        locale: "fr:2257",
        status: "succeeded",
        payload: {
          query: "lampe artisanale",
          peopleAlsoAsk: [
            { question: "Comment choisir une lampe artisanale ?" },
            { question: "  Quel budget prévoir ?  " },
          ],
        },
      },
    }, {
      id: "wrong-locale",
      rawResponseId: "raw-2",
      dimensions: { query: "lampe artisanale", locale: "fr:2257" },
      rawResponse: {
        provider: "dataforseo",
        product: "serp",
        endpoint: "google/organic/live/advanced",
        locale: "en:2840",
        status: "succeeded",
        payload: { query: "lampe artisanale", peopleAlsoAsk: [{ question: "Who makes lamps?" }] },
      },
    }, {
      id: "wrong-query",
      rawResponseId: "raw-3",
      dimensions: { query: "lampe artisanale", locale: "fr:2257" },
      rawResponse: {
        provider: "dataforseo",
        product: "serp",
        endpoint: "google/organic/live/advanced",
        locale: "fr:2257",
        status: "succeeded",
        payload: { query: "unrelated query", peopleAlsoAsk: [{ question: "Unrelated question?" }] },
      },
    }];

    const result = selectAeoQuestions(evidence, "fr:2257", 1, null);

    expect(result.selected).toEqual([{
      question: "Comment choisir une lampe artisanale ?",
      evidenceId: "evidence-1",
      rawResponseId: "raw-1",
      query: "lampe artisanale",
    }]);
    expect(result.available).toBe(2);
    expect(result.omitted).toBe(1);
    expect(result.evidenceExcluded).toBe(2);
  });

  it("deduplicates PAA questions without changing their original text or provenance", () => {
    const evidence = [{
      id: "evidence-b",
      rawResponseId: "raw-b",
      dimensions: { query: "buyer query", locale: "fr:2257" },
      rawResponse: {
        provider: "dataforseo",
        product: "serp",
        endpoint: "google/organic/live/advanced",
        locale: "fr:2257",
        status: "succeeded",
        payload: { query: "buyer query", peopleAlsoAsk: [{ question: "Question observée ?" }] },
      },
    }, {
      id: "evidence-a",
      rawResponseId: "raw-a",
      dimensions: { query: "another query", locale: "fr:2257" },
      rawResponse: {
        provider: "dataforseo",
        product: "serp",
        endpoint: "google/organic/live/advanced",
        locale: "fr:2257",
        status: "succeeded",
        payload: { query: "another query", peopleAlsoAsk: [{ question: "Question observée ?" }] },
      },
    }];

    const result = selectAeoQuestions(evidence, "fr:2257", 12, null);

    expect(result.selected).toEqual([{
      question: "Question observée ?",
      evidenceId: "evidence-a",
      rawResponseId: "raw-a",
      query: "another query",
    }]);
    expect(result.deduplicated).toBe(1);
  });

  it("builds free news queries from business knowledge", () => {
    const queries = buildNewsQueries({
      businessName: "Atelier de l'harmonie",
      services: ["Restauration de siège", "Restauration d'abat-jour"],
      location: "Saint-Pierre-en-Port, France",
      domain: "atelier-harmonie.com",
    });
    // News searches come from the business's own facts, not from a tenant's
    // trade vocabulary.
    expect(queries).toEqual([
      '"Atelier de l\'harmonie"',
      '"Restauration de siège" Saint-Pierre-en-Port, France',
      '"Restauration d\'abat-jour" Saint-Pierre-en-Port, France',
    ]);
  });

  it("estimates one keyword batch per 20 queries", () => {
    const calls = planPaidCalls({
      keywordQueries: Array.from({ length: 30 }, (_, index) => `q${index}`),
      serpQueries: ["a", "b"],
      aeoQuestions: ["c"],
    });
    expect(calls.filter((call) => call.section === "keyword_metrics")).toHaveLength(2);
    expect(calls.filter((call) => call.section === "serp_snapshots")).toHaveLength(2);
    expect(calls.filter((call) => call.section === "aeo_geo")).toHaveLength(1);
  });

  it("refuses a cap outside the contract", () => {
    expect(() => resolveBundleCaps({ keywordQueries: 41 })).toThrow(/cannot exceed 40/);
    expect(() => resolveBundleCaps({ serpQueries: 11 })).toThrow(/cannot exceed 10/);
    expect(() => resolveBundleCaps({ aeoQuestions: 21 })).toThrow(/cannot exceed 20/);
  });

  it("checks the cap before a call", () => {
    expect(withinBundleCap(90_000, 9_000, 100_000)).toBe(true);
    expect(withinBundleCap(95_000, 9_000, 100_000)).toBe(false);
  });
});

describe("monthly bundle run", () => {
  it("dry run selects the bundle and makes no paid calls", async () => {
    const state = makeState();
    const db = makeDb(state);
    const deps = makeDeps(state);

    const result = await runMonthlyBundle(
      db as never,
      { siteId: "site-1", month: "2026-11", mode: "dry-run" },
      deps
    );

    expect(result.status).toBe("planned");
    expect(result.plan.selected.keywordQueries).toHaveLength(30);
    expect(result.plan.selected.serpQueries).toHaveLength(10);
    expect(result.plan.selected.aeoQuestions).toEqual([]);
    expect(result.plan.selected.aeoQuestionEvidence).toEqual([]);
    expect(result.plan.coverage.aeoQuestionsAvailable).toBe(0);
    expect(result.plan.coverage.aeoQuestionsOmitted).toBe(0);
    expect(result.plan.warnings).toContain(
      "no eligible, attributed People Also Ask questions are available for paid AEO this month"
    );
    expect(result.plan.selected.newsQueries).toHaveLength(3);
    expect(result.plan.estimatedMicros).toBeGreaterThan(0);
    expect(result.plan.warnings).toContain(
      "dry run: estimated provider calls were not made; discovery seeds and market inference were not planned"
    );
    expect(result.paidCalls).toBe(0);
    expect(state.creates).toBe(0);
    expect((deps as unknown as { calls: Record<string, number> }).calls).toEqual({
      keyword: 0,
      discovery: 0,
      serp: 0,
      aeo: 0,
      news: 0,
      save: 0,
    });
  });

  it("skips market and discovery inference for dry runs and missing approval", async () => {
    const state = makeState();
    const db = makeDb(state) as unknown as { keyword: { findMany: () => Promise<unknown[]> } };
    const marketReads = vi.fn(async () => []);
    db.keyword = { findMany: marketReads };
    const deps = makeDeps(state);
    const propose = vi.spyOn(deps, "proposeDiscoverySeeds");

    await runMonthlyBundle(db as never, { siteId: "site-1", month: "2026-11", mode: "dry-run" }, deps);
    // resolveSiteContext reads already-recorded audience facts once; the bundle's
    // additional market inference path is disabled for previews.
    expect(marketReads).toHaveBeenCalledTimes(1);
    expect(propose).not.toHaveBeenCalled();
    await expect(
      runMonthlyBundle(db as never, { siteId: "site-1", month: "2026-11", mode: "execute" }, deps)
    ).rejects.toBeInstanceOf(BundleApprovalError);
    expect(marketReads).toHaveBeenCalledTimes(1);
    expect(propose).not.toHaveBeenCalled();
  });

  it("keeps PAA evidence provenance in the plan and excludes generated question coverage", async () => {
    const state = makeState();
    state.evidence.push({
      id: "serp-evidence-1",
      kind: "serp_snapshot",
      observedAt: new Date("2026-11-05T00:00:00Z"),
      rawResponseId: "serp-response-1",
      dimensions: { query: "lampe artisanale", locale: "fr:2250" },
      metrics: {},
      rawResponse: {
        provider: "dataforseo",
        product: "serp",
        endpoint: "google/organic/live/advanced",
        locale: "fr:2250",
        status: "succeeded",
        payload: {
          query: "lampe artisanale",
          peopleAlsoAsk: [{ question: "Comment choisir une lampe artisanale ?" }],
        },
      },
    });
    const result = await runMonthlyBundle(
      makeDb(state) as never,
      { siteId: "site-1", month: "2026-11", mode: "dry-run", language: "fr", country: "FR" },
      makeDeps(state)
    );

    expect(result.plan.selected.aeoQuestions).toEqual(["Comment choisir une lampe artisanale ?"]);
    expect(result.plan.selected.aeoQuestionEvidence).toEqual([{
      question: "Comment choisir une lampe artisanale ?",
      evidenceId: "serp-evidence-1",
      rawResponseId: "serp-response-1",
      query: "lampe artisanale",
    }]);
    expect(result.plan.coverage.aeoQuestionsAvailable).toBe(1);
    expect(result.plan.coverage.aeoQuestionEvidenceExcluded).toBe(0);
    expect(result.plan.warnings).toContain(
      "2 generated or unverified question_coverage row(s) were excluded from paid AEO inputs"
    );
  });

  it("does not let keyword measurements from another locale suppress unmeasured demand", async () => {
    const state = makeState();
    state.evidence.push({
      id: "foreign-locale-volume",
      kind: "keyword_metrics",
      observedAt: new Date("2026-11-05T00:00:00Z"),
      dimensions: { query: "query 1", locale: "en:2840", product: "keyword_overview" },
      metrics: { "provider:volume": { value: 900 } },
    });
    const result = await runMonthlyBundle(
      makeDb(state) as never,
      { siteId: "site-1", month: "2026-11", mode: "dry-run" },
      makeDeps(state)
    );

    expect(result.plan.coverage.unmeasuredKeywordQueries).toBe(40);
    expect(result.plan.missing.keywordQueries).toContain("query 1");
  });

  it("counts an exact-locale keyword measurement as reusable", async () => {
    const state = makeState();
    state.evidence.push({
      id: "same-locale-volume",
      kind: "keyword_metrics",
      observedAt: new Date("2026-11-05T00:00:00Z"),
      dimensions: { query: "query 1", locale: "fr:2250", product: "keyword_overview" },
      metrics: { "provider:volume": { value: 900 } },
    });
    const result = await runMonthlyBundle(
      makeDb(state) as never,
      { siteId: "site-1", month: "2026-11", mode: "dry-run" },
      makeDeps(state)
    );

    expect(result.plan.coverage.unmeasuredKeywordQueries).toBe(39);
  });

  it("does not reuse a SERP observed for another locale", async () => {
    const state = makeState();
    state.evidence.push({
      id: "foreign-locale-serp",
      kind: "serp_snapshot",
      observedAt: new Date("2026-11-05T00:00:00Z"),
      dimensions: { query: "query 1", locale: "en:2840", device: "desktop" },
      metrics: {},
    });
    const result = await runMonthlyBundle(
      makeDb(state) as never,
      { siteId: "site-1", month: "2026-11", mode: "dry-run" },
      makeDeps(state)
    );

    expect(result.plan.missing.serpQueries).toContain("query 1");
  });

  it("buys no discovery seeds the model did not propose, and says so", async () => {
    const state = makeState();
    const db = makeDb(state);
    const deps = makeDeps(state, {
      proposeDiscoverySeeds: async () => ({ seeds: [], source: "none" as const, model: "test-model", error: "the model returned no usable seed" }),
    });

    const result = await runMonthlyBundle(
      db as never,
      { siteId: "site-1", month: "2026-11", mode: "dry-run" },
      deps
    );

    expect(result.plan.selected.discoverySeeds).toEqual([]);
    expect(result.plan.warnings).toContain(
      "discovery seeds were not planned because inference is disabled for this mode"
    );
  });

  it("stores one bundle and returns the receipt on the second execute", async () => {
    const state = makeState();
    const db = makeDb(state);
    const deps = makeDeps(state);
    const propose = vi.spyOn(deps, "proposeDiscoverySeeds");

    const first = await runMonthlyBundle(
      db as never,
      { siteId: "site-1", month: "2026-11", mode: "execute", approval: "owner-2026-11" },
      deps
    );

    expect(first.status).toBe("completed");
    expect(first.exitCode).toBe(0);
    // keyword batches + SERP + discovery seeds (two Labs calls each); there are
    // no scoped, attributed PAA observations in this fixture.
    expect(first.paidCalls).toBe(2 + 10 + first.plan.selected.discoverySeeds.length * 2);
    expect(first.totalCostMicros).toBeGreaterThan(0);
    expect(state.runs).toHaveLength(1);
    expect(state.runs[0]).toMatchObject({
      status: "COMPLETED",
      idempotencyKey: "monthly:site-1:2026-11:bundle",
    });
    const report = state.runs[0].report as {
      bundle: { approvalReference: string; actualMicros: number };
      sections: Array<{ name: string; status: string; stored: number }>;
    };
    expect(report.bundle.approvalReference).toBe("owner-2026-11");
    expect(report.bundle.actualMicros).toBe(first.totalCostMicros);
    expect(report.sections.map((section) => section.name)).toEqual([
      "business_knowledge",
      "crawl",
      "gsc",
      "keyword_metrics",
      "keyword_discovery",
      "serp_snapshots",
      "aeo_geo",
      "news_events",
    ]);

    const callsBefore = { ...(deps as unknown as { calls: Record<string, number> }).calls };
    const second = await runMonthlyBundle(
      db as never,
      { siteId: "site-1", month: "2026-11", mode: "execute", approval: "owner-2026-11" },
      deps
    );

    expect(second.status).toBe("existing");
    expect(second.paidCalls).toBe(0);
    expect(second.receipt?.runId).toBe(state.runs[0].id);
    expect(second.receipt?.month).toBe("2026-11");
    expect(state.runs).toHaveLength(1);
    expect((deps as unknown as { calls: Record<string, number> }).calls).toEqual(callsBefore);
    expect(propose).toHaveBeenCalledTimes(1);
  });

  it("carries prior actual spend and paid calls into a resumed receipt", async () => {
    const state = makeState();
    state.runs.push({
      id: "run-partial", siteId: "site-1", projectId: "proj-1", status: "PARTIAL",
      idempotencyKey: "monthly:site-1:2026-11:bundle", title: "Monthly evidence bundle",
      brief: {},
      report: { bundle: { actualMicros: 5_000, paidCalls: 7, caps: { capMicros: 300_000 } } },
      costMicros: 5_000,
      sourceCount: 0, findingCount: 0, actionCount: 0,
      startedAt: new Date("2026-11-01T10:00:00Z"), completedAt: new Date("2026-11-01T10:05:00Z"),
      createdAt: new Date("2026-11-01T10:00:00Z"), updatedAt: new Date("2026-11-01T10:05:00Z"),
      errorCode: "BUNDLE_PARTIAL",
    });
    const result = await runMonthlyBundle(
      makeDb(state) as never,
      { siteId: "site-1", month: "2026-11", mode: "execute", approval: "owner-2026-11", resume: true },
      makeDeps(state)
    );
    expect(result.totalCostMicros).toBeGreaterThan(5_000);
    expect(result.paidCalls).toBeGreaterThanOrEqual(7);
    expect(result.receipt?.costMicros).toBe(result.totalCostMicros);
  });

  it("refuses a resume whose remaining cumulative cap cannot cover its estimate", async () => {
    const state = makeState();
    state.runs.push({
      id: "run-partial", siteId: "site-1", projectId: "proj-1", status: "PARTIAL",
      idempotencyKey: "monthly:site-1:2026-11:bundle", title: "Monthly evidence bundle",
      brief: {}, report: { bundle: { actualMicros: 299_000, paidCalls: 10 } }, costMicros: 299_000,
      sourceCount: 0, findingCount: 0, actionCount: 0,
      startedAt: new Date("2026-11-01T10:00:00Z"), completedAt: new Date("2026-11-01T10:05:00Z"),
      createdAt: new Date("2026-11-01T10:00:00Z"), updatedAt: new Date("2026-11-01T10:05:00Z"),
      errorCode: "BUNDLE_PARTIAL",
    });
    const deps = makeDeps(state);
    await expect(
      runMonthlyBundle(
        makeDb(state) as never,
        {
          siteId: "site-1", month: "2026-11", mode: "execute", approval: "owner-2026-11",
          resume: true, caps: { capMicros: 300_000 },
        },
        deps
      )
    ).rejects.toBeInstanceOf(BundleCapError);
    expect((deps as unknown as { calls: Record<string, number> }).calls.keyword).toBe(0);
    expect(state.runs[0].status).toBe("PARTIAL");
  });

  it("does not let a resumed bundle increase its original approved cap", async () => {
    const state = makeState();
    state.runs.push({
      id: "run-partial", siteId: "site-1", projectId: "proj-1", status: "PARTIAL",
      idempotencyKey: "monthly:site-1:2026-11:bundle", title: "Monthly evidence bundle",
      brief: {},
      report: { bundle: { actualMicros: 5_000, paidCalls: 1, caps: { capMicros: 10_000 } } },
      costMicros: 5_000, sourceCount: 0, findingCount: 0, actionCount: 0,
      startedAt: new Date("2026-11-01T10:00:00Z"), completedAt: new Date("2026-11-01T10:05:00Z"),
      createdAt: new Date("2026-11-01T10:00:00Z"), updatedAt: new Date("2026-11-01T10:05:00Z"),
      errorCode: "BUNDLE_PARTIAL",
    });
    const deps = makeDeps(state);
    await expect(
      runMonthlyBundle(
        makeDb(state) as never,
        {
          siteId: "site-1", month: "2026-11", mode: "execute", approval: "owner-2026-11",
          resume: true, caps: { capMicros: 500_000 },
        },
        deps
      )
    ).rejects.toBeInstanceOf(BundleCapError);
    expect((deps as unknown as { calls: Record<string, number> }).calls.keyword).toBe(0);
    expect(state.runs[0].status).toBe("PARTIAL");
  });

  it("refuses a resume after the run revision changed since the initial read", async () => {
    const state = makeState();
    state.runs.push({
      id: "run-partial", siteId: "site-1", projectId: "proj-1", status: "PARTIAL",
      idempotencyKey: "monthly:site-1:2026-11:bundle", title: "Monthly evidence bundle",
      brief: {}, report: { bundle: { actualMicros: 0, paidCalls: 0, caps: { capMicros: 300_000 } } },
      costMicros: 0, sourceCount: 0, findingCount: 0, actionCount: 0,
      startedAt: new Date("2026-11-01T10:00:00Z"), completedAt: new Date("2026-11-01T10:05:00Z"),
      createdAt: new Date("2026-11-01T10:00:00Z"), updatedAt: new Date("2026-11-01T10:05:00Z"),
      errorCode: "BUNDLE_PARTIAL",
    });
    const db = makeDb(state) as unknown as {
      researchRun: { findFirst: (args: unknown) => Promise<unknown> };
    };
    const originalFindFirst = db.researchRun.findFirst.bind(db.researchRun);
    let reads = 0;
    db.researchRun.findFirst = async (args) => {
      reads += 1;
      if (reads === 2) state.runs[0].updatedAt = new Date("2026-11-06T10:00:00Z");
      return originalFindFirst(args);
    };
    const deps = makeDeps(state);
    await expect(
      runMonthlyBundle(
        db as never,
        { siteId: "site-1", month: "2026-11", mode: "execute", approval: "owner-2026-11", resume: true },
        deps
      )
    ).rejects.toThrow(/changed after it was read/);
    expect((deps as unknown as { calls: Record<string, number> }).calls.keyword).toBe(0);
  });

  it("refuses a resume when another claimant already changed its status", async () => {
    const state = makeState();
    state.runs.push({
      id: "run-partial", siteId: "site-1", projectId: "proj-1", status: "PARTIAL",
      idempotencyKey: "monthly:site-1:2026-11:bundle", title: "Monthly evidence bundle",
      brief: {}, report: { bundle: { actualMicros: 0, paidCalls: 0 } }, costMicros: 0,
      sourceCount: 0, findingCount: 0, actionCount: 0,
      startedAt: new Date("2026-11-01T10:00:00Z"), completedAt: new Date("2026-11-01T10:05:00Z"),
      createdAt: new Date("2026-11-01T10:00:00Z"), updatedAt: new Date("2026-11-01T10:05:00Z"),
      errorCode: "BUNDLE_PARTIAL",
    });
    const db = makeDb(state) as unknown as {
      researchRun: { updateMany: (args: unknown) => Promise<{ count: number }> };
    };
    db.researchRun.updateMany = async () => ({ count: 0 });
    const deps = makeDeps(state);
    await expect(
      runMonthlyBundle(
        db as never,
        { siteId: "site-1", month: "2026-11", mode: "execute", approval: "owner-2026-11", resume: true },
        deps
      )
    ).rejects.toThrow(/claimed by another resume/);
    expect((deps as unknown as { calls: Record<string, number> }).calls.keyword).toBe(0);
  });

  it("gives a project with no allowance the $1 default, and says so", async () => {
    const state = makeState();
    const db = makeDb(state) as unknown as { project: { findUnique: () => Promise<unknown> } };
    db.project.findUnique = async () => ({
      monthlyResearchAllowanceMicros: null,
      researchBudgetCurrency: "USD",
      researchBudgetTimeZone: "UTC",
    });
    const result = await runMonthlyBundle(db as never, { siteId: "site-1", month: "2026-11", mode: "dry-run" }, makeDeps(state));
    expect(result.plan.budget.allowanceMicros).toBe(1_000_000);
    expect(result.plan.budget.defaulted).toBe(true);
    expect(result.plan.budget.remainingMicros).toBe(1_000_000);
  });

  it("refuses a bundle that would exceed the default allowance", async () => {
    const state = makeState();
    state.reservations.push({ status: "SETTLED", amountMicros: BigInt(990_000), actualCostMicros: BigInt(990_000) });
    const db = makeDb(state) as unknown as { project: { findUnique: () => Promise<unknown> } };
    db.project.findUnique = async () => ({
      monthlyResearchAllowanceMicros: null,
      researchBudgetCurrency: "USD",
      researchBudgetTimeZone: "UTC",
    });
    await expect(
      runMonthlyBundle(db as never, { siteId: "site-1", month: "2026-11", mode: "execute", approval: "owner-2026-11" }, makeDeps(state))
    ).rejects.toBeInstanceOf(BundleCapError);
  });

  it("refuses a bundle whose estimate exceeds the cap before any paid call", async () => {
    const state = makeState();
    const db = makeDb(state);
    const deps = makeDeps(state);

    await expect(
      runMonthlyBundle(
        db as never,
        {
          siteId: "site-1",
          month: "2026-11",
          mode: "execute",
          approval: "owner-2026-11",
          caps: { capMicros: 1_000 },
        },
        deps
      )
    ).rejects.toBeInstanceOf(BundleCapError);
    expect(state.runs).toHaveLength(0);
    expect((deps as unknown as { calls: Record<string, number> }).calls.keyword).toBe(0);
  });

  it("refuses execute without an approval reference", async () => {
    const state = makeState();
    const db = makeDb(state);
    const deps = makeDeps(state);

    await expect(
      runMonthlyBundle(db as never, { siteId: "site-1", month: "2026-11", mode: "execute" }, deps)
    ).rejects.toBeInstanceOf(BundleApprovalError);
    expect(state.runs).toHaveLength(0);
  });

  it("refuses execute when DataForSEO credentials are missing", async () => {
    const state = makeState();
    const db = makeDb(state);
    const deps = makeDeps(state, { hasCredentials: async () => false });

    await expect(
      runMonthlyBundle(
        db as never,
        { siteId: "site-1", month: "2026-11", mode: "execute", approval: "owner-2026-11" },
        deps
      )
    ).rejects.toBeInstanceOf(BundleCredentialsError);
    expect(state.runs).toHaveLength(0);
    expect((deps as unknown as { calls: Record<string, number> }).calls.keyword).toBe(0);
  });

  it("records a partial run when one provider section fails", async () => {
    const state = makeState();
    const db = makeDb(state);
    const deps = makeDeps(state, {
      collectSerpSnapshots: async () => {
        throw new Error("SERP provider timeout");
      },
    });

    const result = await runMonthlyBundle(
      db as never,
      { siteId: "site-1", month: "2026-11", mode: "execute", approval: "owner-2026-11" },
      deps
    );

    expect(result.status).toBe("partial");
    expect(result.exitCode).toBe(5);
    expect(result.sections.find((section) => section.name === "serp_snapshots")).toMatchObject({
      status: "failed",
      error: "SERP provider timeout",
    });
    expect(result.sections.find((section) => section.name === "keyword_metrics")?.stored).toBeGreaterThan(0);
    expect(result.sections.find((section) => section.name === "aeo_geo")).toMatchObject({
      status: "skipped",
      stored: 0,
    });
    expect(state.runs[0].status).toBe("PARTIAL");
    expect(state.runs[0].costMicros).toBeGreaterThan(0);

    const second = await runMonthlyBundle(
      db as never,
      { siteId: "site-1", month: "2026-11", mode: "execute", approval: "owner-2026-11" },
      deps
    );
    expect(second.status).toBe("existing");
    expect(second.paidCalls).toBe(0);
    expect(state.runs).toHaveLength(1);
  });

  it("returns an existing bundle without rebuilding it", async () => {
    const state = makeState();
    seedCompletedRun(state);
    const db = makeDb(state);
    const deps = makeDeps(state);
    const resolveLocale = vi.spyOn(deps, "resolveLocale");

    const result = await runMonthlyBundle(
      db as never,
      { siteId: "site-1", month: "2026-11", mode: "execute", approval: "owner-2026-11", resume: true },
      deps
    );

    expect(result.status).toBe("existing");
    expect(result.paidCalls).toBe(0);
    expect(result.plan.existingRun?.status).toBe("COMPLETED");
    expect((deps as unknown as { calls: Record<string, number> }).calls.keyword).toBe(0);
    expect(resolveLocale).not.toHaveBeenCalled();
  });
});
