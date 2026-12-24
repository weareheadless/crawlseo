import { describe, expect, it } from "vitest";

import {
  isIndexableAuditPage,
  jobStageRole,
  jobVerdictIndex,
  loadJobMap,
  pageTypeFromRules,
  parseJobMap,
  parseVerdicts,
  sampleForJobs,
  selectTranche,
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
    segments: [],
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
      segments: [],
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
      segments: [],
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


describe("job segments and site config", () => {
  const story = {
    segments: [
      { key: "buyers", name: "Buyers", desire: "A first home", externalProblem: "Prices rose" },
      { key: "investors", name: "Investors", desire: "A yield", externalProblem: "Low returns" },
    ],
  };
  const storyInput = input({ story });

  it("sorts job segments by story priority, rejects unknown keys and requires a reason when empty", () => {
    const { jobMap, issues, rejected } = parseJobMap(
      {
        jobs: [
          job({ slug: "both", segments: ["investors", "buyers"], page: "/properties", reason: "Serves both." }),
          job({ slug: "none", segments: [], page: "/properties", reason: "" }),
          job({ slug: "bad", segments: ["invented"], page: "/properties", reason: "Serves none." }),
        ],
        verdicts: [verdict({ job: "both" })],
      },
      storyInput,
      { proposedBy: "ai", model: "test-model" }
    );
    expect(rejected).toEqual([]);
    expect(jobMap.jobs.find((entry) => entry.slug === "both")?.segments).toEqual(["buyers", "investors"]);
    expect(jobMap.jobs.find((entry) => entry.slug === "none")?.segments).toEqual([]);
    expect(jobMap.jobs.find((entry) => entry.slug === "bad")?.segments).toEqual([]);
    expect(issues.some((issue) => issue.title === "job none" && /reason/.test(issue.reason))).toBe(true);
    expect(issues.some((issue) => issue.title === "job bad" && /not a key/.test(issue.reason))).toBe(true);
  });

  it("requires a brand job to voice every trusted segment", () => {
    const brandTopic = {
      name: "Example brand",
      kind: "brand",
      intent: "commercial",
      relevance: "high",
      coverageKind: "brand",
      offerKey: "Listings",
      needTerms: ["example"],
      actionHint: "",
    };
    const incomplete = parseJobMap(
      {
        jobs: [job({ slug: "brand-partial", segments: ["buyers"], topic: brandTopic, page: "/properties" })],
        verdicts: [verdict()],
      },
      storyInput,
      { proposedBy: "ai", model: "test-model" }
    );
    expect(incomplete.issues.some((issue) => /brand job voices every segment/.test(issue.reason))).toBe(true);

    const complete = parseJobMap(
      {
        jobs: [
          job({ slug: "brand-all", segments: ["buyers", "investors"], topic: brandTopic, page: null }),
          job({ slug: "buyers-lead", segments: ["buyers"], page: "/properties" }),
          job({ slug: "investors-lead", segments: ["investors"], page: null }),
        ],
        verdicts: [verdict({ job: "brand-all" })],
      },
      storyInput,
      { proposedBy: "ai", model: "test-model" }
    );
    expect(complete.issues).toEqual([]);
    expect(complete.jobMap.jobs[0]?.segments).toEqual(["buyers", "investors"]);
  });

  it("requires a brand job and a non-brand job leading every trusted segment", () => {
    const brandTopic = {
      name: "Example brand",
      kind: "brand",
      intent: "commercial",
      relevance: "high",
      coverageKind: "brand",
      offerKey: "Listings",
      needTerms: ["example"],
      actionHint: "",
    };
    const noBrand = parseJobMap(
      {
        jobs: [
          job({ slug: "buyers-lead", segments: ["buyers"], page: "/properties" }),
          job({ slug: "investors-lead", segments: ["investors"], page: "/properties" }),
        ],
        verdicts: [verdict({ job: "buyers-lead" })],
      },
      storyInput,
      { proposedBy: "ai", model: "test-model" }
    );
    expect(noBrand.issues.some((issue) => issue.title === "story brand")).toBe(true);

    const notLeading = parseJobMap(
      {
        jobs: [
          job({ slug: "brand-all", segments: ["buyers", "investors"], topic: brandTopic, page: "/properties" }),
          job({ slug: "buyers-lead", segments: ["buyers"], page: "/properties" }),
          job({ slug: "buyers-then-investors", segments: ["buyers", "investors"], page: "/properties" }),
        ],
        verdicts: [verdict({ job: "brand-all" })],
      },
      storyInput,
      { proposedBy: "ai", model: "test-model" }
    );
    expect(notLeading.issues.some((issue) => issue.title === "story segment investors" && /first story segment/.test(issue.reason))).toBe(true);
  });

  it("normalizes fixable config paths and lists dropped config rows in rejected", () => {
    const { jobMap, issues, rejected } = parseJobMap(
      {
        jobs: [job({ segments: ["buyers"], page: "/properties" })],
        verdicts: [verdict()],
        pageTypeRules: [
          { type: "product", pattern: "https://example.test/products" },
          { type: "action", pattern: "contact" },
          { type: "invented", pattern: "/x" },
        ],
        excludePaths: [
          { path: "https://example.test/legal/", reason: "Legal pages are excluded." },
          { path: "cart", reason: "Cart is utility." },
          { path: "/missing-reason" },
          "/string-exclusion",
        ],
      },
      storyInput,
      { proposedBy: "ai", model: "test-model" }
    );
    expect(jobMap.pageTypeRules).toEqual([
      { type: "product", pattern: "/products" },
      { type: "action", pattern: "/contact" },
    ]);
    expect(jobMap.excludePaths).toEqual([
      { path: "/legal/", reason: "Legal pages are excluded." },
      { path: "/cart", reason: "Cart is utility." },
    ]);
    expect(jobMap.pageJobs).toEqual([]);
    expect(rejected).toContainEqual({
      title: 'pageTypeRule type="invented" pattern="/x"',
      reason: "page type rule needs a known type and a valid URL path",
    });
    expect(rejected).toContainEqual({
      title: 'excludePath path="/missing-reason" reason=undefined',
      reason: "each exclusion needs a path and a reason",
    });
    expect(rejected).toContainEqual({
      title: 'excludePath path="/string-exclusion" reason=undefined',
      reason: "each exclusion needs a path and a reason",
    });
    expect(issues.some((issue) => issue.title === "pageTypeRules" || issue.title === "excludePaths")).toBe(false);
  });

  it("drops a job's listing page claim with a warning while keeping the job and its queries", () => {
    const result = parseJobMap(
      {
        jobs: [
          job({
            slug: "buy-tulum",
            segments: [],
            page: "/blog",
            queries: ["tulum condos for sale"],
            reason: "Grounded in the supplied offer.",
          }),
        ],
        verdicts: [verdict()],
        pageTypeRules: [{ type: "listing", pattern: "/blog" }],
      },
      input({
        pages: [{ url: "https://example.com/blog", path: "/blog", title: "Blog", h1: "Blog", wordCount: 300 }],
      }),
      { proposedBy: "ai", model: "test-model" }
    );
    expect(result.rejected).toEqual([]);
    expect(result.jobMap.jobs).toHaveLength(1);
    expect(result.jobMap.jobs[0]).toMatchObject({
      slug: "buy-tulum",
      page: null,
      queries: ["tulum condos for sale"],
    });
    expect(result.issues).toContainEqual({
      title: "job buy-tulum",
      reason: "page /blog is a listing page; a listing page is never a job's page, so the page claim was dropped",
    });
  });

  it("reads only the slug and topic name for the format check and requires a real supplied offer naming it", () => {
    const parse = (row: Record<string, unknown>, offers: Array<{ offer: string; scope: string }>) =>
      parseJobMap(
        { jobs: [row], verdicts: [] },
        { ...storyInput, offers },
        { proposedBy: "ai", model: "test-model" }
      );
    const formatIssue = (issues: Array<{ title: string; reason: string }>, slug: string) =>
      issues.some((issue) => issue.title === `job ${slug}` && /blog, news or resources/.test(issue.reason));

    const statementWords = parse(
      job({ slug: "topic-job", statement: "I want the latest news and blog updates", segments: ["buyers"], page: "/properties" }),
      storyInput.offers
    );
    expect(formatIssue(statementWords.issues, "topic-job")).toBe(false);

    const consulting = parse(
      job({
        slug: "human-resources-consulting",
        statement: "I want human resources consulting",
        segments: ["buyers"],
        page: "/properties",
        topic: { ...job().topic, name: "Human resources consulting", offerKey: "Human resources consulting" },
      }),
      [{ offer: "Human resources consulting", scope: "international" }]
    );
    expect(formatIssue(consulting.issues, "human-resources-consulting")).toBe(false);

    const blog = parse(
      job({
        slug: "blog-artisanat",
        statement: "I want the blog",
        segments: ["buyers"],
        page: "/properties",
        topic: { ...job().topic, name: "Blog artisanat", offerKey: "Blog" },
      }),
      [{ offer: "Blog", scope: "international" }]
    );
    expect(blog.issues).toContainEqual({
      title: "job blog-artisanat",
      reason: "a job is a need, never a blog, news or resources section",
    });

    const restauration = parse(
      job({
        slug: "blog-restauration",
        statement: "I want restoration",
        segments: ["buyers"],
        page: "/properties",
        topic: { ...job().topic, name: "Restauration", offerKey: "Restauration" },
      }),
      [{ offer: "Restauration", scope: "international" }]
    );
    expect(restauration.issues).toContainEqual({
      title: "job blog-restauration",
      reason: "a job is a need, never a blog, news or resources section",
    });

    const noOffer = parse(
      job({
        slug: "blog-topic",
        statement: "I want the blog",
        segments: ["buyers"],
        page: "/properties",
        topic: { ...job().topic, name: "Blog topic", offerKey: "Blog" },
      }),
      []
    );
    expect(noOffer.issues).toContainEqual({
      title: "job blog-topic",
      reason: "a job is a need, never a blog, news or resources section",
    });

    const topicOnly = parse(
      job({
        slug: "section-updates",
        statement: "I want the updates",
        segments: ["buyers"],
        page: "/properties",
        topic: { ...job().topic, name: "News section", offerKey: "News" },
      }),
      []
    );
    expect(topicOnly.issues).toContainEqual({
      title: "job section-updates",
      reason: "a job is a need, never a blog, news or resources section",
    });
  });

  it("leaves job segments empty when there is no trusted story", () => {
    const { jobMap, issues, rejected } = parseJobMap(
      {
        jobs: [job({ segments: ["buyers"], page: "/properties" })],
        verdicts: [verdict()],
      },
      input(),
      { proposedBy: "ai", model: "test-model" }
    );
    expect(rejected).toEqual([]);
    expect(jobMap.jobs[0]?.segments).toEqual([]);
    expect(issues).toEqual([]);
  });

  it("keeps a brand job grounded by a trusted story with no query, offer or page, and rejects it without the story", () => {
    const pages = [
      { path: "/buyers", title: "Buyers", h1: "Buyers", wordCount: 300 },
      { path: "/investors", title: "Investors", h1: "Investors", wordCount: 300 },
    ];
    const brandJob = job({
      slug: "brand",
      segments: ["buyers", "investors"],
      queries: [],
      page: null,
      reason: "Brand grounded in the trusted story.",
      topic: {
        ...job().topic,
        name: "Example brand",
        kind: "brand",
        coverageKind: "brand",
        offerKey: "Example brand",
        needTerms: ["example"],
      },
    });
    const buyers = job({
      slug: "buyers-lead",
      segments: ["buyers"],
      queries: [],
      page: "/buyers",
      topic: { ...job().topic, name: "Buyers", offerKey: "Catalog" },
    });
    const investors = job({
      slug: "investors-lead",
      segments: ["investors"],
      queries: [],
      page: "/investors",
      topic: { ...job().topic, name: "Investors", offerKey: "Catalog" },
    });
    const storyInput = input({
      story: {
        segments: [
          { key: "buyers", name: "Buyers", desire: "A first home", externalProblem: "Prices rose" },
          { key: "investors", name: "Investors", desire: "A yield", externalProblem: "Low returns" },
        ],
      },
      offers: [{ offer: "Catalog", scope: "international" }],
      pages,
      queries: [],
    });
    const kept = parseJobMap(
      { jobs: [brandJob, buyers, investors], verdicts: [] },
      storyInput,
      { proposedBy: "ai", model: "test-model" }
    );
    expect(kept.rejected).toEqual([]);
    expect(kept.issues).toEqual([]);
    expect(kept.jobMap.jobs.find((entry) => entry.slug === "brand")).toMatchObject({
      slug: "brand",
      queries: [],
      page: null,
      segments: ["buyers", "investors"],
    });

    const noStory = parseJobMap(
      { jobs: [brandJob, buyers, investors], verdicts: [] },
      { ...storyInput, story: null, offers: [] },
      { proposedBy: "ai", model: "test-model" }
    );
    expect(noStory.rejected).toContainEqual({
      title: "I want to buy a condo in Tulum",
      reason: "cites no measured query and names no supplied offer or page",
    });
    expect(noStory.jobMap.jobs.some((entry) => entry.slug === "brand")).toBe(false);

    const madeUp = parseJobMap(
      {
        jobs: [
          job({
            slug: "wheel-building",
            segments: ["buyers"],
            queries: [],
            page: null,
            topic: { ...job().topic, name: "Wheel building", offerKey: "Wheel building" },
          }),
        ],
        verdicts: [],
      },
      { ...storyInput, offers: [] },
      { proposedBy: "ai", model: "test-model" }
    );
    expect(madeUp.rejected).toContainEqual({
      title: "I want to buy a condo in Tulum",
      reason: "cites no measured query and names no supplied offer or page",
    });
    expect(madeUp.jobMap.jobs).toEqual([]);
  });

  it("maps job stages onto the four story roles", () => {
    expect(jobStageRole("research")).toBe("entry");
    expect(jobStageRole("after_sale")).toBe("entry");
    expect(jobStageRole("compare")).toBe("guide");
    expect(jobStageRole("buy")).toBe("offer");
  });

  it("allows a job grounded in a supplied offer or page to cite no measured query", () => {
    const offered = parseJobMap(
      {
        jobs: [
          job({ slug: "from-offer", segments: ["buyers"], page: null, queries: [], reason: "Supplied offer." }),
        ],
        verdicts: [],
      },
      { ...storyInput, queries: [] },
      { proposedBy: "ai", model: "test-model" }
    );
    expect(offered.rejected).toEqual([]);
    expect(offered.jobMap.jobs[0]).toMatchObject({ slug: "from-offer", queries: [] });

    const fromPage = parseJobMap(
      {
        jobs: [
          job({ slug: "from-page", segments: ["buyers"], page: "/properties", queries: [], reason: "Supplied page." }),
          job({ slug: "invented", segments: ["buyers"], page: null, queries: [], reason: "No grounding." }),
        ],
        verdicts: [],
      },
      { ...storyInput, queries: [], offers: [] },
      { proposedBy: "ai", model: "test-model" }
    );
    expect(fromPage.rejected).toEqual([
      { title: "I want to buy a condo in Tulum", reason: "cites no measured query and names no supplied offer or page" },
    ]);
    expect(fromPage.jobMap.jobs.map((entry) => entry.slug)).toEqual(["from-page"]);
  });
});

describe("page type rules", () => {
  it("uses the most specific prefix or glob, so /es does not swallow Spanish catalog pages", () => {
    const rules = [
      { type: "home" as const, pattern: "/" },
      { type: "home" as const, pattern: "/es" },
      { type: "product" as const, pattern: "/es/real-estate-listings/*" },
      { type: "category" as const, pattern: "/es/real-estate-listings" },
      { type: "blog" as const, pattern: "/es/post/*" },
    ];
    expect(pageTypeFromRules("/", rules)).toBe("home");
    expect(pageTypeFromRules("/es", rules)).toBe("home");
    expect(pageTypeFromRules("/es/real-estate-listings/akua", rules)).toBe("product");
    expect(pageTypeFromRules("/es/post/care", rules)).toBe("blog");
    expect(pageTypeFromRules("/es/otra", rules)).toBe("home");
  });

  it("classifies an action page from an action rule", () => {
    expect(pageTypeFromRules("/contact", [{ type: "action", pattern: "/contact" }])).toBe("action");
    expect(pageTypeFromRules("/devis", [{ type: "action", pattern: "/devis" }])).toBe("action");
  });

  it("matches a listing rule without * only on its exact path", () => {
    const rules = [
      { type: "listing" as const, pattern: "/blog" },
      { type: "blog" as const, pattern: "/post/*" },
    ];
    expect(pageTypeFromRules("/blog", rules)).toBe("listing");
    expect(pageTypeFromRules("/blog/", rules)).toBe("listing");
    expect(pageTypeFromRules("/blog/my-post", rules)).toBe("other");
    expect(pageTypeFromRules("/post/my-post", rules)).toBe("blog");
    expect(pageTypeFromRules("/blog/categories/guides", [{ type: "listing", pattern: "/blog/categories/*" }])).toBe("listing");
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

  it("reads stored pageJobs and drops null verdicts without a utility or no_job reason", async () => {
    const stored = {
      version: 1,
      proposedBy: "ai",
      model: "test-model",
      generatedAt: "2026-12-22T10:00:00.000Z",
      jobs: [],
      verdicts: [],
      summary: null,
      pageTypeRules: [{ type: "action", pattern: "/contact" }],
      excludePaths: [],
      pageJobs: [
        { path: "/catalog/a", title: "A", job: "buy-a", reason: "sells the item", judgedAt: "2026-12-22T10:00:00.000Z" },
        { path: "/privacy", title: "Privacy", job: null, reason: "Utility" },
        { path: "/no-job", title: "No job", job: null, reason: "no_job", note: "Searchers want a service no job covers.", judgedAt: "2026-12-22T10:00:00.000Z" },
        { path: "/invented", title: "Invented", job: null, reason: "something" },
        { path: "/no-reason", title: "No reason", job: "buy-a" },
      ],
      newsQueries: [],
      counts: { queries: 0, sent: 0, assigned: 0, unassigned: 0, deferred: 0, judged: 0, carried: 0 },
    };
    const db = {
      siteProfile: { findUnique: async () => ({ constraints: { jobMap: stored } }) },
    };
    const loaded = await loadJobMap(db as never, "site-1");
    expect(loaded?.pageTypeRules).toEqual([{ type: "action", pattern: "/contact" }]);
    expect(loaded?.pageJobs).toEqual([
      { path: "/catalog/a", title: "A", job: "buy-a", reason: "sells the item", judgedAt: "2026-12-22T10:00:00.000Z" },
      { path: "/privacy", title: "Privacy", job: null, reason: "utility" },
      { path: "/no-job", title: "No job", job: null, reason: "no_job", note: "Searchers want a service no job covers.", judgedAt: "2026-12-22T10:00:00.000Z" },
    ]);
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
          segment: "buyers",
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
    expect(loaded?.jobs[0]?.segments).toEqual(["buyers"]);
    expect(loaded?.excludePaths).toEqual([
      { path: "/terms", reason: "excluded in a stored map that did not record a reason" },
      { path: "/privacy/", reason: "excluded in a stored map that did not record a reason" },
    ]);
    expect(loaded?.pageJobs).toEqual([]);
  });
});
