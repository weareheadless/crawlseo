import { describe, expect, it } from "vitest";

import {
  isIndexableAuditPage,
  jobStageRole,
  jobVerdictIndex,
  loadJobMap,
  parseJobMap,
  parseVerdicts,
  resolveStoryMapPage,
  sampleForJobs,
  selectTranche,
  storyMapCoverage,
  type Job,
  type JobMap,
  type JobMapInput,
  type JobVerdict,
} from "@/lib/research/job-map";

function input(overrides: Partial<JobMapInput> = {}): JobMapInput {
  return {
    domain: "example.com",
    language: "en",
    country: "MX",
    business: {
      name: "Example Realty",
      services: ["Property listings"],
      location: "Playa del Carmen",
      serviceArea: ["Riviera Maya"],
      audience: null,
      differentiators: [],
      concerns: [],
    },
    offers: [{ offer: "Listings", scope: "local" }],
    pages: [{ path: "/properties", title: "Properties", h1: "Properties", wordCount: 800 }],
    queries: [
      { query: "tulum condos for sale", impressions: 10, volume: 500 },
      { query: "casas de cambio", impressions: 0, volume: 5_000 },
    ],
    ...overrides,
  };
}

function job(overrides: Record<string, unknown> = {}) {
  return {
    slug: "buy-tulum",
    statement: "I want to buy a condo in Tulum",
    who: "buyer",
    stage: "buy",
    language: "en",
    marketScope: "local",
    marketPlaces: ["Tulum"],
    businessFit: "serves",
    topic: {
      name: "Tulum condos",
      kind: "market",
      intent: "commercial",
      relevance: "high",
      coverageKind: "product",
      offerKey: "Listings",
      needTerms: ["tulum condos"],
      actionHint: "Check the listings page.",
    },
    queries: ["tulum condos for sale"],
    page: "/properties",
    reason: "The query names the place and the property need.",
    ...overrides,
  };
}

function verdict(overrides: Record<string, unknown> = {}) {
  return { query: "tulum condos for sale", verdict: "demand", job: "buy-tulum", reason: "", ...overrides };
}

describe("job map parsing", () => {
  it("accepts a job whose queries, page and market are supplied", () => {
    const { jobMap, rejected } = parseJobMap(
      {
        summary: "One job.",
        jobs: [job()],
        verdicts: [verdict(), { query: "casas de cambio", verdict: "noise", job: null, reason: "currency exchange" }],
      },
      input(),
      { proposedBy: "ai", model: "test-model" }
    );
    expect(rejected).toHaveLength(0);
    expect(jobMap.jobs).toHaveLength(1);
    expect(jobMap.counts).toEqual({ queries: 2, sent: 2, assigned: 2, unassigned: 0, deferred: 0, judged: 2, carried: 0 });
    expect(jobVerdictIndex(jobMap).get("casas de cambio")?.verdict).toBe("noise");
  });

  it("rejects a page that is not in the inventory", () => {
    const { jobMap, rejected } = parseJobMap(
      { jobs: [job({ page: "/invented" })], verdicts: [verdict()] },
      input(),
      { proposedBy: "ai", model: "test-model" }
    );
    expect(jobMap.jobs).toHaveLength(0);
    expect(rejected[0].reason).toMatch(/not in the supplied inventory/);
  });

  it("does not let a job the business does not serve own demand", () => {
    const { jobMap, rejected } = parseJobMap(
      { jobs: [job({ businessFit: "does_not_serve" })], verdicts: [verdict()] },
      input(),
      { proposedBy: "ai", model: "test-model" }
    );
    expect(jobMap.jobs).toHaveLength(1);
    expect(jobMap.verdicts).toHaveLength(0);
    expect(jobMap.counts.unassigned).toBe(2);
    expect(rejected.some((row) => /does not serve/.test(row.reason))).toBe(true);
  });

  it("requires a local job to name its places", () => {
    const { rejected } = parseJobMap(
      { jobs: [job({ marketPlaces: [] })], verdicts: [verdict()] },
      input(),
      { proposedBy: "ai", model: "test-model" }
    );
    expect(rejected.some((row) => /market places/.test(row.reason))).toBe(true);
  });

  it("accepts a job page supplied as a full URL and keeps the inventory path", () => {
    const { jobMap, rejected } = parseJobMap(
      {
        jobs: [job({ page: "https://example.test/products/a" })],
        verdicts: [verdict()],
      },
      input({
        pages: [{ url: "https://example.test/products/a", path: "/products/a", title: "A", h1: "A", wordCount: 300 }],
      }),
      { proposedBy: "ai", model: "test-model" }
    );
    expect(rejected).toEqual([]);
    expect(jobMap.jobs[0]?.page).toBe("/products/a");
  });

  it("counts the queries with volume that no verdict assigned", () => {
    const { jobMap } = parseJobMap(
      { jobs: [job()], verdicts: [verdict()] },
      input(),
      { proposedBy: "ai", model: "test-model" }
    );
    expect(jobMap.counts.queries).toBe(2);
    expect(jobMap.counts.assigned).toBe(1);
    expect(jobMap.counts.unassigned).toBe(1);
  });
});

describe("job query sample", () => {
  it("includes high-volume queries even when they have no impressions", () => {
    const queries = [
      { query: "visible", impressions: 100, volume: 10 },
      { query: "invisible but big", impressions: 0, volume: 100_000 },
    ];
    const sample = sampleForJobs(queries, 1);
    expect(sample.map((row) => row.query)).toContain("invisible but big");
  });

  it("reports the queries the sample bound did not send", () => {
    const queries = Array.from({ length: 901 }, (_, index) => ({
      query: `query ${index}`,
      impressions: index,
      volume: 10,
    }));
    const { jobMap } = parseJobMap(
      {
        jobs: [job({ queries: ["query 900"] })],
        verdicts: [{ query: "query 900", verdict: "demand", job: "buy-tulum", reason: "" }],
      },
      input({ queries }),
      { proposedBy: "ai", model: "test-model" }
    );
    expect(jobMap.counts.queries).toBe(901);
    expect(jobMap.counts.deferred).toBe(651);
    // The tranche sent 250; only one got a verdict, so 249 sent queries are
    // unassigned. The 651 deferred queries are not counted as unassigned.
    expect(jobMap.counts.unassigned).toBe(249);
  });
});

describe("job verdicts", () => {
  const jobs: Job[] = [
    {
      slug: "buy-tulum",
      statement: "I want to buy a condo in Tulum",
      who: "buyer",
      stage: "buy",
      language: "en",
      market: { scope: "local", places: ["Tulum"] },
      businessFit: "serves",
      topic: {
        name: "Tulum condos",
        kind: "market",
        intent: "commercial",
        relevance: "high",
        coverageKind: "product",
        offerKey: "Listings",
        needTerms: ["tulum condos"],
        localIntent: [],
        actionHint: "",
      },
      queries: [],
      page: "/properties",
      segment: null,
      reason: "",
    },
    {
      slug: "sell-own-home",
      statement: "I want to sell my own home",
      who: "owner",
      stage: "buy",
      language: "en",
      market: { scope: "local", places: ["Tulum"] },
      businessFit: "does_not_serve",
      topic: {
        name: "Home selling",
        kind: "market",
        intent: "commercial",
        relevance: "low",
        coverageKind: "service",
        offerKey: "Listings",
        needTerms: ["sell home"],
        localIntent: [],
        actionHint: "",
      },
      queries: [],
      page: null,
      segment: null,
      reason: "",
    },
  ];
  const batch = [{ query: "tulum condos for sale" }, { query: "sell my house tulum" }, { query: "tulum" }];

  it("assigns demand to a served job", () => {
    const result = parseVerdicts(
      { verdicts: [{ query: "tulum condos for sale", verdict: "demand", job: "buy-tulum", reason: "buying" }] },
      batch,
      jobs
    );
    expect(result.rejected).toEqual([]);
    expect(result.verdicts).toEqual([
      { query: "tulum condos for sale", verdict: "demand", job: "buy-tulum", reason: "buying" },
    ]);
  });

  it("does not let a job the business does not serve own demand", () => {
    const result = parseVerdicts(
      { verdicts: [{ query: "sell my house tulum", verdict: "demand", job: "sell-own-home", reason: "" }] },
      batch,
      jobs
    );
    expect(result.verdicts).toEqual([]);
    expect(result.rejected[0].reason).toMatch(/does not serve/);
  });

  it("rejects a verdict that names a job outside the supplied list", () => {
    const result = parseVerdicts(
      { verdicts: [{ query: "tulum", verdict: "demand", job: "made-up-job", reason: "" }] },
      batch,
      jobs
    );
    expect(result.verdicts).toEqual([]);
    expect(result.rejected[0].reason).toMatch(/no supplied job/);
  });

  it("accepts a non-demand verdict with no job", () => {
    const result = parseVerdicts(
      { verdicts: [{ query: "tulum", verdict: "context", job: null, reason: "a place, not a job" }] },
      batch,
      jobs
    );
    expect(result.verdicts[0]).toMatchObject({ query: "tulum", verdict: "context", job: null });
  });
});

describe("tranche accumulation", () => {
  const queries = Array.from({ length: 500 }, (_, index) => ({
    query: `query ${index}`,
    impressions: 500 - index,
    volume: (500 - index) * 10,
  }));

  function verdicts(count: number, dayOffset = 0): JobVerdict[] {
    return Array.from({ length: count }, (_, index) => ({
      query: `query ${index}`,
      verdict: "context" as const,
      job: null,
      reason: "",
      judgedAt: new Date(Date.UTC(2026, 0, 1 + dayOffset + index)).toISOString(),
    }));
  }

  it("judges unjudged queries first and only re-validates when they run out", () => {
    const selection = selectTranche(queries, verdicts(300));
    expect(selection.tranche).toHaveLength(250);
    expect(selection.fresh).toBe(200);
    expect(selection.revalidated).toBe(50);
    expect(selection.carried).toHaveLength(250);
    // Every unjudged query is in the tranche; no judged one displaced it.
    for (let index = 300; index < 500; index += 1) {
      expect(selection.tranche.some((row) => row.query === `query ${index}`)).toBe(true);
    }
    // The 50 oldest verdicts are refreshed first.
    expect(selection.tranche.some((row) => row.query === "query 0")).toBe(true);
    expect(selection.tranche.some((row) => row.query === "query 299")).toBe(false);
  });

  it("re-validates the oldest half once every query has a verdict", () => {
    const selection = selectTranche(queries, verdicts(500));
    expect(selection.tranche).toHaveLength(250);
    expect(selection.fresh).toBe(0);
    expect(selection.revalidated).toBe(250);
    expect(selection.carried).toHaveLength(250);
    expect(selection.tranche[0].query).toBe("query 0");
  });

  it("carries only verdicts whose query is still in the window", () => {
    const prior = [...verdicts(300), { query: "gone query", verdict: "demand" as const, job: "j", reason: "" }];
    const selection = selectTranche(queries, prior);
    expect(selection.carried.some((verdict) => verdict.query === "gone query")).toBe(false);
  });

  it("grows judged coverage across cycles until the tail is gone", () => {
    // Simulate three cycles: each carries the prior verdicts forward.
    let prior: JobVerdict[] = [];
    for (let cycle = 0; cycle < 3; cycle += 1) {
      const selection = selectTranche(queries, prior);
      prior = [
        ...selection.carried,
        ...selection.tranche.map((row) => ({
          query: row.query,
          verdict: "context" as const,
          job: null,
          reason: "",
          judgedAt: new Date(Date.UTC(2026, 2, 1 + cycle)).toISOString(),
        })),
      ];
    }
    const judged = new Set(prior.map((verdict) => verdict.query));
    expect(judged.size).toBe(500);
  });
});


describe("story map contract", () => {
  const story = {
    segments: [
      { key: "buyers", name: "Buyers" },
      { key: "investors", name: "Investors" },
    ],
  };
  const pages = [
    { url: "https://example.test/", path: "/", title: "Home", h1: "Home", wordCount: 500 },
    { url: "https://example.test/products/a", path: "/products/a", title: "A", h1: "A", wordCount: 300 },
    { url: "https://example.test/contact", path: "/contact", title: "Contact", h1: "Contact", wordCount: 100 },
  ];
  const storyInput = input({ story, pages });

  it("maps and excludes every indexable page, sorts segments by story priority and checks next", () => {
    const { jobMap } = parseJobMap(
      {
        jobs: [job({ segment: "buyers", page: "/products/a" })],
        verdicts: [verdict()],
        pages: [
          {
            pattern: "/products/*",
            segments: ["investors", "buyers"],
            role: "offer",
            next: "https://example.test/contact",
            reason: "Product family sells the offer.",
          },
          {
            url: "https://example.test/contact",
            segments: ["buyers"],
            role: "action",
            next: null,
            reason: "Contact completes the action.",
          },
        ],
        excludePaths: [{ path: "/", reason: "Home is handled as site context." }],
        pageTypeRules: [{ type: "product", pattern: "/products" }],
      },
      storyInput,
      { proposedBy: "ai", model: "test-model" }
    );
    expect(jobMap.storyMapIssues).toEqual([]);
    expect(jobMap.jobs[0]?.segment).toBe("buyers");
    expect(jobMap.pages[0]).toMatchObject({
      pattern: "/products/*",
      segments: ["buyers", "investors"],
      role: "offer",
      next: "https://example.test/contact",
    });
    expect(jobMap.excludePaths).toEqual([{ path: "/", reason: "Home is handled as site context." }]);
    expect(storyMapCoverage(jobMap, pages).map((row) => row.status)).toEqual(["excluded", "mapped", "mapped"]);
  });

  it("gives an exact url entry precedence over a matching pattern", () => {
    const { jobMap } = parseJobMap(
      {
        jobs: [job({ page: "/products/a" })],
        verdicts: [verdict()],
        pages: [
          { pattern: "/products/*", segments: ["buyers"], role: "offer", next: "https://example.test/contact", reason: "family" },
          { url: "https://example.test/products/a", segments: ["investors"], role: "guide", next: "https://example.test/contact", reason: "specific page" },
          { url: "https://example.test/contact", segments: ["buyers"], role: "action", next: null, reason: "action" },
        ],
        excludePaths: [{ path: "/", reason: "home context" }],
      },
      storyInput,
      { proposedBy: "ai", model: "test-model" }
    );
    expect(jobMap.storyMapIssues).toEqual([]);
    const resolved = resolveStoryMapPage(jobMap, "https://example.test/products/a");
    expect(resolved.kind).toBe("mapped");
    if (resolved.kind === "mapped") {
      expect(resolved.matchedBy).toBe("url");
      expect(resolved.entry.role).toBe("guide");
      expect(resolved.entry.segments).toEqual(["investors"]);
    }
  });

  it("reports two patterns matching one page without an exact entry as an issue", () => {
    const { jobMap } = parseJobMap(
      {
        jobs: [job({ page: "/products/a" })],
        verdicts: [verdict()],
        pages: [
          { pattern: "/products/*", segments: ["buyers"], role: "offer", next: "https://example.test/contact", reason: "family" },
          { pattern: "/*", segments: ["investors"], role: "guide", next: "https://example.test/contact", reason: "broad" },
          { url: "https://example.test/contact", segments: ["buyers"], role: "action", next: null, reason: "action" },
        ],
        excludePaths: [{ path: "/", reason: "home exact pattern collision is an issue" }],
      },
      storyInput,
      { proposedBy: "ai", model: "test-model" }
    );
    expect(jobMap.storyMapIssues.some((issue) => issue.reason.includes("matches more than one rule"))).toBe(true);
  });

  it("stores remaining contract failures as issues instead of guessing them", () => {
    const { jobMap } = parseJobMap(
      {
        jobs: [job({ segment: "invented-segment", page: "/products/a" })],
        verdicts: [verdict()],
        pages: [
          { pattern: "/products/*", segments: ["not-a-key"], role: "offer", next: "https://example.test/contact", reason: "bad segment" },
          { url: "https://example.test/contact", segments: ["buyers"], role: "wizard", next: null, reason: "bad role" },
        ],
        excludePaths: ["/"],
      },
      storyInput,
      { proposedBy: "ai", model: "test-model" }
    );
    expect(jobMap.jobs[0]?.segment).toBeNull();
    expect(jobMap.pages).toEqual([]);
    expect(jobMap.excludePaths).toEqual([]);
    const reasons = jobMap.storyMapIssues.map((issue) => issue.reason).join("\n");
    expect(reasons).toMatch(/not a key of the trusted story/);
    expect(reasons).toMatch(/exclusion must be an object/);
    expect(reasons).toMatch(/role must be/);
    expect(reasons).toMatch(/not covered/);
  });

  it("checks that next names a mapped page and an action has no next", () => {
    const { jobMap } = parseJobMap(
      {
        jobs: [job({ page: "/products/a" })],
        verdicts: [verdict()],
        pages: [
          { pattern: "/products/*", segments: ["buyers"], role: "offer", next: "https://example.test/missing", reason: "bad next" },
          { url: "https://example.test/contact", segments: ["buyers"], role: "action", next: "https://example.test/", reason: "action has a next" },
        ],
        excludePaths: [{ path: "/", reason: "home context" }],
      },
      storyInput,
      { proposedBy: "ai", model: "test-model" }
    );
    expect(jobMap.storyMapIssues.some((issue) => /next .* is not an indexable page/.test(issue.reason))).toBe(true);
    expect(jobMap.storyMapIssues.some((issue) => /action page has no next page/.test(issue.reason))).toBe(true);
  });

  it("returns no pages and null job segments when there is no trusted story", () => {
    const { jobMap } = parseJobMap(
      {
        jobs: [job({ segment: "buyers", page: "/products/a" })],
        verdicts: [verdict()],
        pages: [{ url: "https://example.test/products/a", segments: ["buyers"], role: "offer", next: null, reason: "invented" }],
      },
      input({ pages }),
      { proposedBy: "ai", model: "test-model" }
    );
    expect(jobMap.pages).toEqual([]);
    expect(jobMap.jobs[0]?.segment).toBeNull();
    expect(jobMap.storyMapIssues).toEqual([]);
  });

  it("maps job stages onto the four story roles", () => {
    expect(jobStageRole("research")).toBe("entry");
    expect(jobStageRole("after_sale")).toBe("entry");
    expect(jobStageRole("compare")).toBe("guide");
    expect(jobStageRole("buy")).toBe("offer");
  });
});

describe("indexable pages and legacy job maps", () => {
  it("uses 2xx, crawler indexable and self-canonical as the indexable test", () => {
    const base = { url: "https://example.test/products/a", statusCode: 200, indexable: true, canonical: "https://example.test/products/a" };
    expect(isIndexableAuditPage(base)).toBe(true);
    expect(isIndexableAuditPage({ ...base, canonical: "/products/a" })).toBe(true);
    expect(isIndexableAuditPage({ ...base, canonical: null })).toBe(true);
    expect(isIndexableAuditPage({ ...base, statusCode: 404 })).toBe(false);
    expect(isIndexableAuditPage({ ...base, statusCode: 304 })).toBe(false);
    expect(isIndexableAuditPage({ ...base, indexable: false })).toBe(false);
    expect(isIndexableAuditPage({ ...base, canonical: "https://example.test/products" })).toBe(false);
    expect(isIndexableAuditPage({ ...base, canonical: "https://example.test/products/a?page=2" })).toBe(false);
    expect(isIndexableAuditPage({ url: "https://example.test/products/a?page=2", statusCode: 200, indexable: true, canonical: "https://example.test/products/a" })).toBe(false);
  });

  it("reads an old stored map with string excludePaths and no story map fields", async () => {
    const oldMap = {
      version: 1,
      proposedBy: "ai",
      model: "old-model",
      generatedAt: "2026-11-01T00:00:00.000Z",
      jobs: [
        {
          slug: "old-job",
          statement: "I want an old job",
          who: "buyer",
          stage: "buy",
          language: "en",
          market: { scope: "local", places: ["Tulum"] },
          businessFit: "serves",
          topic: {
            name: "Old topic",
            kind: "market",
            intent: "commercial",
            relevance: "high",
            coverageKind: "product",
            offerKey: "Offer",
            needTerms: ["old"],
            localIntent: [],
            actionHint: "",
          },
          queries: [],
          page: null,
          reason: "",
        },
      ],
      verdicts: [],
      summary: null,
      pageTypeRules: [],
      excludePaths: ["/terms", "/privacy/"],
      newsQueries: [],
      counts: { queries: 0, sent: 0, assigned: 0, unassigned: 0, deferred: 0, judged: 0, carried: 0 },
    } as unknown as JobMap;
    const db = {
      siteProfile: {
        findUnique: async () => ({ constraints: { jobMap: oldMap } }),
      },
    };
    const loaded = await loadJobMap(db as never, "site-1");
    expect(loaded?.jobs[0]?.segment).toBeNull();
    expect(loaded?.pages).toEqual([]);
    expect(loaded?.excludePaths).toEqual([
      { path: "/terms", reason: "excluded in a stored map that did not record a reason" },
      { path: "/privacy/", reason: "excluded in a stored map that did not record a reason" },
    ]);
    expect(loaded?.storyMapIssues).toEqual([]);
  });
});
