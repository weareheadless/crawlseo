import { describe, expect, it, vi } from "vitest";

import {
  BundleApprovalError,
  BundleCapError,
  BundleCredentialsError,
  buildNewsQueries,
  buildBundleReport,
  planPaidCalls,
  rankQueries,
  resolveBundleCaps,
  resolveBundleLocale,
  selectQueriesForBundle,
  selectSerpQueries,
  runMonthlyBundle,
  selectAeoQuestions,
  withinBundleCap,
  type BundleDeps,
} from "@/lib/research/monthly-bundle";

type RunRow = {
  id: string;
  kind?: string;
  promptVersion?: string;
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
  findings: Array<{
    id: string;
    runId: string;
    primaryQuery: string | null;
    demandQueries: string[];
    evidenceSourceIds: string[];
    projectId: string;
    siteId: string;
  }>;
  sources: Array<{ id: string; runId: string }>;
  evidence: Array<{
    id: string;
    kind: string;
    observedAt: Date;
    dimensions: unknown;
    metrics: unknown;
    rawResponseId?: string | null;
    rawResponse?: unknown;
    supersededById?: string | null;
  }>;
  reservations: Array<{
    status: string; amountMicros: bigint; actualCostMicros: bigint | null;
    detail?: { runId: string }; siteId?: string; projectId?: string; period?: string;
  }>;
  creates: number;
};

function makeState(): State {
  return { runs: [], findings: [], sources: [], evidence: [], reservations: [], creates: 0 };
}

function makeDb(state: State, options: {
  coverage?: unknown[];
  ranks?: unknown[];
  audienceCountries?: string[];
  taxonomy?: unknown;
  marketScope?: unknown;
  beforeUpdateMany?: (where: unknown) => void;
} = {}) {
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
    constraints: { market: "France, Normandie", marketScope: options.marketScope, ...(options.taxonomy ? { topicTaxonomy: options.taxonomy } : {}) },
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
  const ranks = options.ranks ?? Array.from({ length: 40 }, (_, index) => ({
    dimensions: { query: `query ${index + 1}`, windowRole: "current" },
    metrics: { "first_party:impressions": { value: 1_000 - index * 10 } },
  }));
  const coverage = options.coverage ?? [
    { dimensions: { question: "How does Atelier Test compare with other providers?", intent: "comparison" } },
    { dimensions: { question: "comment réparer un abat jour", intent: "how" } },
  ];

  type Predicate = {
    id?: string; projectId?: string; siteId?: string; idempotencyKey?: string;
    kind?: string; promptVersion?: string; sourceCount?: number;
    status?: string | { in: string[] }; updatedAt?: Date;
    site?: { domain: string; projectId: string; retiredAt?: null; project?: { retiredAt?: null } };
    AND?: { brief: { path: [string]; equals: string } }[];
  };
  const matches = (row: RunRow, where: Predicate) =>
    (!where.id || row.id === where.id) &&
    (!where.projectId || row.projectId === where.projectId) &&
    (!where.siteId || row.siteId === where.siteId) &&
    (!where.idempotencyKey || row.idempotencyKey === where.idempotencyKey) &&
    (!where.kind || row.kind === where.kind) &&
    (!where.promptVersion || row.promptVersion === where.promptVersion) &&
    (where.sourceCount === undefined || row.sourceCount === where.sourceCount) &&
    (!where.site || (site.projectId === where.site.projectId && site.domain === where.site.domain && !site.retiredAt)) &&
    (!where.status || (typeof where.status === "string" ? row.status === where.status : where.status.in.includes(row.status))) &&
    (!where.updatedAt || row.updatedAt.getTime() === where.updatedAt.getTime()) &&
    (!where.AND || where.AND.every(({ brief }) => (row.brief as Record<string, unknown>)[brief.path[0]] === brief.equals));

  return {
    async $transaction<T>(fn: (tx: unknown) => Promise<T>) { return fn(this); },
    $executeRaw: async () => 1,
    $queryRaw: async (_sql: TemplateStringsArray, id: string, projectId: string, domain: string) =>
      site.id === id && site.projectId === projectId && site.domain === domain && !site.retiredAt ? [{ id }] : [],
    site: {
      findUnique: async () => site,
    },
    siteProfile: {
      findUnique: async () => ({
        ...profile,
        constraints: { ...profile.constraints, audienceCountries: options.audienceCountries ?? ["FR"] },
      }),
    },
    businessKnowledgeDocument: {
      findUnique: async () => knowledge,
    },
    evidenceRecord: {
      findMany: async (args: { where: { kind: string; supersededById?: null; observedAt?: { gte?: Date; lt?: Date } } }) => {
        const { kind, observedAt } = args.where;
        if (kind === "keyword_rank") return ranks;
        if (kind === "question_coverage") return coverage;
        return state.evidence.filter(
          (row) =>
            row.kind === kind &&
            (args.where.supersededById !== null || !row.supersededById) &&
            (!observedAt?.gte || row.observedAt >= observedAt.gte) &&
            (!observedAt?.lt || row.observedAt < observedAt.lt)
        );
      },
      groupBy: async () => {
        const counts = new Map<string, number>();
        for (const row of state.evidence) counts.set(row.kind, (counts.get(row.kind) ?? 0) + 1);
        return [...counts.entries()].map(([kind, count]) => ({ kind, _count: { _all: count } }));
      },
    },
    researchFinding: {
      findMany: async (args: { where: { id: { in: string[] }; run: { projectId: string; siteId: string } } }) =>
        state.findings.filter((finding) => args.where.id.in.includes(finding.id) &&
          finding.projectId === args.where.run.projectId && finding.siteId === args.where.run.siteId),
    },
    researchSource: {
      findMany: async (args: { where: { id: { in: string[] } } }) =>
        state.sources.filter((source) => args.where.id.in.includes(source.id)),
    },
    project: {
      findUnique: async () => ({
        monthlyResearchAllowanceMicros: BigInt(1_000_000),
        researchBudgetCurrency: "USD",
        researchBudgetTimeZone: "UTC",
      }),
    },
    researchBudgetReservation: {
      findMany: async ({ where }: { where: {
        projectId: string; siteId?: string; period?: string;
        detail?: { path: string[]; equals: string }; status?: { in: string[] };
      } }) => state.reservations.filter(row =>
        (row.projectId ?? site.projectId) === where.projectId &&
        (!where.siteId || (row.siteId ?? site.id) === where.siteId) &&
        (!where.period || !row.period || row.period === where.period) &&
        (!where.detail || (where.detail.path.join(".") === "runId" && row.detail?.runId === where.detail.equals)) &&
        (!where.status || where.status.in.includes(row.status))
      ),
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
      findFirst: async (args: { where: Predicate }) => state.runs.find((run) => matches(run, args.where)) ?? null,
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
        where: Predicate;
        data: Partial<RunRow>;
      }) => {
        options.beforeUpdateMany?.(args.where);
        const run = state.runs.find((row) => matches(row, args.where));
        if (!run) return { count: 0 };
        Object.assign(run, args.data);
        return { count: 1 };
      },
    },
  };
}

function makeDeps(state: State, overrides: Partial<BundleDeps> = {}) {
  const calls = { keyword: 0, discovery: 0, serp: 0, aeo: 0, news: 0, save: 0 };
  const deps: BundleDeps = {
    collectCompetitive: async () => ({
      name: "competitive", status: "skipped", stored: 0, reused: 0, costMicros: 0, evidenceIds: [], paidCalls: 0,
    }),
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
      calls.discovery += 1;
      return {
        evidence: input.queries.map((seed) => ({
          id: `discovery-${input.discoveryProduct}-${seed}`,
          kind: "keyword_metrics",
          observedAt: new Date("2026-11-05T10:00:00Z"),
          dimensions: {
            query: `${seed} idea`,
            seed,
            product: input.discoveryProduct,
            locale: `${input.languageCode}:${input.locationCode}`,
          },
          metrics: {},
        })),
        spentMicros: input.queries.length * 12_000,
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
    saveNews: async (runId, sources) => {
      calls.save += 1;
      const run = state.runs.find((row) => row.id === runId)!;
      run.updatedAt = new Date(run.updatedAt.getTime() + 100);
      run.sourceCount += sources.length;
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
    kind: "SEO",
    promptVersion: "monthly-bundle-v1",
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

function originalResumeBrief(options: {
  capMicros?: number | null;
  locale?: Record<string, unknown>;
  selected?: Partial<{
    keywordQueries: string[];
    discoverySeeds: string[];
    serpQueries: string[];
    aeoQuestions: string[];
  }>;
} = {}) {
  const locale = options.locale ?? {
    language: "fr",
    languageCode: "fr",
    country: "FR",
    locationCode: 2250,
    marketSource: "audience",
    unresolved: null,
  };
  const selected = {
    keywordQueries: ["query 1"],
    discoverySeeds: ["original discovery seed"],
    serpQueries: ["query 1"],
    aeoQuestions: [],
    ...options.selected,
  };
  return {
    month: "2026-11",
    idempotencyKey: "monthly:site-1:2026-11:bundle",
    approvalReference: "owner",
    attemptToken: "original-attempt",
    domain: "atelier.example",
    locale,
    ...(options.capMicros == null ? {} : { caps: { capMicros: options.capMicros } }),
    selected,
    reuse: { keywordQueries: [], discoverySources: [], serpQueries: [], aeoQuestions: [] },
    missing: { keywordQueries: ["query 1"], discoverySources: [], serpQueries: ["query 1"], aeoQuestions: [] },
  };
}

function seedPartialDiscoveryRun(state: State, seeds = ["original discovery seed"]) {
  const locale = {
    language: "fr",
    languageCode: "fr",
    country: "FR",
    locationCode: 2250,
    marketSource: "audience",
    unresolved: null,
  };
  state.runs.push({
    id: "run-discovery-partial",
    kind: "SEO",
    promptVersion: "monthly-bundle-v1",
    siteId: "site-1",
    projectId: "proj-1",
    status: "PARTIAL",
    idempotencyKey: "monthly:site-1:2026-11:bundle",
    title: "Monthly evidence bundle",
    brief: originalResumeBrief({ locale, selected: { discoverySeeds: seeds } }),
    report: { bundle: { actualMicros: 0, paidCalls: 0, caps: { capMicros: 300_000 } } },
    costMicros: 0,
    sourceCount: 0,
    findingCount: 0,
    actionCount: 0,
    startedAt: new Date("2026-11-01T10:00:00Z"),
    completedAt: new Date("2026-11-01T10:05:00Z"),
    createdAt: new Date("2026-11-01T10:00:00Z"),
    updatedAt: new Date("2026-11-01T10:05:00Z"),
    errorCode: "BUNDLE_PARTIAL",
  });
}

describe("monthly bundle selection", () => {
  it("passes only attributed, exact-locale DataForSEO SERP questions to AEO selection", () => {
    const evidence = (id: string, options: {
      dimensionsLocale?: string;
      responseLocale?: string;
      product?: string;
      payloadQuery?: string;
      question?: string;
    } = {}) => ({
      id,
      rawResponseId: `raw-${id}`,
      dimensions: { query: "buyer query", locale: options.dimensionsLocale ?? "fr:2257" },
      rawResponse: {
        provider: "dataforseo",
        product: options.product ?? "serp",
        endpoint: "google/organic/live/advanced",
        locale: options.responseLocale ?? "fr:2257",
        status: "succeeded",
        payload: {
          query: options.payloadQuery ?? "buyer query",
          peopleAlsoAsk: [{ question: options.question ?? "Question valide observée ?" }],
        },
      },
    });
    const result = selectAeoQuestions([
      evidence("valid"),
      evidence("foreign-locale", { dimensionsLocale: "en:2840", responseLocale: "en:2840" }),
      evidence("wrong-product", { product: "keyword_overview" }),
      evidence("wrong-attribution", { payloadQuery: "different query" }),
    ], "fr:2257", 10, null);

    expect(result.selected.map(({ evidenceId }) => evidenceId)).toEqual(["valid"]);
    expect(result.evidenceExcluded).toBe(3);
  });

  it("excludes generated coverage templates, superseded SERPs, and questions vetoed directly by map review from execution", async () => {
    const state = makeState();
    const paa = (id: string, question: string) => ({
      id,
      kind: "serp_snapshot",
      observedAt: new Date("2026-11-05T10:00:00Z"),
      dimensions: { query: `source ${id}`, locale: "fr:2250" },
      metrics: {},
      rawResponseId: `raw-${id}`,
      rawResponse: {
        provider: "dataforseo", product: "serp", endpoint: "google/organic/live/advanced",
        locale: "fr:2250", status: "succeeded",
        payload: { query: `source ${id}`, peopleAlsoAsk: [{ question }] },
      },
    });
    state.evidence.push(
      paa("current", "Question légitime observée ?") as State["evidence"][number],
      { ...paa("superseded", "Question remplacée ?"), supersededById: "replacement" } as State["evidence"][number],
    );
    state.runs.push({
      id: "map-review", kind: "SEO", promptVersion: "monthly-bundle-v1",
      siteId: "site-1", projectId: "proj-1", status: "COMPLETED",
      idempotencyKey: "topic-map:site-1:2026-11", title: "Reviewed map",
      brief: {}, report: { map: { clusters: [{ excludedQueries: [{ query: "Question exclue par revue ?" }] }] } },
      costMicros: 0, sourceCount: 0, findingCount: 0, actionCount: 0,
      startedAt: null, completedAt: new Date("2026-11-05T10:00:00Z"),
      createdAt: new Date("2026-11-05T10:00:00Z"), updatedAt: new Date("2026-11-05T10:00:00Z"),
      errorCode: null,
    });
    state.evidence.push(paa("review-excluded-question", "Question exclue par revue ?") as State["evidence"][number]);
    const db = makeDb(state, {
      coverage: [{ dimensions: { question: "Generated question_coverage template?", intent: "how" } }],
    });
    const findMany = vi.spyOn(db.evidenceRecord, "findMany");
    let executedQuestions: string[] = [];
    const deps = makeDeps(state, {
      collectAiOverviews: async (_db, input) => {
        executedQuestions = input.questions;
        return { evidence: [], spentMicros: 0, absent: [], failed: [] };
      },
    });

    const result = await runMonthlyBundle(
      db as never,
      { siteId: "site-1", month: "2026-11", mode: "execute", approval: "owner-review" },
      deps,
    );

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ kind: "serp_snapshot", supersededById: null }),
    }));
    expect(executedQuestions).toEqual(["Question légitime observée ?"]);
    expect(executedQuestions).not.toContain("Generated question_coverage template?");
    expect(executedQuestions).not.toContain("Question remplacée ?");
    expect(executedQuestions).not.toContain("Question exclue par revue ?");
    expect(result.plan.coverage.aeoQuestionEvidenceExcluded).toBe(0);
  });

  it("does not select PAA whose originating query is vetoed by map review", async () => {
    const state = makeState();
    state.evidence.push({
      id: "vetoed-source", kind: "serp_snapshot",
      observedAt: new Date("2026-11-05T10:00:00Z"),
      dimensions: { query: "query vetoed by review", locale: "fr:2250" },
      metrics: {}, rawResponseId: "raw-vetoed-source",
      rawResponse: {
        provider: "dataforseo", product: "serp", endpoint: "google/organic/live/advanced",
        locale: "fr:2250", status: "succeeded",
        payload: {
          query: "query vetoed by review",
          peopleAlsoAsk: [{ question: "A valid question from a vetoed query?" }],
        },
      },
    });
    state.runs.push({
      id: "map-review-veto", kind: "SEO", promptVersion: "monthly-bundle-v1",
      siteId: "site-1", projectId: "proj-1", status: "COMPLETED",
      idempotencyKey: "topic-map:site-1:2026-11", title: "Reviewed map",
      brief: {}, report: { map: { clusters: [{ excludedQueries: [{ query: "query vetoed by review" }] }] } },
      costMicros: 0, sourceCount: 0, findingCount: 0, actionCount: 0,
      startedAt: null, completedAt: new Date("2026-11-05T10:00:00Z"),
      createdAt: new Date("2026-11-05T10:00:00Z"), updatedAt: new Date("2026-11-05T10:00:00Z"),
      errorCode: null,
    });

    const result = await runMonthlyBundle(
      makeDb(state) as never,
      { siteId: "site-1", month: "2026-11", mode: "dry-run" },
      makeDeps(state),
    );

    expect(result.plan.selected.aeoQuestions).not.toContain("A valid question from a vetoed query?");
  });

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

  it("orders SERPs by unmeasured status, volume, impressions, then stable input order", () => {
    const selection = selectSerpQueries({
      ranked: ["measured-high-volume", "unmeasured-tie-b", "unmeasured-low", "unmeasured-tie-a"],
      measured: new Set(["measured-high-volume"]),
      cap: 4,
      volume: (query) => ({
        "measured-high-volume": 900,
        "unmeasured-tie-b": 50,
        "unmeasured-low": 1,
        "unmeasured-tie-a": 50,
      })[query] ?? 0,
      impressions: (query) => ({
        "unmeasured-tie-b": 10,
        "unmeasured-tie-a": 10,
      })[query] ?? 0,
      isBrand: () => false,
    });
    expect(selection.selected).toEqual([
      "unmeasured-tie-b",
      "unmeasured-tie-a",
      "unmeasured-low",
      "measured-high-volume",
    ]);
  });

  it("preserves singular and plural query forms as separate SERP candidates", () => {
    const selection = selectSerpQueries({
      ranked: ["lampes artisanales", "lampe artisanale"],
      measured: new Set(),
      cap: 10,
      volume: () => 0,
      impressions: () => 0,
      isBrand: () => false,
    });
    expect(selection.selected).toEqual(["lampes artisanales", "lampe artisanale"]);
  });

  it("does not fall back to brand-only candidates when all queries are branded", () => {
    const selection = selectSerpQueries({
      ranked: ["atelier example", "atelier example official"],
      measured: new Set(),
      cap: 2,
      volume: () => 1_000,
      impressions: () => 1_000,
      isBrand: () => true,
    });
    expect(selection.selected).toEqual([]);
    expect(selection.brandSkipped).toBe(2);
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
  it("does not spend for scheduled approval when the live purchase callback is missing", async () => {
    const state = makeState();
    const deps = makeDeps(state, {
      collectKeywordMetrics: async (_db, input) => {
        await input.bundle!.beforeDispatch(12_000);
        throw new Error("provider must not be reached");
      },
      collectCompetitive: async (_db, input) => {
        expect(input.remainingMicros).toBe(0);
        expect(input.checkScheduledPurchase).toBeUndefined();
        return { name: "competitive", status: "skipped", stored: 0, reused: 0, costMicros: 0, evidenceIds: [], paidCalls: 0 };
      },
    });

    const result = await runMonthlyBundle(
      makeDb(state) as never,
      { siteId: "site-1", month: "2026-11", mode: "execute", approval: "scheduled:site-cycle:2026-11" },
      deps,
    );

    expect(result.paidCalls).toBe(0);
    expect(result.totalCostMicros).toBe(0);
    expect(result.status).toBe("partial");
    expect(result.receipt?.report).toMatchObject({ bundle: { actualMicros: 0, paidCalls: 0 } });
  });

  it("saves one priced dispatch and stops later work when scheduled approval is revoked", async () => {
    const state = makeState();
    const checkScheduledPurchase = vi.fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    let collectorCalls = 0;
    let competitiveInput: Parameters<BundleDeps["collectCompetitive"]>[1] | undefined;
    const charge = vi.fn();
    const deps = makeDeps(state, {
      collectKeywordMetrics: async (_db, input) => {
        collectorCalls += 1;
        if (collectorCalls === 1) {
          await input.bundle!.beforeDispatch(12_000);
          input.bundle!.recordCharge(4_200, false);
          charge(4_200);
          return {
            evidence: [{
              id: "charged-keyword", kind: "keyword_metrics",
              observedAt: new Date("2026-11-05T10:00:00Z"), dimensions: { query: input.queries[0] }, metrics: {},
            }],
            spentMicros: 4_200,
          };
        }
        await input.bundle!.beforeDispatch(12_000);
        throw new Error("provider must not be reached after revocation");
      },
      collectCompetitive: async (_db, input) => {
        competitiveInput = input;
        return { name: "competitive", status: "skipped", stored: 0, reused: 0, costMicros: 0, evidenceIds: [], paidCalls: 0 };
      },
    });

    const result = await runMonthlyBundle(
      makeDb(state) as never,
      {
        siteId: "site-1", month: "2026-11", mode: "execute",
        approval: "scheduled:site-cycle:2026-11", checkScheduledPurchase,
      },
      deps,
    );

    expect(checkScheduledPurchase).toHaveBeenCalledTimes(2);
    expect(collectorCalls).toBe(2);
    expect(charge).toHaveBeenCalledOnce();
    expect(charge).toHaveBeenCalledWith(4_200);
    expect(competitiveInput?.remainingMicros).toBe(0);
    expect(competitiveInput?.checkScheduledPurchase).toBe(checkScheduledPurchase);
    expect(result.status).toBe("partial");
    expect(result.totalCostMicros).toBe(4_200);
    expect(result.paidCalls).toBe(1);
    expect(result.receipt?.costMicros).toBe(4_200);
    expect(result.receipt?.report).toMatchObject({
      bundle: { actualMicros: 4_200, paidCalls: 1, attemptMicros: 4_200, attemptPaidCalls: 1 },
    });
    expect(state.runs[0]).toMatchObject({ status: "PARTIAL", costMicros: 4_200 });
  });

  it("passes a live scheduled purchase callback to competitive collection", async () => {
    const state = makeState();
    const checkScheduledPurchase = vi.fn(async () => true);
    let received: Parameters<BundleDeps["collectCompetitive"]>[1]["checkScheduledPurchase"];
    const deps = makeDeps(state, {
      collectCompetitive: async (_db, input) => {
        received = input.checkScheduledPurchase;
        expect(await input.checkScheduledPurchase?.()).toBe(true);
        return { name: "competitive", status: "skipped", stored: 0, reused: 0, costMicros: 0, evidenceIds: [], paidCalls: 0 };
      },
    });

    await runMonthlyBundle(
      makeDb(state) as never,
      {
        siteId: "site-1", month: "2026-11", mode: "execute",
        approval: "scheduled:site-cycle:2026-11", checkScheduledPurchase,
      },
      deps,
    );

    expect(received).toBe(checkScheduledPurchase);
    expect(checkScheduledPurchase).toHaveBeenCalledOnce();
  });

  it("plans an attributed research form with no GSC or keyword metrics, excluding unclaimed and unscoped forms", async () => {
    const state = makeState();
    state.evidence.push(
      { id: "finding-good", kind: "research_finding", observedAt: new Date("2026-11-20T00:00:00Z"), dimensions: { findingId: "rf-1", sourceIds: ["source-1"], market: "France, Normandie", language: "fr", locale: "fr:2250", query: "lampe artisanale" }, metrics: {} },
      { id: "finding-foreign", kind: "research_finding", observedAt: new Date("2026-11-20T00:00:00Z"), dimensions: { findingId: "rf-2", sourceIds: ["source-2"], market: "GB", language: "en", locale: "en:2826", query: "lampes artisanales" }, metrics: {} },
      { id: "finding-unscoped", kind: "research_finding", observedAt: new Date("2026-11-20T00:00:00Z"), dimensions: { findingId: "rf-3", query: "lampe sur mesure" }, metrics: {} },
      { id: "finding-unclaimed", kind: "research_finding", observedAt: new Date("2026-11-20T00:00:00Z"), dimensions: { findingId: "rf-4", sourceIds: ["source-4"], market: "FR", language: "fr", locale: "fr:2250", query: "plomberie urgence" }, metrics: {} },
    );
    state.findings.push(
      { id: "rf-1", runId: "research-run-1", projectId: "proj-1", siteId: "site-1", primaryQuery: "lampe artisanale", demandQueries: [], evidenceSourceIds: ["source-1"] },
      { id: "rf-2", runId: "research-run-2", projectId: "proj-1", siteId: "site-1", primaryQuery: "lampes artisanales", demandQueries: [], evidenceSourceIds: ["source-2"] },
      { id: "rf-4", runId: "research-run-4", projectId: "proj-1", siteId: "site-1", primaryQuery: "plomberie urgence", demandQueries: [], evidenceSourceIds: ["source-4"] },
    );
    state.sources.push(
      { id: "source-1", runId: "research-run-1" },
      { id: "source-2", runId: "research-run-2" },
      { id: "source-4", runId: "research-run-4" },
    );
    const taxonomy = {
      version: 1, proposedBy: "human", model: null, generatedAt: "2026-11-01T00:00:00.000Z",
      topics: [{
        slug: "lampe-artisanale", name: "Lampe artisanale", kind: "market", intent: "commercial",
        relevance: "high", coverageKind: "service", offerKey: "lampes", rationale: "A market need.",
        requireAny: ["lampe", "lampes"], terms: ["lampe", "lampes"], strongTerms: ["lampe"],
        pageTerms: ["lampe"], coverageRequireAny: ["lampe"], actionHint: "Review the service page.",
        market: { scope: "international", places: [], localIntent: [] }, need: { terms: ["lampe"] },
      }],
      pageTypeRules: [], excludePaths: [], newsQueries: [], summary: null,
    };
    const result = await runMonthlyBundle(
      makeDb(state, { ranks: [], coverage: [], audienceCountries: ["FR"], taxonomy }) as never,
      { siteId: "site-1", month: "2026-11", mode: "dry-run", language: "fr", country: "FR" },
      makeDeps(state)
    );

    expect(result.plan.selected.keywordQueries).toContain("lampe artisanale");
    expect(result.plan.selected.researchCandidateEvidence).toContainEqual({
      query: "lampe artisanale", evidenceId: "finding-good", locale: "fr:2250",
    });
    expect(result.plan.selected.keywordQueries).not.toContain("lampes artisanales");
    expect(result.plan.selected.keywordQueries).not.toContain("lampe sur mesure");
    expect(result.plan.selected.keywordQueries).not.toContain("plomberie urgence");
    expect(result.plan.coverage.researchCandidatesScopeExcluded).toBe(1);
    expect(result.plan.coverage.researchCandidatesUnclaimed).toBe(2);
    expect(result.plan.researchDeferred).toHaveLength(3);
    expect(result.plan.researchDeferred).toEqual(expect.arrayContaining([
      { query: "lampes artisanales", reason: "no_approved_topic_claim" },
      { query: "plomberie urgence", reason: "no_approved_topic_claim" },
      { query: "lampe sur mesure", reason: "scope_or_provenance_excluded" },
    ]));
    const report = buildBundleReport({
      plan: result.plan, runId: "run-1", status: "COMPLETED", sections: [],
      totalCostMicros: 0, paidCalls: 0, evidenceByKind: {}, runEvidenceByKind: {},
      monthEvidenceByKind: {}, newsSources: 0, approvalReference: "test",
      startedAt: new Date("2026-11-01T00:00:00Z"), completedAt: new Date("2026-11-30T00:00:00Z"),
      warnings: [], errors: [],
    });
    expect(report.researchDeferred).toEqual(result.plan.researchDeferred);
  });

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
      "dry run: estimated provider calls were not made; discovery seeds and market inference were not planned; competitive requests are selected only during collection"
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

  it("excludes reviewed queries when they are the only candidates for paid collection", async () => {
    const state = makeState();
    state.runs.push({
      id: "topic-map-review",
      kind: "SEO",
      promptVersion: "topic-map-v1",
      siteId: "site-1",
      projectId: "proj-1",
      status: "COMPLETED",
      idempotencyKey: "topic-map:site-1:2026-11",
      title: "Topic map",
      brief: {},
      report: { map: { clusters: [{ excludedQueries: [{ query: "query 1" }] }] } },
      costMicros: 0,
      sourceCount: 0,
      findingCount: 0,
      actionCount: 0,
      startedAt: null,
      completedAt: new Date("2026-11-05T00:00:00Z"),
      createdAt: new Date("2026-11-05T00:00:00Z"),
      updatedAt: new Date("2026-11-05T00:00:00Z"),
      errorCode: null,
    });
    const deps = makeDeps(state);
    const result = await runMonthlyBundle(
      makeDb(state, {
        ranks: [{
          dimensions: { query: "query 1", windowRole: "current" },
          metrics: { "first_party:impressions": { value: 10 } },
        }],
      }) as never,
      { siteId: "site-1", month: "2026-11", mode: "dry-run", caps: {
        keywordQueries: 1, serpQueries: 1, aeoQuestions: 1, discoverySeeds: 1,
      } },
      deps
    );
    expect(result.plan.selected.keywordQueries).toEqual([]);
    expect(result.plan.selected.serpQueries).toEqual([]);
    expect(result.plan.missing.keywordQueries).toEqual([]);
    expect(result.plan.missing.serpQueries).toEqual([]);
    expect(deps.calls.keyword).toBe(0);
    expect(deps.calls.serp).toBe(0);
    expect(result.plan.coverage.reviewExcludedQueries).toBe(1);
  });

  it("excludes off-topic queries when they are the only paid candidates", async () => {
    const state = makeState();
    const taxonomy = {
      version: 1,
      proposedBy: "human",
      model: null,
      generatedAt: "2026-11-01T00:00:00.000Z",
      topics: [{
        slug: "restoration",
        name: "Furniture restoration",
        kind: "market",
        intent: "commercial",
        relevance: "high",
        coverageKind: "service",
        offerKey: "restoration",
        market: { scope: "local", places: ["Normandie"] },
        need: { terms: ["restoration"] },
        rationale: "The business restores furniture.",
        requireAny: ["restoration"],
        terms: ["restoration"],
        pageTerms: ["restoration"],
        actionHint: "Restore furniture.",
      }],
      pageTypeRules: [],
      excludePaths: [],
      newsQueries: [],
      summary: null,
    };
    const deps = makeDeps(state);
    const result = await runMonthlyBundle(
      makeDb(state, {
        taxonomy,
        ranks: [{
          dimensions: { query: "query 1", windowRole: "current" },
          metrics: { "first_party:impressions": { value: 10 } },
        }],
      }) as never,
      { siteId: "site-1", month: "2026-11", mode: "dry-run", caps: {
        keywordQueries: 1, serpQueries: 1, aeoQuestions: 1, discoverySeeds: 1,
      } },
      deps
    );
    expect(result.plan.selected.keywordQueries).toEqual([]);
    expect(result.plan.selected.serpQueries).toEqual([]);
    expect(result.plan.missing.keywordQueries).toEqual([]);
    expect(result.plan.missing.serpQueries).toEqual([]);
    expect(result.plan.coverage.offTopicQueries).toBe(1);
    expect(result.plan.warnings.join(" ")).not.toContain("no approved topic taxonomy");
    expect(deps.calls.keyword).toBe(0);
    expect(deps.calls.serp).toBe(0);
    expect(result.plan.warnings.join(" ")).toMatch(/off.topic|excluded/i);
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

  it("proposes discovery from the resolved market and complete offer/query inventory, including zero-visibility queries", async () => {
    const state = makeState();
    state.evidence.push({
      id: "measured-zero",
      kind: "keyword_metrics",
      observedAt: new Date("2026-11-05T10:00:00Z"),
      dimensions: { query: "measured zero volume", locale: "en:2840" },
      metrics: { "provider:volume": { value: 0 } },
    });
    const marketScope = {
      default: "local",
      offers: [
        { offer: "Local restoration", scope: "local", markets: ["Normandie"] },
        { offer: "National lighting", scope: "national", markets: ["France"] },
        { offer: "International consulting", scope: "international", markets: ["Europe", "North America"] },
      ],
    };
    const db = makeDb(state, {
      marketScope,
      ranks: [{
        dimensions: { query: "zero-visibility service", windowRole: "current" },
        metrics: { "first_party:impressions": { value: 0 } },
      }],
    });
    let proposalInput: Parameters<BundleDeps["proposeDiscoverySeeds"]>[0] | undefined;
    const deps = makeDeps(state, {
      resolveLocale: async () => ({
        language: "en",
        languageCode: "en",
        country: "US",
        locationCode: 2840,
      }),
      proposeDiscoverySeeds: async (input) => {
        proposalInput = input;
        return {
          seeds: ["new buyer phrase", "another buyer phrase"],
          source: "model",
          model: "test-model",
          error: null,
          excluded: 2,
        };
      },
    });

    const result = await runMonthlyBundle(
      db as never,
      {
        siteId: "site-1", month: "2026-11", mode: "execute", approval: "owner",
        language: "en", country: "US",
        caps: { keywordQueries: 1, serpQueries: 1, aeoQuestions: 1, discoverySeeds: 2 },
      },
      deps,
    );

    expect(proposalInput).toMatchObject({
      domain: "atelier.example",
      language: "en",
      market: { country: "US", locationCode: 2840 },
      offers: marketScope.offers,
      knownQueries: ["zero-visibility service", "measured zero volume"],
      limit: 6,
    });
    expect(result.plan.selected.discoverySeeds).toEqual(["new buyer phrase", "another buyer phrase"]);
    expect(result.plan.coverage.discoverySeedsExcluded).toBe(2);
    expect(result.plan.warnings).toContain("2 invalid, duplicate or already measured discovery seed(s) excluded");
    expect(result.receipt?.report).toMatchObject({
      discovery: { source: "model", model: "test-model", error: null },
      coverage: { discoverySeedsExcluded: 2 },
      selected: { discoverySeeds: ["new buyer phrase", "another buyer phrase"] },
    });
  });

  it("keeps a valid empty inference distinct from disabled inference and records it in the receipt", async () => {
    const state = makeState();
    const deps = makeDeps(state, {
      proposeDiscoverySeeds: async () => ({ seeds: [], source: "model", model: "test-model", error: null }),
    });
    const result = await runMonthlyBundle(
      makeDb(state) as never,
      { siteId: "site-1", month: "2026-11", mode: "execute", approval: "owner" },
      deps,
    );

    expect(result.status).toBe("completed");
    expect(result.plan.selected.discoverySeeds).toEqual([]);
    expect(result.plan.warnings).not.toContain(
      "discovery seeds were not planned because inference is disabled for this mode",
    );
    expect(result.receipt?.report).toMatchObject({
      discovery: { source: "model", model: "test-model", error: null },
      selected: { discoverySeeds: [] },
    });
  });

  it("does not run disabled inference in dry-run and preserves inference failure in an execute receipt", async () => {
    const dryState = makeState();
    const dryDeps = makeDeps(dryState);
    const propose = vi.spyOn(dryDeps, "proposeDiscoverySeeds");
    const dry = await runMonthlyBundle(
      makeDb(dryState) as never,
      { siteId: "site-1", month: "2026-11", mode: "dry-run" },
      dryDeps,
    );
    expect(propose).not.toHaveBeenCalled();
    expect(dry.plan.warnings).toContain(
      "discovery seeds were not planned because inference is disabled for this mode",
    );

    const failedState = makeState();
    const failed = await runMonthlyBundle(
      makeDb(failedState) as never,
      { siteId: "site-1", month: "2026-11", mode: "execute", approval: "owner" },
      makeDeps(failedState, {
        proposeDiscoverySeeds: async () => ({
          seeds: [], source: "none", model: "test-model", error: "inference provider unavailable",
        }),
      }),
    );
    expect(failed.status).toBe("partial");
    expect(failed.plan.selected.discoverySeeds).toEqual([]);
    expect(failed.plan.warnings).toContain("discovery seed proposal unavailable: inference provider unavailable");
    expect(failed.receipt?.report).toMatchObject({
      discovery: { source: "none", model: "test-model", error: "inference provider unavailable" },
      warnings: expect.arrayContaining(["discovery seed proposal unavailable: inference provider unavailable"]),
    });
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
      "competitive",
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

  it.each([
    { reason: "pending dispatch", status: "RESERVED" },
    { reason: "unreported uncertainty", status: "UNCERTAIN" },
    { reason: "settled above receipt", status: "SETTLED", actual: 5_001 },
    { reason: "missing settlement amount", status: "SETTLED", actual: null },
    { reason: "missing paid call", status: "SETTLED", receipt: { paidCalls: 0 } },
    { reason: "negative commitment", status: "SETTLED", receipt: { committedMicros: -1 } },
    { reason: "fractional count", status: "SETTLED", receipt: { paidCalls: 1.5 } },
    { reason: "conflicting totals", status: "SETTLED", receipt: { committedMicros: 6_000 } },
    { reason: "unknown total without estimate", status: "SETTLED", receipt: { actualMicros: null } },
    { reason: "unknown charge with a known total", status: "UNCERTAIN", receipt: { uncertainMicros: 2_000 } },
    { reason: "uncertainty exceeds commitment", status: "UNCERTAIN", receipt: { actualMicros: null, uncertainMicros: 5_001 } },
    { reason: "settlement hidden by an estimate", status: "SETTLED", actual: 4_000, receipt: { actualMicros: null, uncertainMicros: 2_000 } },
  ])("requires reconciliation before a resume: $reason", async ({ status, actual, receipt }) => {
    const state = makeState();
    seedPartialDiscoveryRun(state);
    const run = state.runs[0];
    run.costMicros = 5_000;
    run.report = { bundle: { caps: { capMicros: 300_000 }, committedMicros: 5_000, actualMicros: 5_000, paidCalls: 1, ...receipt } };
    state.reservations.push({
      detail: { runId: run.id }, period: "2026-10", status, amountMicros: BigInt(2_000),
      actualCostMicros: status === "SETTLED" && actual !== null ? BigInt(actual ?? 2_000) : null,
    });
    const deps = makeDeps(state);
    const resolve = vi.spyOn(deps, "resolveLocale");
    await expect(runMonthlyBundle(makeDb(state) as never, {
      siteId: "site-1", month: "2026-11", mode: "execute", approval: "resume", resume: true,
    }, deps)).rejects.toThrow(/reconcile/);
    expect(resolve).not.toHaveBeenCalled();
    expect(run.brief).toMatchObject({ attemptToken: "original-attempt" });
    expect(run.status).toBe("PARTIAL");
  });

  it.each([true, false])("keeps prior charges separate from reusable observations (uncertain: %s)", async (uncertain) => {
    const state = makeState();
    seedPartialDiscoveryRun(state, []);
    const run = state.runs[0];
    run.brief = originalResumeBrief({ capMicros: 300_000, selected: { discoverySeeds: [], serpQueries: [] } });
    run.costMicros = 5_000;
    const totals = {
      paidCalls: 2, committedMicros: 5_000, actualMicros: uncertain ? null : 5_000, uncertainMicros: uncertain ? 2_000 : 0,
    };
    run.report = { bundle: totals };
    const detail = { runId: run.id };
    const pending = { status: "RESERVED", amountMicros: BigInt(1_000), actualCostMicros: null };
    state.reservations.push(
      { ...pending, detail, siteId: "other-site" },
      { ...pending, detail, projectId: "other-project" },
      { ...pending, detail: { runId: "another-run" } },
      { ...pending, detail, status: "RELEASED" },
      { detail, status: "SETTLED", amountMicros: BigInt(6_000), actualCostMicros: BigInt(3_000) },
      { detail, status: uncertain ? "UNCERTAIN" : "SETTLED", amountMicros: BigInt(2_000), actualCostMicros: uncertain ? null : BigInt(2_000) },
    );
    state.evidence.push({
      id: "independent-observation", kind: "keyword_metrics", observedAt: new Date("2026-11-04T00:00:00Z"),
      dimensions: { query: "query 1", locale: "fr:2250", product: "keyword_overview" }, metrics: { "provider:volume": { value: 0 } },
    });
    const deps = makeDeps(state);
    const db = makeDb(state);
    for (let attempt = 0; attempt < (uncertain ? 2 : 1); attempt++) {
      const result = await runMonthlyBundle(db as never, {
        siteId: "site-1", month: "2026-11", mode: "execute", approval: "resume", resume: true,
      }, deps);
      expect(result.plan.reuse.keywordQueries).toEqual(["query 1"]);
      expect(deps.calls.keyword).toBe(0);
      expect(result).toMatchObject({ status: uncertain ? "partial" : "completed", paidCalls: 2, totalCostMicros: 5_000 });
      expect(result.receipt?.report).toMatchObject({
        bundle: { ...totals, attemptMicros: 0, attemptPaidCalls: 0 },
        ...(uncertain ? { warnings: expect.arrayContaining([expect.stringContaining("prior provider charges remain unknown")]) } : {}),
      });
    }
  });

  it.each([
    { committed: 0, ceiling: 295_000 },
    { committed: 730_000, ceiling: 270_000 },
  ])("limits competitive collection to the smaller remaining allowance on resume ($committed committed)", async ({ committed, ceiling }) => {
    const state = makeState();
    seedCompletedRun(state);
    Object.assign(state.runs[0], {
      status: "PARTIAL", costMicros: 5_000,
      brief: originalResumeBrief(),
      report: { bundle: { actualMicros: 5_000, paidCalls: 3, caps: { capMicros: 300_000 } } },
    });
    state.reservations.push({ status: "SETTLED", amountMicros: BigInt(committed), actualCostMicros: BigInt(committed), detail: { runId: "other-run" } });
    const deps = makeDeps(state);
    const collect = vi.spyOn(deps, "collectCompetitive").mockResolvedValue({
      name: "competitive", status: "stored", stored: 2, reused: 0, evidenceIds: ["maps", "labs"],
      paidCalls: 2, costMicros: 14_120, partial: true,
      detail: { receipts: [{ status: "ok" }, { status: "empty" }, { status: "skipped" }], capReached: true },
    });
    const db = makeDb(state);
    const input = { siteId: "site-1", month: "2026-11", approval: "owner", caps: { capMicros: 500_000 } };
    await runMonthlyBundle(db as never, { ...input, mode: "dry-run" }, deps);
    await runMonthlyBundle(db as never, { ...input, mode: "execute" }, deps);
    expect(collect).not.toHaveBeenCalled();
    const result = await runMonthlyBundle(db as never, { ...input, mode: "execute", resume: true }, deps);
    const earlierCost = result.sections.filter(section => section.name !== "competitive")
      .reduce((sum, section) => sum + section.costMicros, 0);
    expect(collect).toHaveBeenCalledTimes(1);
    expect(collect.mock.calls[0][1]).toMatchObject({
      siteId: "site-1", projectId: "proj-1", runId: "run-existing", languageCode: "fr", locationCode: 2250,
      remainingMicros: ceiling - earlierCost, resumeMeasurements: [],
    });
    expect(result.status).toBe("partial");
    expect(result.totalCostMicros).toBe(5_000 + earlierCost + 14_120);
    expect(result.receipt?.report).toMatchObject({
      bundle: { actualMicros: result.totalCostMicros, attemptMicros: earlierCost + 14_120,
        paidCalls: result.paidCalls, attemptPaidCalls: result.paidCalls - 3 },
      sections: expect.arrayContaining([expect.objectContaining({
        name: "competitive", paidCalls: 2, costMicros: 14_120, evidenceIds: ["maps", "labs"],
        detail: { receipts: [{ status: "ok" }, { status: "empty" }, { status: "skipped" }], capReached: true },
      })]),
    });
    const retry = await runMonthlyBundle(db as never, { ...input, mode: "execute" }, deps);
    expect(retry).toMatchObject({ status: "existing", paidCalls: 0, totalCostMicros: result.totalCostMicros });
    expect(collect).toHaveBeenCalledTimes(1);
  });

  it("reports unavailable competition evidence without losing earlier measurements or news", async () => {
    const state = makeState();
    const result = await runMonthlyBundle(makeDb(state) as never, {
      siteId: "site-1", month: "2026-11", mode: "execute", approval: "owner",
    }, makeDeps(state, { collectCompetitive: async () => { throw new Error("history unavailable"); } }));
    expect(result.status).toBe("partial");
    expect(result.sections.find(section => section.name === "competitive"))
      .toMatchObject({ status: "failed", error: "history unavailable", costMicros: 0 });
    expect(result.sections.find(section => section.name === "serp_snapshots")?.stored).toBeGreaterThan(0);
    expect(result.sections.at(-1)).toMatchObject({ name: "news_events", status: "stored" });
    expect(result.receipt?.report).toMatchObject({ errors: ["competitive: history unavailable"] });
  });

  it("carries prior actual spend and paid calls into a resumed receipt", async () => {
    const state = makeState();
    state.runs.push({
      id: "run-partial", kind: "SEO", promptVersion: "monthly-bundle-v1",
      siteId: "site-1", projectId: "proj-1", status: "PARTIAL",
      idempotencyKey: "monthly:site-1:2026-11:bundle", title: "Monthly evidence bundle",
      brief: originalResumeBrief(),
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
    expect(state.runs[0].brief).toMatchObject({ approvalReference: "owner-2026-11" });
    expect(result.receipt?.report).toMatchObject({
      bundle: { approvalReference: "owner-2026-11" },
      previousAttempt: { bundle: { actualMicros: 5_000, paidCalls: 7 } },
    });
  });

  it("rejects a changed project before planning or purchasing", async () => {
    const state = makeState();
    const deps = makeDeps(state);
    await expect(runMonthlyBundle(makeDb(state) as never, {
      siteId: "site-1", projectId: "different", month: "2026-11", mode: "execute", approval: "owner",
    }, deps)).rejects.toThrow("bundle project changed");
    expect(state.creates).toBe(0);
    expect(deps.calls.keyword).toBe(0);
  });

  it.each(["attempt", "approval", "site", "domain", "project"] as const)(
    "guards provider dispatch and finalization when %s authority changes",
    async (changed) => {
      const state = makeState();
      const db = makeDb(state) as ReturnType<typeof makeDb>;
      let dispatchAllowed = false;
      const deps = makeDeps(state, {
        proposeDiscoverySeeds: async () => ({ seeds: [], source: "none", model: null, error: null }),
        collectKeywordMetrics: async (_db, input) => {
          const run = state.runs[0];
          if (changed === "attempt" || changed === "approval") {
            run.brief = {
              ...(run.brief as Record<string, unknown>),
              ...(changed === "attempt" ? { attemptToken: "replaced" } : { approvalReference: "different-owner" }),
            };
          } else if (changed === "site") {
            run.siteId = "different-site";
          } else if (changed === "domain") {
            (await db.site.findUnique()).domain = "different.example";
          } else {
            run.projectId = "different-project";
            (await db.site.findUnique()).projectId = "different-project";
          }
          await input.bundle!.beforeDispatch(12_000);
          dispatchAllowed = true;
          input.bundle!.recordCharge(12_000);
          throw new Error("unexpected provider dispatch");
        },
      });
      await expect(runMonthlyBundle(
        db as never,
        { siteId: "site-1", month: "2026-11", mode: "execute", approval: "owner" },
        deps
      )).rejects.toThrow();
      expect(dispatchAllowed).toBe(false);
    }
  );

  it("refuses finalization when sourceCount changes after its read", async () => {
    const state = makeState();
    const db = makeDb(state, {
      beforeUpdateMany: (where) => {
        if (typeof where === "object" && where !== null && "sourceCount" in where) {
          state.runs[0].sourceCount += 1;
        }
      },
    });
    await expect(runMonthlyBundle(
      db as never,
      { siteId: "site-1", month: "2026-11", mode: "execute", approval: "owner" },
      makeDeps(state, {
        proposeDiscoverySeeds: async () => ({ seeds: [], source: "none", model: null, error: null }),
        fetchNews: async () => [],
        saveNews: async () => [],
      })
    )).rejects.toThrow(/attempt changed before completion/);
    expect(state.runs[0].sourceCount).toBe(1);
    expect(state.runs[0].status).toBe("RUNNING");
  });

  it("refuses a resume whose remaining cumulative cap cannot cover its estimate", async () => {
    const state = makeState();
    state.runs.push({
      id: "run-partial", kind: "SEO", promptVersion: "monthly-bundle-v1",
      siteId: "site-1", projectId: "proj-1", status: "PARTIAL",
      idempotencyKey: "monthly:site-1:2026-11:bundle", title: "Monthly evidence bundle",
       brief: originalResumeBrief({ capMicros: 300_000 }),
       report: { bundle: { actualMicros: 299_000, paidCalls: 10, caps: { capMicros: 300_000 } } }, costMicros: 299_000,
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

  it.each(["receipt", "brief"])("recovers the approved cap from the %s before resuming", async (source) => {
    const state = makeState();
    state.runs.push({
      id: "run-partial", kind: "SEO", promptVersion: "monthly-bundle-v1",
      siteId: "site-1", projectId: "proj-1", status: source === "brief" ? "FAILED" : "PARTIAL",
      idempotencyKey: "monthly:site-1:2026-11:bundle", title: "Monthly evidence bundle",
      brief: originalResumeBrief({ ...(source === "brief" ? { capMicros: 10_000 } : {}) }),
      report: source === "brief"
        ? null
        : { bundle: { actualMicros: 5_000, paidCalls: 1, caps: { capMicros: 10_000 }, locale: originalResumeBrief().locale, selected: originalResumeBrief().selected } },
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
    expect(state.runs[0].status).toBe(source === "brief" ? "FAILED" : "PARTIAL");
  });

  it("refuses a resume after the run revision changed since the initial read", async () => {
    const state = makeState();
    state.runs.push({
      id: "run-partial", kind: "SEO", promptVersion: "monthly-bundle-v1",
      siteId: "site-1", projectId: "proj-1", status: "PARTIAL",
      idempotencyKey: "monthly:site-1:2026-11:bundle", title: "Monthly evidence bundle",
      brief: originalResumeBrief({ capMicros: 300_000 }),
      report: { bundle: { actualMicros: 0, paidCalls: 0, caps: { capMicros: 300_000 } } },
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
      id: "run-partial", kind: "SEO", promptVersion: "monthly-bundle-v1",
      siteId: "site-1", projectId: "proj-1", status: "PARTIAL",
      idempotencyKey: "monthly:site-1:2026-11:bundle", title: "Monthly evidence bundle",
      brief: originalResumeBrief({ capMicros: 300_000 }),
      report: { bundle: { actualMicros: 0, paidCalls: 0, caps: { capMicros: 300_000 } } }, costMicros: 0,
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

  it.each([
    { uncertain: false, label: "known" },
    { uncertain: true, label: "uncertain" },
  ])("counts a $label dispatched charge once when collection/storage fails", async ({ uncertain }) => {
    const state = makeState();
    const deps = makeDeps(state, {
      collectKeywordMetrics: async (_db, input) => {
        await input.bundle!.beforeDispatch(12_000);
        input.bundle!.recordCharge(12_000, uncertain);
        throw new Error("storage or settlement failed after dispatch");
      },
      proposeDiscoverySeeds: async () => ({ seeds: [], source: "none", model: null, error: null }),
      collectKeywordDiscovery: async () => ({ evidence: [], spentMicros: 0 }),
      collectSerpSnapshots: async () => ({ evidence: [], spentMicros: 0 }),
      collectAiOverviews: async () => ({ evidence: [], spentMicros: 0, absent: [], failed: [] }),
    });
    const result = await runMonthlyBundle(
      makeDb(state) as never,
      { siteId: "site-1", month: "2026-11", mode: "execute", approval: "owner" },
      deps
    );
    expect(result.totalCostMicros).toBeGreaterThanOrEqual(12_000);
    expect(result.paidCalls).toBeGreaterThan(0);
    const keyword = result.sections.find((section) => section.name === "keyword_metrics");
    expect(keyword).toMatchObject({
      status: "failed",
      costMicros: 12_000,
      ...(uncertain ? { uncertainMicros: 12_000, partial: true } : {}),
    });
    if (uncertain) {
      expect((result.receipt?.report as { bundle: { actualMicros: number | null; uncertainMicros: number } }).bundle)
        .toMatchObject({ actualMicros: null, uncertainMicros: 12_000 });
    } else {
      expect((result.receipt?.report as { bundle: { actualMicros: number } }).bundle.actualMicros)
        .toBe(result.totalCostMicros);
    }
  });

  it("retains prior news sources when a resumed attempt stores no new sources", async () => {
    const state = makeState();
    seedCompletedRun(state);
    Object.assign(state.runs[0], {
      status: "PARTIAL",
      brief: originalResumeBrief(),
      report: { bundle: { actualMicros: 0, paidCalls: 0, caps: { capMicros: 300_000 } } },
      sourceCount: 7,
      costMicros: 0,
    });
    const result = await runMonthlyBundle(
      makeDb(state) as never,
      { siteId: "site-1", month: "2026-11", mode: "execute", approval: "owner", resume: true },
      makeDeps(state, { fetchNews: async () => [], saveNews: async () => [] })
    );
    expect(result.receipt?.sourceCount).toBe(7);
    expect(state.runs[0].sourceCount).toBe(7);
  });

  it.each([
    { existingProduct: "keyword_related", missingProduct: "keyword_suggestions" },
    { existingProduct: "keyword_suggestions", missingProduct: "keyword_related" },
  ])(
    "resumes only the missing discovery product ($missingProduct), using the original seed without reinference",
    async ({ existingProduct, missingProduct }) => {
      const state = makeState();
      seedPartialDiscoveryRun(state);
      state.evidence.push({
        id: `existing-${existingProduct}`,
        kind: "keyword_metrics",
        observedAt: new Date("2026-11-05T10:00:00Z"),
        dimensions: { seed: "original discovery seed", product: existingProduct, locale: "fr:2250" },
        metrics: {},
      });
      const deps = makeDeps(state, {
        collectKeywordMetrics: async () => ({ evidence: [], spentMicros: 0 }),
        collectSerpSnapshots: async () => ({ evidence: [], spentMicros: 0 }),
        collectAiOverviews: async () => ({ evidence: [], spentMicros: 0, absent: [], failed: [] }),
      });
      const propose = vi.spyOn(deps, "proposeDiscoverySeeds");
      const collect = vi.spyOn(deps, "collectKeywordDiscovery");
      const result = await runMonthlyBundle(
        makeDb(state) as never,
        {
          siteId: "site-1",
          month: "2026-11",
          mode: "execute",
          approval: "owner",
          resume: true,
          caps: { capMicros: 300_000, keywordQueries: 40, serpQueries: 1, aeoQuestions: 1, discoverySeeds: 1 },
        },
        deps
      );
      expect(propose).not.toHaveBeenCalled();
      expect(collect).toHaveBeenCalledTimes(1);
      expect(collect.mock.calls[0][1]).toMatchObject({
        discoveryProduct: missingProduct,
        queries: ["original discovery seed"],
        languageCode: "fr",
        locationCode: 2250,
      });
      expect(result.plan.selected.discoverySeeds).toEqual(["original discovery seed"]);
      expect(result.plan.missing.discoverySources).toEqual([
        { seed: "original discovery seed", product: missingProduct },
      ]);
      expect(result.totalCostMicros).toBe(12_000);
      // Existing evidence is independent of this run. Only the three new
      // dispatches (keyword, one discovery source and SERP) count.
      expect(result.paidCalls).toBe(3);
      expect(result.sections.find((section) => section.name === "keyword_discovery"))
        .toMatchObject({ status: "stored", stored: 1, reused: 1, paidCalls: 1, costMicros: 12_000 });
    }
  );

  it("does not reuse discovery products from another month or locale", async () => {
    const state = makeState();
    seedPartialDiscoveryRun(state);
    state.evidence.push(
      {
        id: "old-month",
        kind: "keyword_metrics",
        observedAt: new Date("2026-10-31T23:59:59Z"),
        dimensions: { seed: "original discovery seed", product: "keyword_related", locale: "fr:2250" },
        metrics: {},
      },
      {
        id: "other-locale",
        kind: "keyword_metrics",
        observedAt: new Date("2026-11-05T10:00:00Z"),
        dimensions: { seed: "original discovery seed", product: "keyword_suggestions", locale: "en:2250" },
        metrics: {},
      }
    );
    const result = await runMonthlyBundle(
      makeDb(state) as never,
      {
        siteId: "site-1",
        month: "2026-11",
        mode: "execute",
        approval: "owner",
        resume: true,
        caps: { keywordQueries: 1, serpQueries: 1, aeoQuestions: 1, discoverySeeds: 1 },
      },
      makeDeps(state)
    );
    expect(result.plan.selected.discoverySeeds).toEqual(["original discovery seed"]);
    expect(result.plan.missing.discoverySources).toEqual([
      { seed: "original discovery seed", product: "keyword_related" },
      { seed: "original discovery seed", product: "keyword_suggestions" },
    ]);
  });

  it("does not treat missing or null volume as measured, but finite zero volume is measured", async () => {
    const state = makeState();
    const observedAt = new Date("2026-11-05T10:00:00Z");
    state.evidence.push(
      {
        id: "missing-volume",
        kind: "keyword_metrics",
        observedAt,
        dimensions: { query: "missing volume", locale: "fr:2250", product: "keyword_overview" },
        metrics: {},
      },
      {
        id: "null-volume",
        kind: "keyword_metrics",
        observedAt,
        dimensions: { query: "null volume", locale: "fr:2250", product: "keyword_overview" },
        metrics: { "provider:volume": { value: null } },
      },
      {
        id: "zero-volume",
        kind: "keyword_metrics",
        observedAt,
        dimensions: { query: "zero volume", locale: "fr:2250", product: "keyword_overview" },
        metrics: { "provider:volume": { value: 0 } },
      }
    );
    const result = await runMonthlyBundle(
      makeDb(state, {
        ranks: ["missing volume", "null volume", "zero volume"].map((query) => ({
          dimensions: { query, windowRole: "current" },
          metrics: { "first_party:impressions": { value: 1 } },
        })),
      }) as never,
      {
        siteId: "site-1",
        month: "2026-11",
        mode: "dry-run",
        caps: { keywordQueries: 3, serpQueries: 1, aeoQuestions: 1, discoverySeeds: 1 },
      },
      makeDeps(state)
    );
    expect(result.plan.selected.keywordQueries).toEqual(["missing volume", "null volume", "zero volume"]);
    expect(result.plan.reuse.keywordQueries).toContain("zero volume");
  });

  it("resumes a partial receipt from its original full brief despite new ranks and PAA evidence", async () => {
    const state = makeState();
    const locale = {
      language: "fr",
      languageCode: "fr",
      country: "FR",
      locationCode: 2250,
      marketSource: "audience",
      unresolved: null,
    };
    const selected = {
      keywordQueries: ["query 1"],
      serpQueries: ["query 1"],
      aeoQuestions: ["Question already planned?"],
      discoverySeeds: [],
    };
    state.runs.push({
      id: "run-original-partial",
      kind: "SEO",
      promptVersion: "monthly-bundle-v1",
      siteId: "site-1",
      projectId: "proj-1",
      status: "PARTIAL",
      idempotencyKey: "monthly:site-1:2026-11:bundle",
      title: "Monthly evidence bundle",
      brief: {
        month: "2026-11",
        idempotencyKey: "monthly:site-1:2026-11:bundle",
        approvalReference: "owner",
        attemptToken: "original-attempt",
        domain: "atelier.example",
        locale,
        caps: { capMicros: 300_000 },
        selected,
        reuse: { keywordQueries: [], discoverySources: [], serpQueries: [], aeoQuestions: [] },
        missing: { keywordQueries: ["query 1"], discoverySources: [], serpQueries: ["query 1"], aeoQuestions: ["Question already planned?"] },
      },
      report: {
        bundle: { locale, selected, actualMicros: 12_000, paidCalls: 1, caps: { capMicros: 300_000 } },
      },
      costMicros: 12_000,
      sourceCount: 0,
      findingCount: 0,
      actionCount: 0,
      startedAt: new Date("2026-11-01T10:00:00Z"),
      completedAt: new Date("2026-11-01T10:05:00Z"),
      createdAt: new Date("2026-11-01T10:00:00Z"),
      updatedAt: new Date("2026-11-01T10:05:00Z"),
      errorCode: "BUNDLE_PARTIAL",
    });
    state.evidence.push({
      id: "original-paa-before-partial",
      kind: "serp_snapshot",
      observedAt: new Date("2026-11-10T10:00:00Z"),
      rawResponseId: "original-paa-response",
      dimensions: { query: "query 1", locale: "fr:2250" },
      metrics: {},
      rawResponse: {
        provider: "dataforseo",
        product: "serp",
        endpoint: "google/organic/live/advanced",
        locale: "fr:2250",
        status: "succeeded",
        payload: { query: "query 1", peopleAlsoAsk: [{ question: "Question already planned?" }] },
      },
    }, {
      id: "new-paa-after-partial",
      kind: "serp_snapshot",
      observedAt: new Date("2026-11-20T10:00:00Z"),
      rawResponseId: "new-paa-response",
      dimensions: { query: "new rank query", locale: "fr:2250" },
      metrics: {},
      rawResponse: {
        provider: "dataforseo",
        product: "serp",
        endpoint: "google/organic/live/advanced",
        locale: "fr:2250",
        status: "succeeded",
        payload: { query: "new rank query", peopleAlsoAsk: [{ question: "New question after failure?" }] },
      },
    });
    const deps = makeDeps(state, {
      collectKeywordMetrics: async () => ({ evidence: [], spentMicros: 0 }),
      collectSerpSnapshots: async () => ({ evidence: [], spentMicros: 0 }),
      collectAiOverviews: async () => ({ evidence: [], spentMicros: 0, absent: [], failed: [] }),
    });
    const propose = vi.spyOn(deps, "proposeDiscoverySeeds");
    const result = await runMonthlyBundle(
      makeDb(state, {
        ranks: [
          { dimensions: { query: "new rank query", windowRole: "current" }, metrics: { "first_party:impressions": { value: 50_000 } } },
          { dimensions: { query: "query 1", windowRole: "current" }, metrics: { "first_party:impressions": { value: 1 } } },
        ],
      }) as never,
      {
        siteId: "site-1",
        month: "2026-11",
        mode: "execute",
        approval: "owner",
        resume: true,
        caps: { keywordQueries: 2, serpQueries: 2, aeoQuestions: 2, discoverySeeds: 1 },
      },
      deps
    );
    expect(propose).not.toHaveBeenCalled();
    expect(result.plan.selected.keywordQueries).toEqual(["query 1"]);
    expect(result.plan.selected.serpQueries).toEqual(["query 1"]);
    expect(result.plan.selected.aeoQuestions).toEqual(["Question already planned?"]);
    expect(result.plan.selected.discoverySeeds).toEqual([]);
  });

  it("rejects resume when the requested provider locale differs from the original brief", async () => {
    const state = makeState();
    seedPartialDiscoveryRun(state);
    state.runs[0].brief = originalResumeBrief({
      locale: {
        language: "fr",
        languageCode: "fr",
        country: "FR",
        locationCode: 2250,
        marketSource: "audience",
        unresolved: null,
      },
      capMicros: 300_000,
    });
    await expect(runMonthlyBundle(
      makeDb(state) as never,
      {
        siteId: "site-1",
        month: "2026-11",
        mode: "execute",
        approval: "owner",
        resume: true,
        language: "en",
        country: "US",
      },
      makeDeps(state)
    )).rejects.toThrow(/locale/i);
  });

  it("rejects resume when the original positive approved cap is missing from both brief and report", async () => {
    const state = makeState();
    seedPartialDiscoveryRun(state);
    state.runs[0].brief = originalResumeBrief({ capMicros: null });
    state.runs[0].report = {
      bundle: {
        locale: originalResumeBrief().locale,
        selected: originalResumeBrief().selected,
        actualMicros: 0,
        paidCalls: 0,
      },
    };
    await expect(runMonthlyBundle(
      makeDb(state) as never,
      { siteId: "site-1", month: "2026-11", mode: "execute", approval: "owner", resume: true },
      makeDeps(state)
    )).rejects.toThrow(/original/i);
  });

  it("refuses --resume without an existing run before any provider dispatch", async () => {
    const state = makeState();
    const deps = makeDeps(state);
    await expect(runMonthlyBundle(
      makeDb(state) as never,
      { siteId: "site-1", month: "2026-11", mode: "execute", approval: "owner", resume: true },
      deps
    )).rejects.toThrow(/resume|existing/i);
    expect(state.creates).toBe(0);
    expect(deps.calls).toEqual({ keyword: 0, discovery: 0, serp: 0, aeo: 0, news: 0, save: 0 });
  });

  it("restores the full original selection, locale, and cap from the report when the brief lacks them", async () => {
    const state = makeState();
    seedPartialDiscoveryRun(state, []);
    const original = originalResumeBrief({
      selected: {
        keywordQueries: ["query 1"],
        discoverySeeds: [],
        serpQueries: ["query 1"],
        aeoQuestions: [],
      },
    });
    state.runs[0].brief = {
      month: "2026-11",
      approvalReference: "owner",
      attemptToken: "original-attempt",
      domain: "atelier.example",
    };
    state.runs[0].report = {
      bundle: {
        actualMicros: 0,
        paidCalls: 0,
        locale: original.locale,
        selected: original.selected,
        caps: { capMicros: 300_000 },
      },
    };
    const deps = makeDeps(state, {
      collectKeywordMetrics: async () => ({ evidence: [], spentMicros: 0 }),
      collectSerpSnapshots: async () => ({ evidence: [], spentMicros: 0 }),
      collectAiOverviews: async () => ({ evidence: [], spentMicros: 0, absent: [], failed: [] }),
    });
    const result = await runMonthlyBundle(
      makeDb(state, {
        ranks: [
          { dimensions: { query: "query 1", windowRole: "current" }, metrics: { "first_party:impressions": { value: 1 } } },
          { dimensions: { query: "new query", windowRole: "current" }, metrics: { "first_party:impressions": { value: 100_000 } } },
        ],
      }) as never,
      { siteId: "site-1", month: "2026-11", mode: "execute", approval: "owner", resume: true },
      deps
    );
    expect(result.plan.selected.keywordQueries).toEqual(["query 1"]);
    expect(result.plan.selected.serpQueries).toEqual(["query 1"]);
    expect(result.plan.selected.discoverySeeds).toEqual([]);
    expect(result.plan.locale).toMatchObject({ language: "fr", country: "FR", locationCode: 2250 });
  });

  it("does not purchase original selections that map review now excludes", async () => {
    const state = makeState();
    seedPartialDiscoveryRun(state, []);
    const original = originalResumeBrief({
      capMicros: 300_000,
      selected: {
        keywordQueries: ["query 1"],
        discoverySeeds: [],
        serpQueries: ["query 1"],
        aeoQuestions: [],
      },
    });
    state.runs[0].brief = original;
    state.runs[0].report = {
      bundle: { locale: original.locale, selected: original.selected, caps: { capMicros: 300_000 }, actualMicros: 0, paidCalls: 0 },
    };
    state.runs.push({
      id: "topic-map-review",
      kind: "SEO",
      promptVersion: "topic-map-v1",
      siteId: "site-1",
      projectId: "proj-1",
      status: "COMPLETED",
      idempotencyKey: "topic-map:site-1:2026-11",
      title: "Topic map",
      brief: {},
      report: { map: { clusters: [{ excludedQueries: [{ query: "query 1" }] }] } },
      costMicros: 0,
      sourceCount: 0,
      findingCount: 0,
      actionCount: 0,
      startedAt: null,
      completedAt: new Date("2026-11-05T00:00:00Z"),
      createdAt: new Date("2026-11-05T00:00:00Z"),
      updatedAt: new Date("2026-11-05T00:00:00Z"),
      errorCode: null,
    });
    const deps = makeDeps(state, {
      collectKeywordMetrics: async () => ({ evidence: [], spentMicros: 0 }),
      collectSerpSnapshots: async () => ({ evidence: [], spentMicros: 0 }),
      collectAiOverviews: async () => ({ evidence: [], spentMicros: 0, absent: [], failed: [] }),
    });
    const result = await runMonthlyBundle(
      makeDb(state, { ranks: [{ dimensions: { query: "query 1", windowRole: "current" }, metrics: {} }] }) as never,
      { siteId: "site-1", month: "2026-11", mode: "execute", approval: "owner", resume: true },
      deps
    );
    expect(result.plan.coverage.reviewExcludedQueries).toBe(1);
    expect(result.plan.selected.keywordQueries).toEqual([]);
    expect(result.plan.selected.serpQueries).toEqual([]);
    expect(deps.calls.keyword).toBe(0);
    expect(deps.calls.serp).toBe(0);
  });

  it("does not purchase a planned AEO question when its original PAA evidence is missing", async () => {
    const state = makeState();
    seedPartialDiscoveryRun(state);
    state.runs[0].brief = originalResumeBrief({
      capMicros: 300_000,
      selected: { aeoQuestions: ["Question already planned?"] },
    });
    const deps = makeDeps(state, {
      collectKeywordMetrics: async () => ({ evidence: [], spentMicros: 0 }),
      collectSerpSnapshots: async () => ({ evidence: [], spentMicros: 0 }),
      collectAiOverviews: async () => ({ evidence: [], spentMicros: 0, absent: [], failed: [] }),
    });
    const result = await runMonthlyBundle(
      makeDb(state) as never,
      {
        siteId: "site-1",
        month: "2026-11",
        mode: "execute",
        approval: "owner",
        resume: true,
        caps: { keywordQueries: 1, serpQueries: 1, aeoQuestions: 1, discoverySeeds: 1 },
      },
      deps
    );
    expect(result.plan.selected.aeoQuestions).toEqual([]);
    expect(deps.calls.aeo).toBe(0);
  });

  it("refuses resume when the original approved selection or locale is unavailable", async () => {
    const state = makeState();
    seedPartialDiscoveryRun(state);
    state.runs[0].brief = {};
    state.runs[0].report = { bundle: { actualMicros: 0, paidCalls: 0, caps: { capMicros: 300_000 } } };
    const deps = makeDeps(state);
    await expect(runMonthlyBundle(
      makeDb(state) as never,
      {
        siteId: "site-1",
        month: "2026-11",
        mode: "execute",
        approval: "owner",
        resume: true,
      },
      deps
    )).rejects.toThrow(/original/i);
    expect(state.runs[0].status).toBe("PARTIAL");
    expect(deps.calls.keyword).toBe(0);
    expect(deps.calls.discovery).toBe(0);
  });

  it("continues the second discovery product after the first fails and receipts both estimates", async () => {
    const state = makeState();
    let relatedCalls = 0;
    let suggestionsCalls = 0;
    const deps = makeDeps(state, {
      collectKeywordMetrics: async () => ({ evidence: [], spentMicros: 0 }),
      collectSerpSnapshots: async () => ({ evidence: [], spentMicros: 0 }),
      collectAiOverviews: async () => ({ evidence: [], spentMicros: 0, absent: [], failed: [] }),
      collectKeywordDiscovery: async (_db, input) => {
        if (input.discoveryProduct === "keyword_related") {
          relatedCalls++;
          await input.bundle!.beforeDispatch(12_000);
          input.bundle!.recordCharge(12_000);
          throw new Error("first discovery product failed");
        }
        suggestionsCalls++;
        return {
          evidence: [{
            id: "keyword-suggestions-evidence",
            kind: "keyword_metrics",
            observedAt: new Date("2026-11-05T10:00:00Z"),
            dimensions: {
              query: "suggested phrase",
              seed: "freediving Playa del Carmen",
              product: "keyword_suggestions",
              locale: "fr:2250",
            },
            metrics: {},
          }],
          spentMicros: 12_000,
        };
      },
    });
    const result = await runMonthlyBundle(
      makeDb(state, { ranks: [] }) as never,
      {
        siteId: "site-1",
        month: "2026-11",
        mode: "execute",
        approval: "owner",
        caps: { keywordQueries: 1, serpQueries: 1, aeoQuestions: 1, discoverySeeds: 1 },
      },
      deps
    );
    expect(relatedCalls).toBe(1);
    expect(suggestionsCalls).toBe(1);
    expect(result.status).toBe("partial");
    expect(result.totalCostMicros).toBe(24_000);
    expect(result.paidCalls).toBe(2);
    expect(result.sections.find((section) => section.name === "keyword_discovery"))
      .toMatchObject({ status: "stored", stored: 1, partial: true, costMicros: 24_000 });
    expect(result.receipt?.report).toMatchObject({
      bundle: { actualMicros: 24_000, paidCalls: 2 },
    });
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

  it.each([
    {
      label: "originally empty measurements remain empty when the later receipt omits them",
      originalMeasurements: [] as unknown[],
      secondReceiptMeasurements: undefined,
    },
    {
      label: "original measurements survive changed measurements in the later receipt",
      originalMeasurements: [{ provider: "maps", query: "original query", status: "ok" }],
      secondReceiptMeasurements: [{ provider: "labs", query: "replacement query", status: "ok" }],
    },
  ])("restores $label across two explicit resumes", async ({
    originalMeasurements,
    secondReceiptMeasurements,
  }) => {
    const state = makeState();
    const original = originalResumeBrief({
      capMicros: 300_000,
      selected: {
        keywordQueries: [],
        discoverySeeds: [],
        serpQueries: [],
        aeoQuestions: [],
      },
    });
    const originalReport = {
      bundle: {
        locale: original.locale,
        selected: original.selected,
        caps: { capMicros: 300_000 },
        actualMicros: 0,
        paidCalls: 0,
      },
      sections: [{
        name: "competitive",
        detail: {
          receipts: originalMeasurements.map((measurement) => ({ measurement })),
        },
      }],
    };
    state.runs.push({
      id: "run-competitive-resume",
      kind: "SEO",
      promptVersion: "monthly-bundle-v1",
      siteId: "site-1",
      projectId: "proj-1",
      status: "PARTIAL",
      idempotencyKey: "monthly:site-1:2026-11:bundle",
      title: "Monthly evidence bundle",
      brief: original,
      report: originalReport,
      costMicros: 0,
      sourceCount: 0,
      findingCount: 0,
      actionCount: 0,
      startedAt: new Date("2026-11-01T10:00:00Z"),
      completedAt: new Date("2026-11-01T10:05:00Z"),
      createdAt: new Date("2026-11-01T10:00:00Z"),
      updatedAt: new Date("2026-11-01T10:05:00Z"),
      errorCode: "BUNDLE_PARTIAL",
    });

    const deps = makeDeps(state, {
      collectCompetitive: async () => {
        throw new Error("simulated competitive failure");
      },
    });
    const propose = vi.spyOn(deps, "proposeDiscoverySeeds");
    const db = makeDb(state, { ranks: [] });
    const resumeInput = {
      siteId: "site-1",
      month: "2026-11",
      mode: "execute" as const,
      approval: "owner",
      resume: true,
    };

    const firstResume = await runMonthlyBundle(db as never, resumeInput, deps);
    expect(firstResume.status).toBe("partial");
    expect(firstResume.totalCostMicros).toBe(0);
    expect(firstResume.paidCalls).toBe(0);
    expect(propose).not.toHaveBeenCalled();

    // Model a later receipt whose competitive detail changed or disappeared;
    // the original receipt remains linked in previousAttempt.
    const firstReceiptReport = state.runs[0].report as Record<string, unknown>;
    state.runs[0].report = {
      ...firstReceiptReport,
      sections: secondReceiptMeasurements === undefined
        ? []
        : [{
            name: "competitive",
            detail: {
              receipts: secondReceiptMeasurements.map((measurement) => ({ measurement })),
            },
          }],
    };
    const secondInputs: Array<Parameters<BundleDeps["collectCompetitive"]>[1]> = [];
    deps.collectCompetitive = async (_db, input) => {
      secondInputs.push(input);
      return {
        name: "competitive",
        status: "skipped",
        stored: 0,
        reused: 0,
        costMicros: 0,
        evidenceIds: [],
        paidCalls: 0,
      };
    };

    const secondResume = await runMonthlyBundle(db as never, resumeInput, deps);
    expect(secondInputs).toHaveLength(1);
    expect(secondInputs[0].resumeMeasurements).toEqual(originalMeasurements);
    expect(secondInputs[0]).toMatchObject({
      languageCode: original.locale.languageCode,
      locationCode: original.locale.locationCode,
    });
    expect(secondResume.plan.caps.capMicros).toBe(300_000);
    expect(secondResume.totalCostMicros).toBe(0);
    expect(secondResume.paidCalls).toBe(0);
    expect(propose).not.toHaveBeenCalled();
  });
});
