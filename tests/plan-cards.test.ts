import { describe, expect, it } from "vitest";

import { attributeStoryPages, foldPageJobVerdicts } from "@/lib/research/story-pages";
import type { Job, JobMap, JobVerdict, PageJobVerdict, StoryMapPageTypeRule } from "@/lib/research/job-map";
import type { PlanContext } from "@/lib/plan/context";
import { analyzeHoles } from "@/lib/plan/holes";
import { buildHolePreviewRecords } from "@/lib/plan/view";
import {
  assessPlanCards,
  cardActionKind,
  loadPlanCards,
  type PlanCardEvidenceRow,
  type PlanCardRow,
} from "@/lib/plan/cards";

const WINDOW_28 = { start: "2026-11-25", end: "2026-12-22" };
const CRAWL_WINDOW = { start: "2026-12-24", end: "2026-12-24" };

function url(path: string): string {
  return path.startsWith("http") ? path : `https://example.test${path}`;
}

function job(input: {
  slug: string;
  page?: string | null;
  segments?: string[];
  stage?: Job["stage"];
  kind?: Job["topic"]["kind"];
}): Job {
  return {
    slug: input.slug,
    statement: `I want ${input.slug}`,
    who: "buyer",
    stage: input.stage ?? "buy",
    language: "en",
    market: { scope: "international", places: [] },
    businessFit: "serves",
    topic: {
      name: input.slug,
      kind: input.kind ?? "market",
      intent: "commercial",
      relevance: "high",
      coverageKind: "product",
      offerKey: "Catalog",
      needTerms: [input.slug],
      localIntent: [],
      actionHint: "",
    },
    queries: [],
    page: input.page ?? null,
    segments: input.segments ?? ["alpha"],
    reason: "Grounded in a supplied page.",
  };
}

function pageJob(path: string, jobSlug: string | null, reason = "matches the job", note?: string): PageJobVerdict {
  return { path, title: path, job: jobSlug, reason, ...(note ? { note } : {}) };
}

function verdict(query: string, jobSlug: string | null): JobVerdict {
  return { query, verdict: "demand", job: jobSlug, reason: "measured demand" };
}

function makeContext(input: {
  jobs?: Job[];
  verdicts?: JobVerdict[];
  pageJobs?: PageJobVerdict[];
  pages: string[];
  pageTypeRules?: StoryMapPageTypeRule[];
  localeCodes?: string[];
  links?: Array<{ sourceUrl: string; targetUrl: string }>;
}): PlanContext {
  const segmentKeys = ["alpha", "beta"];
  const jobMap: JobMap = {
    version: 1,
    proposedBy: "ai",
    model: "test-model",
    generatedAt: "2026-12-24T00:00:00.000Z",
    jobs: input.jobs ?? [],
    verdicts: input.verdicts ?? [],
    summary: null,
    pageTypeRules: input.pageTypeRules ?? [],
    excludePaths: [],
    pageJobs: input.pageJobs ?? [],
    retirements: [],
    newsQueries: [],
    counts: { queries: 0, sent: 0, assigned: 0, unassigned: 0, deferred: 0, judged: 0, carried: 0 },
  };
  const attribution = attributeStoryPages({
    jobMap,
    segmentKeys,
    pages: input.pages.map((path) => ({ url: url(path), path })),
    traffic: [],
    localeCodes: input.localeCodes,
  });
  const crawledPages = new Map(
    input.pages.map((path) => [
      path.toLowerCase(),
      {
        url: url(path),
        path,
        rawPath: path,
        pageType: "category" as const,
        indexable: true,
      },
    ])
  );
  const links = input.links ?? [];
  const linkCoverage = new Map(
    input.pages.map((path) => {
      const identity = path.toLowerCase();
      const stored = new Set(links.filter((link) => link.sourceUrl === url(path)).map((link) => link.targetUrl));
      return [identity, { internalLinks: stored.size, storedTargets: stored.size }];
    })
  );
  return {
    siteId: "site-1",
    projectId: "project-1",
    storySegments: segmentKeys.map((key) => ({ key, name: key.toUpperCase() })),
    segmentKeys,
    segmentOrder: new Map(segmentKeys.map((key, index) => [key, index])),
    jobMap,
    crawl: { id: "crawl-1", window: CRAWL_WINDOW },
    attribution,
    attributionByPageIdentity: new Map(attribution.map((record) => [record.path, record])),
    links,
    linkCoverage,
    crawledPageIdentities: new Set(input.pages.map((path) => path.toLowerCase())),
    redirects: new Map(),
    hasSearchConsole: true,
    window28: WINDOW_28,
    windowPrevious28: null,
    window90: null,
    pageStatsCurrent: new Map(),
    pageStatsPrevious: new Map(),
    queryImpressions28: new Map(),
    volumes: new Map(),
    volumeWindow: null,
    localeCodes: input.localeCodes,
    crawledPages,
  };
}

function card(overrides: Partial<PlanCardRow> & { id: string; type: string }): PlanCardRow {
  return {
    title: overrides.id,
    status: "detected",
    dedupKey: `phase3:test:${overrides.id}`,
    scoreInputs: {},
    recommendationDecision: null,
    dimension: null,
    firstDetectedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function decision(target: string | null, kind: string, extra: Record<string, unknown> = {}) {
  return {
    schemaVersion: "phase3-v1",
    source: "phase3-topic-map",
    lane: "content_business",
    kind,
    readiness: "actionable",
    title: "t",
    summary: "s",
    target: { url: target, newAsset: false, section: null },
    action: "a",
    expectedOutcome: "o",
    effort: "small",
    confidence: "high",
    confidenceReason: "",
    evidenceRefs: [],
    expiresAt: null,
    topicSlug: null,
    sources: [],
    critique: null,
    ...extra,
  };
}

describe("plan cards", () => {
  const jobs = [
    job({ slug: "buy-condo", page: "/condos", segments: ["alpha"] }),
    job({ slug: "other-buy", page: "/other", segments: ["beta"] }),
    job({ slug: "rent-condo", page: "/rentals", segments: [] }),
    job({ slug: "research-place", page: "/post/guide", segments: [] }),
    job({ slug: "post-job", page: "/posts/art", segments: ["alpha"] }),
  ];
  const pageJobs = [
    pageJob("/condos", "buy-condo"),
    pageJob("/other", "other-buy"),
    pageJob("/rentals", "rent-condo", "Rental searches want an outcome no segment wants."),
    pageJob("/post/guide", "research-place", "Research the site answers for no hero."),
    pageJob("/posts/art", "post-job"),
  ];
  const ctx = makeContext({
    jobs,
    pageJobs,
    pages: ["/condos", "/other", "/rentals", "/post/guide", "/posts/art", "/plain"],
    verdicts: [verdict("guide query", "research-place"), verdict("buy query", "buy-condo")],
  });

  it("attaches a card to the job owning its target page, and puts no-segment pages outside", () => {
    const views = assessPlanCards({
      ctx,
      now: new Date("2026-12-24T00:00:00Z"),
      cards: [
        card({
          id: "update-condos",
          type: "O3_content_gap",
          recommendationDecision: decision("https://example.test/condos", "update"),
        }),
        card({
          id: "rental-fact",
          type: "O6_business_fact_mismatch",
          recommendationDecision: {
            source: "monthly-review",
            type: "O6_business_fact_mismatch",
            disposition: "implement",
            target: { url: "https://example.test/rentals", newAsset: false },
            targetCheck: { owner: "/rentals", quote: "The rent is stated here." },
          },
        }),
        card({
          id: "hospitals-rank",
          type: "O2_striking_distance",
          dedupKey: "O2:traveller query:https://example.test/post/guide",
        }),
        card({
          id: "retire-rank",
          type: "O1_winnable_rank",
          dedupKey: "O1:guide query:https://example.test/post/post/missing",
        }),
      ],
      pageContentByPlanKey: new Map([["/rentals", "The rent is stated here."]]),
      issuesByPlanKey: new Map(),
    });
    const byId = new Map(views.map((view) => [view.id, view]));
    expect(byId.get("update-condos")).toMatchObject({
      state: "attached",
      placement: "job",
      jobSlug: "buy-condo",
      segment: "alpha",
      targetPath: "/condos",
      actionKind: "update",
      flags: [],
    });
    expect(byId.get("rental-fact")).toMatchObject({
      state: "outside",
      placement: "outside",
      jobSlug: null,
      flags: [],
    });
    expect(byId.get("rental-fact")?.status).toBe("detected");
    expect(byId.get("hospitals-rank")).toMatchObject({ state: "outside", placement: "outside", jobSlug: null });
    expect(byId.get("retire-rank")).toMatchObject({ state: "outside", placement: "outside", jobSlug: null });
    expect(byId.get("retire-rank")?.reasons.join(" ")).toContain("serves no story segment");
  });

  it("takes a no-target card's job from the query verdict when that job serves a segment", () => {
    const withVerdict = makeContext({
      jobs,
      pageJobs,
      pages: ["/condos", "/other", "/rentals", "/post/guide"],
      verdicts: [verdict("buy query", "buy-condo")],
    });
    const [view] = assessPlanCards({
      ctx: withVerdict,
      now: new Date("2026-12-24T00:00:00Z"),
      cards: [
        card({
          id: "query-card",
          type: "O10_cannibalization",
          dedupKey: "O10:buy query",
          scoreInputs: {
            worth: {
              targetPages: ["https://example.test/condos", "https://example.test/other"],
              intervention: "investigate",
            },
          },
        }),
      ],
    });
    expect(view).toMatchObject({
      state: "attached",
      placement: "job",
      jobSlug: "buy-condo",
      actionKind: "investigate",
    });
  });

  it("drops a card whose stored query still carries a funnel-stage label, without changing its status", () => {
    const [view] = assessPlanCards({
      ctx,
      now: new Date("2026-12-24T00:00:00Z"),
      cards: [
        card({
          id: "legacy-labeled",
          type: "O10_cannibalization",
          status: "accepted",
          dedupKey: "O10:real estate guide informacional - tofu",
          scoreInputs: { worth: { intervention: "investigate" } },
        }),
      ],
    });
    expect(view).toMatchObject({
      state: "dropped",
      placement: "dropped",
      status: "accepted",
      jobSlug: null,
    });
    expect(view?.reasons.join(" ")).toContain("query hygiene");
  });

  it("collapses duplicates on job, target page and action kind, keeping the accepted card", () => {
    const views = assessPlanCards({
      ctx,
      now: new Date("2026-12-24T00:00:00Z"),
      cards: [
        card({
          id: "seat-detected",
          type: "O3_content_gap",
          firstDetectedAt: "2026-11-01T00:00:00Z",
          recommendationDecision: decision("/posts/art", "update"),
        }),
        card({
          id: "seat-accepted",
          type: "O3_content_gap",
          status: "accepted",
          firstDetectedAt: "2026-12-01T00:00:00Z",
          recommendationDecision: decision("https://example.test/posts/art", "update"),
        }),
        card({
          id: "seat-rank",
          type: "O1_winnable_rank",
          firstDetectedAt: "2026-10-01T00:00:00Z",
          dedupKey: "O1:seat query:https://example.test/posts/art",
        }),
      ],
    });
    const byId = new Map(views.map((view) => [view.id, view]));
    expect(byId.get("seat-accepted")).toMatchObject({
      state: "attached",
      duplicateOf: null,
    });
    expect(byId.get("seat-accepted")?.mergedCardIds.sort()).toEqual(["seat-detected", "seat-rank"]);
    expect(byId.get("seat-detected")).toMatchObject({ state: "duplicate", duplicateOf: "seat-accepted", status: "detected" });
    expect(byId.get("seat-rank")).toMatchObject({ state: "duplicate", duplicateOf: "seat-accepted" });
  });

  it("uses the same update kind for legacy rank and content cards, and collapses technical cards that share a cited defect type", () => {
    expect(cardActionKind(card({ id: "a", type: "O1_winnable_rank" }))).toBe("update");
    expect(cardActionKind(card({ id: "b", type: "O7_technical_defect" }))).toBe("technical");
    const evidenceById = new Map<string, PlanCardEvidenceRow>([
      ["e1", { id: "e1", kind: "onpage_crawl", dimensions: { url: "https://example.test/condos", issueType: "DUPLICATE_DESCRIPTION" } }],
      ["e2", { id: "e2", kind: "onpage_crawl", dimensions: { url: "https://example.test/other", issueType: "DUPLICATE_DESCRIPTION" } }],
      ["e3", { id: "e3", kind: "onpage_crawl", dimensions: { url: "https://example.test/other", issueType: "MISSING_CANONICAL" } }],
    ]);
    const issuesByPlanKey = new Map<string, Set<string>>([
      ["/condos", new Set(["DUPLICATE_DESCRIPTION"])],
      ["/other", new Set(["DUPLICATE_DESCRIPTION"])],
    ]);
    const views = assessPlanCards({
      ctx,
      now: new Date("2026-12-24T00:00:00Z"),
      evidenceById,
      issuesByPlanKey,
      cards: [
        card({
          id: "dupe-accepted",
          type: "O7_technical_defect",
          status: "accepted",
          recommendationDecision: decision("https://example.test/condos", "technical", { evidenceRefs: ["e1"] }),
        }),
        card({
          id: "dupe-detected",
          type: "O7_technical_defect",
          recommendationDecision: decision("https://example.test/other", "technical", { evidenceRefs: ["e2", "e3"] }),
        }),
      ],
    });
    const byId = new Map(views.map((view) => [view.id, view]));
    expect(byId.get("dupe-accepted")).toMatchObject({ state: "attached", mergedCardIds: ["dupe-detected"], flags: [] });
    expect(byId.get("dupe-detected")).toMatchObject({
      state: "duplicate",
      duplicateOf: "dupe-accepted",
      jobSlug: "other-buy",
    });
  });

  it("flags technical and fact cards whose evidence is absent from the latest crawl and never changes status", () => {
    const evidenceById = new Map<string, PlanCardEvidenceRow>([
      ["slow", { id: "slow", kind: "onpage_crawl", dimensions: { url: "https://example.test/condos", issueType: "SLOW_PAGE" } }],
      ["canon", { id: "canon", kind: "onpage_crawl", dimensions: { url: "https://example.test/other", issueType: "MISSING_CANONICAL" } }],
    ]);
    const views = assessPlanCards({
      ctx,
      now: new Date("2026-12-24T00:00:00Z"),
      evidenceById,
      issuesByPlanKey: new Map([["/condos", new Set(["SLOW_PAGE"])]]),
      pageContentByPlanKey: new Map([["/rentals", "The rent is different now."]]),
      cards: [
        card({
          id: "slow-reproduced",
          type: "O7_technical_defect",
          recommendationDecision: decision("https://example.test/condos", "technical", { evidenceRefs: ["slow"] }),
        }),
        card({
          id: "canon-gone",
          type: "O7_technical_defect",
          status: "accepted",
          recommendationDecision: decision("https://example.test/other", "technical", { evidenceRefs: ["canon"] }),
        }),
        card({
          id: "fact-gone",
          type: "O6_business_fact_mismatch",
          recommendationDecision: {
            source: "monthly-review",
            disposition: "implement",
            target: { url: "https://example.test/rentals", newAsset: false },
            targetCheck: { owner: "/rentals", quote: "The rent is stated here." },
          },
        }),
      ],
    });
    const byId = new Map(views.map((view) => [view.id, view]));
    expect(byId.get("slow-reproduced")?.flags).toEqual([]);
    expect(byId.get("canon-gone")?.flags).toContain("no longer reproduced");
    expect(byId.get("canon-gone")?.status).toBe("accepted");
    expect(byId.get("fact-gone")?.flags).toContain("no longer reproduced");
    expect(byId.get("fact-gone")?.status).toBe("detected");
  });

  it("flags a date-bound card past its expiry and leaves an unexpired one unflagged", () => {
    const views = assessPlanCards({
      ctx,
      now: new Date("2026-12-24T00:00:00Z"),
      cards: [
        card({
          id: "past",
          type: "O11_freshness_decay",
          status: "accepted",
          recommendationDecision: decision("https://example.test/condos", "article", { expiresAt: "2026-12-12" }),
        }),
        card({
          id: "future",
          type: "O11_freshness_decay",
          recommendationDecision: decision("https://example.test/condos", "article", { expiresAt: "2026-12-31" }),
        }),
      ],
    });
    const byId = new Map(views.map((view) => [view.id, view]));
    expect(byId.get("past")).toMatchObject({ state: "attached", flags: ["expired"], status: "accepted", expiresAt: "2026-12-12" });
    expect(byId.get("future")?.flags).toEqual([]);
  });

  it("scopes persisted plan cards and their evidence to the context site and project", async () => {
    const opportunityFindMany = async () => [
      card({
        id: "scoped-card",
        type: "O7_technical_defect",
        recommendationDecision: decision("https://example.test/condos", "technical", {
          evidenceRefs: ["evidence-1"],
        }),
      }),
    ];
    let opportunityArgs: Record<string, unknown> | undefined;
    let evidenceArgs: Record<string, unknown> | undefined;
    const db = {
      opportunity: {
        findMany: async (args: Record<string, unknown>) => {
          opportunityArgs = args;
          return opportunityFindMany();
        },
      },
      evidenceRecord: {
        findMany: async (args: Record<string, unknown>) => {
          evidenceArgs = args;
          return [{ id: "evidence-1", kind: "onpage_crawl", dimensions: {} }];
        },
      },
      crawlIssue: { findMany: async () => [] },
      auditPage: { findMany: async () => [] },
    };
    await loadPlanCards(db as never, ctx, ctx.projectId, new Date("2026-12-24T00:00:00Z"));
    expect(opportunityArgs?.where).toMatchObject({ projectId: ctx.projectId, siteId: ctx.siteId });
    expect(evidenceArgs?.where).toMatchObject({
      id: { in: ["evidence-1"] },
      projectId: ctx.projectId,
      siteId: ctx.siteId,
    });
  });
});

describe("locale page-job fold conflict", () => {
  it("folds conflicting translation verdicts conservatively to the verdict serving no segment", () => {
    const jobs = [
      job({ slug: "buy-condo", page: "/real-estate-listings/loft-awa", segments: ["alpha"] }),
      job({ slug: "rent-condo", page: "/apartments-for-rent", segments: [] }),
    ];
    const folded = foldPageJobVerdicts({
      pageJobs: [
        pageJob("/real-estate-listings/loft-awa", "buy-condo"),
        pageJob("/es/real-estate-listings/loft-awa", "rent-condo", "Rental outcome no segment wants."),
      ],
      jobs,
      localeCodes: ["es"],
    });
    expect(folded.get("/real-estate-listings/loft-awa")).toMatchObject({ job: "rent-condo" });
    // When both spellings serve a segment, the source path's verdict wins.
    const both = foldPageJobVerdicts({
      pageJobs: [
        pageJob("/es/condos", "other-buy"),
        pageJob("/condos", "buy-condo"),
      ],
      jobs: [
        job({ slug: "buy-condo", page: "/condos", segments: ["alpha"] }),
        job({ slug: "other-buy", page: "/other", segments: ["beta"] }),
      ],
      localeCodes: ["es"],
    });
    expect(both.get("/condos")).toMatchObject({ job: "buy-condo" });
  });

  it("keeps an off-story folded product page out of unlinked_product", () => {
    const jobs = [
      job({ slug: "buy-condo", page: "/condos", segments: ["alpha"] }),
      job({ slug: "rent-condo", page: "/rentals", segments: [] }),
    ];
    const ctx = makeContext({
      jobs,
      pages: ["/condos", "/real-estate-listings/loft-awa", "/rentals"],
      pageJobs: [
        pageJob("/condos", "buy-condo"),
        pageJob("/real-estate-listings/loft-awa", "buy-condo"),
        pageJob("/es/real-estate-listings/loft-awa", "rent-condo", "Rental outcome no segment wants."),
        pageJob("/rentals", "rent-condo", "Rental outcome no segment wants."),
      ],
      pageTypeRules: [{ type: "product", pattern: "/real-estate-listings/*" }],
      localeCodes: ["es"],
    });
    const analysis = analyzeHoles(ctx);
    expect(analysis.holes.some((hole) => hole.hole === "unlinked_product" && hole.pages.includes(url("/real-estate-listings/loft-awa")))).toBe(false);
    expect(analysis.holesByKey.get(`off_story:${url("/real-estate-listings/loft-awa")}`)).toBeDefined();
    // The off-story page is not offered as a plan slot either.
    const preview = buildHolePreviewRecords(ctx, { projectId: "project-1", siteId: "site-1" });
    expect(preview.some((item) => item.pages && JSON.stringify(item.pages).includes("loft-awa") && item.hole !== "off_story")).toBe(false);
  });
});
