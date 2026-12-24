import { describe, expect, it } from "vitest";

import {
  attributeStoryPages,
  storyPageVerdictIssues,
  type StoryPageAttribution,
} from "@/lib/research/story-pages";
import type {
  Job,
  JobKind,
  JobStage,
  JobVerdict,
  PageJobVerdict,
  StoryMapPageTypeRule,
} from "@/lib/research/job-map";

const SEGMENTS = ["families", "collectors", "trade"];

function makeJob(input: {
  slug: string;
  stage?: JobStage;
  kind?: JobKind;
  page?: string | null;
  segments?: string[];
  reason?: string;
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
    segments: input.segments ?? [],
    reason: input.reason ?? "",
  };
}

function verdict(query: string, slug: string | null, kind: JobVerdict["verdict"] = "demand"): JobVerdict {
  return { query, verdict: kind, job: slug, reason: "" };
}

function pageJob(
  path: string,
  job: string | null,
  reason = "matches the job",
  title = path,
  note?: string
): PageJobVerdict {
  return { path, title, job, reason, ...(note ? { note } : {}) };
}

function page(path: string) {
  return { url: `https://example.test${path}`, path };
}

function traffic(query: string, path: string, impressions: number) {
  return { query, page: `https://example.test${path}`, impressions };
}

function attribute(input: {
  jobs?: Job[];
  verdicts?: JobVerdict[];
  pageJobs?: PageJobVerdict[];
  pages: string[];
  traffic?: ReturnType<typeof traffic>[];
  pageTypeRules?: StoryMapPageTypeRule[];
  excludePaths?: Array<{ path: string; reason: string }>;
}) {
  return attributeStoryPages({
    jobMap: {
      jobs: input.jobs ?? [],
      verdicts: input.verdicts ?? [],
      pageTypeRules: input.pageTypeRules ?? [],
      excludePaths: input.excludePaths ?? [],
      pageJobs: input.pageJobs ?? [],
    },
    segmentKeys: SEGMENTS,
    pages: input.pages.map(page),
    traffic: input.traffic ?? [],
  });
}

function byPath(records: StoryPageAttribution[], path: string): StoryPageAttribution {
  const record = records.find((row) => row.path === path);
  if (!record) throw new Error(`missing attribution for ${path}`);
  return record;
}

describe("story page attribution", () => {
  it("attributes mixed catalog records from their job verdicts and reports evidence beside intent", () => {
    const jobs = [
      makeJob({ slug: "buy-chair", page: "/catalog/chair", segments: ["collectors", "families"] }),
      makeJob({ slug: "buy-table", page: "/catalog/table", segments: ["trade"] }),
      makeJob({ slug: "family-guide", page: null, segments: ["families"] }),
    ];
    const records = attribute({
      jobs,
      pageTypeRules: [{ type: "product", pattern: "/catalog/*" }],
      pageJobs: [
        pageJob("/catalog/chair", "buy-chair"),
        pageJob("/catalog/table", "buy-table"),
      ],
      pages: ["/catalog/chair", "/catalog/table"],
      traffic: [traffic("family table", "/catalog/table", 20)],
      verdicts: [verdict("family table", "family-guide")],
    });
    const chair = byPath(records, "/catalog/chair");
    expect(chair).toMatchObject({
      basis: "intent",
      status: "not_ranking",
      segments: ["families", "collectors"],
      pageType: "product",
      role: "offer",
      judgedImpressions: 0,
    });
    const table = byPath(records, "/catalog/table");
    expect(table).toMatchObject({
      basis: "intent",
      status: "wrong_audience",
      segments: ["trade"],
      evidenceSegments: ["families"],
      role: "offer",
      judgedImpressions: 20,
    });
    expect(table.share).toEqual({ families: 1, collectors: 0, trade: 0 });
  });

  it("gives home and action pages every segment and their role its rule", () => {
    const records = attribute({
      jobs: [makeJob({ slug: "buy-offer", page: "/buy", segments: ["trade"], stage: "compare" })],
      pageJobs: [pageJob("/buy", "buy-offer")],
      pages: ["/", "/buy", "/contact"],
      pageTypeRules: [{ type: "action", pattern: "/contact" }],
    });
    expect(byPath(records, "/")).toMatchObject({
      basis: "home",
      status: "not_ranking",
      segments: SEGMENTS,
      role: "entry",
    });
    expect(byPath(records, "/contact")).toMatchObject({
      basis: "action",
      status: "not_ranking",
      segments: SEGMENTS,
      role: "action",
    });
    expect(byPath(records, "/buy")).toMatchObject({
      basis: "intent",
      status: "not_ranking",
      segments: ["trade"],
      role: "guide",
      job: "buy-offer",
    });
  });

  it("treats a title that answers a job with no traffic as not_ranking", () => {
    const records = attribute({
      jobs: [makeJob({ slug: "buy-lamp", segments: ["collectors"], stage: "buy" })],
      pageJobs: [pageJob("/lamps", "buy-lamp")],
      pages: ["/lamps"],
    });
    expect(byPath(records, "/lamps")).toMatchObject({
      basis: "intent",
      status: "not_ranking",
      segments: ["collectors"],
      impressions: 0,
      judgedImpressions: 0,
      role: "offer",
    });
  });

  it("keeps a page left no_job off_story with basis no_job and reason no_job", () => {
    const records = attribute({
      jobs: [makeJob({ slug: "archive-collectors", segments: ["collectors"] })],
      verdicts: [verdict("rare collectible", "archive-collectors")],
      pageJobs: [pageJob("/legacy", null, "no_job")],
      pages: ["/legacy"],
      traffic: [traffic("rare collectible", "/legacy", 30)],
      pageTypeRules: [{ type: "blog", pattern: "/legacy" }],
    });
    expect(byPath(records, "/legacy")).toMatchObject({
      basis: "no_job",
      status: "off_story",
      reason: "no_job",
      segments: [],
      intentSegments: [],
      evidenceSegments: ["collectors"],
      role: "entry",
      judgedImpressions: 30,
    });
  });

  it("never invents an off_story for a page with no job or page-job verdict and lists it as an issue", () => {
    const records = attribute({
      jobs: [makeJob({ slug: "buy-offer", segments: ["families"] })],
      pages: ["/unjudged", "/", "/blog", "/utility"],
      pageJobs: [pageJob("/utility", null, "utility", undefined, "A utility page.")],
      pageTypeRules: [
        { type: "listing", pattern: "/blog" },
      ],
    });
    const unjudged = byPath(records, "/unjudged");
    expect(unjudged).toMatchObject({
      basis: "unjudged",
      status: "unjudged",
      job: null,
      segments: [],
      intentSegments: [],
      evidenceSegments: [],
      reason: "No job or page-job verdict for this page yet.",
    });
    expect(unjudged.reason).not.toBe("no_job");
    const issues = storyPageVerdictIssues({
      jobMap: {
        jobs: [makeJob({ slug: "buy-offer", segments: ["families"], page: "/owned" })],
        pageTypeRules: [{ type: "listing", pattern: "/blog" }],
        excludePaths: [],
        pageJobs: [pageJob("/utility", null, "utility", undefined, "A utility page.")],
      },
      pages: [
        { url: "https://example.test/unjudged", path: "/unjudged" },
        { url: "https://example.test/", path: "/" },
        { url: "https://example.test/blog", path: "/blog" },
        { url: "https://example.test/utility", path: "/utility" },
        { url: "https://example.test/owned", path: "/owned" },
      ],
    });
    expect(issues).toEqual([
      { title: "/unjudged", reason: "page has no job and no page-job verdict" },
    ]);
  });

  it("attributes a page with no intent job from on-story traffic, basis evidence", () => {
    const records = attribute({
      jobs: [makeJob({ slug: "archive-collectors", segments: ["collectors"] })],
      verdicts: [verdict("rare collectible", "archive-collectors")],
      pages: ["/legacy"],
      traffic: [traffic("rare collectible", "/legacy", 30)],
      pageTypeRules: [{ type: "blog", pattern: "/legacy" }],
    });
    expect(byPath(records, "/legacy")).toMatchObject({
      basis: "evidence",
      status: "ranking",
      segments: ["collectors"],
      intentSegments: [],
      evidenceSegments: ["collectors"],
      role: "entry",
      judgedImpressions: 30,
    });
  });

  it("keeps a job's page segments when its traffic voices another segment", () => {
    const jobs = [
      makeJob({ slug: "buy-offer", page: "/offer", segments: ["families"], stage: "buy" }),
      makeJob({ slug: "other-job", segments: ["collectors"] }),
    ];
    const records = attribute({
      jobs,
      verdicts: [verdict("collector item", "other-job")],
      pages: ["/offer"],
      traffic: [traffic("collector item", "/offer", 25)],
    });
    expect(byPath(records, "/offer")).toMatchObject({
      basis: "intent",
      status: "wrong_audience",
      segments: ["families"],
      evidenceSegments: ["collectors"],
      role: "offer",
    });
  });

  it("marks a high-traffic article whose traffic voices no segment off_story", () => {
    const records = attribute({
      jobs: [makeJob({ slug: "buy-offer", segments: ["families"] })],
      verdicts: [verdict("unrelated headline", null, "noise")],
      pageJobs: [pageJob("/blog/unrelated", null, "no_job")],
      pages: ["/blog/unrelated"],
      traffic: [
        traffic("unrelated headline", "/blog/unrelated", 80),
        traffic("not judged at all", "/blog/unrelated", 4000),
      ],
      pageTypeRules: [{ type: "blog", pattern: "/blog/*" }],
    });
    const article = byPath(records, "/blog/unrelated");
    expect(article).toMatchObject({
      basis: "no_job",
      status: "off_story",
      reason: "no_job",
      segments: [],
      evidenceSegments: [],
      impressions: 4080,
      judgedImpressions: 0,
      role: "entry",
    });
  });

  it("skips brand job traffic entirely from evidence", () => {
    const jobs = [
      makeJob({ slug: "brand", kind: "brand", segments: ["families"] }),
      makeJob({ slug: "buy-offer", segments: ["collectors"] }),
    ];
    const records = attribute({
      jobs,
      verdicts: [
        verdict("example brand", "brand"),
        verdict("buy collectible", "buy-offer"),
      ],
      pageJobs: [pageJob("/branded", "buy-offer"), pageJob("/brand-only", "buy-offer")],
      pages: ["/branded", "/brand-only"],
      traffic: [
        traffic("example brand", "/branded", 100),
        traffic("buy collectible", "/branded", 9),
        traffic("example brand", "/brand-only", 100),
      ],
    });
    const branded = byPath(records, "/branded");
    expect(branded).toMatchObject({
      basis: "intent",
      status: "not_ranking",
      segments: ["collectors"],
      evidenceSegments: [],
      impressions: 109,
      judgedImpressions: 9,
    });
    expect(branded.share).toEqual({ families: 0, collectors: 1, trade: 0 });
    const brandOnly = byPath(records, "/brand-only");
    expect(brandOnly).toMatchObject({
      basis: "intent",
      status: "not_ranking",
      segments: ["collectors"],
      evidenceSegments: [],
      impressions: 100,
      judgedImpressions: 0,
    });
    expect(brandOnly.share).toEqual({ families: 0, collectors: 0, trade: 0 });
  });

  it("counts only job-tied verdicts in the evidence denominator and applies 10 and 25 percent thresholds", () => {
    const jobs = [
      makeJob({ slug: "family-job", segments: ["families"] }),
      makeJob({ slug: "collector-job", segments: ["collectors"] }),
      makeJob({ slug: "empty-job", segments: [], reason: "No trusted segment applies." }),
    ];
    const records = attribute({
      jobs,
      verdicts: [
        verdict("family query", "family-job"),
        verdict("collector query", "collector-job", "context"),
        verdict("empty-job query", "empty-job"),
        verdict("noise query", null, "noise"),
        verdict("context query", null, "context"),
        verdict("out of market query", null, "out_of_market"),
      ],
      pageJobs: [
        pageJob("/below-threshold", "collector-job"),
      ],
      pages: ["/evidence", "/below-threshold"],
      traffic: [
        traffic("family query", "/evidence", 3),
        traffic("collector query", "/evidence", 2),
        traffic("empty-job query", "/evidence", 5),
        traffic("noise query", "/evidence", 50),
        traffic("context query", "/evidence", 20),
        traffic("out of market query", "/evidence", 10),
        traffic("unjudged query", "/evidence", 200),
        traffic("family query", "/below-threshold", 9),
      ],
    });
    const evidence = byPath(records, "/evidence");
    expect(evidence).toMatchObject({
      basis: "evidence",
      status: "ranking",
      segments: ["families"],
      evidenceSegments: ["families"],
      impressions: 290,
      judgedImpressions: 10,
    });
    // The collector share is 20% here, below the 25% evidence-share floor;
    // the job without segments counts as no segment, and noise, job-less
    // context, out-of-market and unjudged impressions stay out entirely.
    expect(evidence.share).toEqual({
      families: 0.3,
      collectors: 0.2,
      trade: 0,
    });
    const below = byPath(records, "/below-threshold");
    expect(below).toMatchObject({
      basis: "intent",
      status: "not_ranking",
      segments: ["collectors"],
      evidenceSegments: [],
      judgedImpressions: 9,
    });
  });

  it("does not mark a page wrong_audience from noise or job-less context traffic", () => {
    const jobs = [
      makeJob({ slug: "restore", segments: ["collectors"] }),
      makeJob({ slug: "buy-lamp", segments: ["families"] }),
    ];
    const records = attribute({
      jobs,
      verdicts: [
        verdict("restore query", "restore"),
        verdict("lamp query", "buy-lamp"),
        verdict("coquelicot noise", null, "noise"),
        verdict("job-less context", null, "context"),
        verdict("unjudged", null, "noise"),
      ],
      pageJobs: [pageJob("/lamp", "buy-lamp"), pageJob("/home", "restore")],
      pages: ["/lamp", "/home"],
      traffic: [
        traffic("lamp query", "/lamp", 4),
        traffic("coquelicot noise", "/lamp", 77),
        traffic("job-less context", "/lamp", 20),
        traffic("restore query", "/home", 16),
        traffic("coquelicot noise", "/home", 100),
        traffic("job-less context", "/home", 28),
      ],
    });
    // Fewer than 10 job-tied impressions: no evidence, so not_ranking rather
    // than wrong_audience, and noise/job-less context stay out of the share.
    expect(byPath(records, "/lamp")).toMatchObject({
      status: "not_ranking",
      segments: ["families"],
      evidenceSegments: [],
      judgedImpressions: 4,
      share: { families: 1, collectors: 0, trade: 0 },
    });
    expect(byPath(records, "/home")).toMatchObject({
      status: "ranking",
      judgedImpressions: 16,
      share: { families: 0, collectors: 1, trade: 0 },
    });
  });

  it("marks utility, excluded and empty-intent records with their own statuses", () => {
    const records = attribute({
      jobs: [makeJob({ slug: "empty-job", segments: [], page: "/empty", reason: "No trusted segment applies." })],
      pageJobs: [
        pageJob("/privacy", null, "utility"),
        pageJob("/account", "empty-job"),
      ],
      pages: ["/privacy", "/account", "/empty"],
      excludePaths: [{ path: "/account", reason: "Account is excluded." }],
    });
    expect(byPath(records, "/privacy")).toMatchObject({
      basis: "utility",
      status: "utility",
      segments: [],
      evidenceSegments: [],
    });
    expect(byPath(records, "/account")).toMatchObject({
      basis: "excluded",
      status: "excluded",
      segments: [],
    });
    // The job's own page has its intent job, but that job voices no segment.
    expect(byPath(records, "/empty")).toMatchObject({
      basis: "intent",
      status: "off_story",
      reason: "No trusted segment applies.",
      segments: [],
      intentSegments: [],
    });
  });

  it("gives every non-utility page segments from its verdict when the site has no Search Console rows", () => {
    const jobs = [
      makeJob({ slug: "buy-chairs", page: "/chairs", segments: ["families"], stage: "buy" }),
      makeJob({ slug: "compare-tables", page: null, segments: ["collectors"], stage: "compare" }),
    ];
    const records = attribute({
      jobs,
      pages: ["/chairs", "/tables", "/", "/contact", "/privacy"],
      pageJobs: [
        pageJob("/tables", "compare-tables"),
        pageJob("/privacy", null, "utility"),
      ],
      pageTypeRules: [{ type: "action", pattern: "/contact" }],
    });
    expect(records.every((row) => row.impressions === 0 && row.judgedImpressions === 0)).toBe(true);
    expect(byPath(records, "/chairs")).toMatchObject({ status: "not_ranking", segments: ["families"], job: "buy-chairs" });
    expect(byPath(records, "/tables")).toMatchObject({ status: "not_ranking", segments: ["collectors"], job: "compare-tables" });
    expect(byPath(records, "/")).toMatchObject({ status: "not_ranking", segments: SEGMENTS });
    expect(byPath(records, "/contact")).toMatchObject({ status: "not_ranking", segments: SEGMENTS, role: "action" });
    expect(byPath(records, "/privacy")).toMatchObject({ status: "utility", segments: [] });
  });

  it("lets home and action pages serve every segment even when judged utility or no_job", () => {
    const records = attribute({
      jobs: [makeJob({ slug: "buy-offer", page: "/buy", segments: ["trade"] })],
      pageJobs: [
        pageJob("/", null, "no_job", undefined, "Visitors want the home page."),
        pageJob("/contact", null, "utility", undefined, "A contact conversion page."),
        pageJob("/book", null, "no_job", undefined, "A booking conversion page."),
      ],
      pages: ["/", "/contact", "/book", "/privacy"],
      pageTypeRules: [
        { type: "action", pattern: "/contact" },
        { type: "action", pattern: "/book" },
      ],
      excludePaths: [],
      traffic: [],
    });
    expect(byPath(records, "/")).toMatchObject({
      basis: "home",
      status: "not_ranking",
      segments: SEGMENTS,
      role: "entry",
    });
    expect(byPath(records, "/contact")).toMatchObject({
      basis: "action",
      status: "not_ranking",
      segments: SEGMENTS,
      role: "action",
    });
    expect(byPath(records, "/book")).toMatchObject({
      basis: "action",
      status: "not_ranking",
      segments: SEGMENTS,
      role: "action",
    });
  });

  it("reports the no_job note as the off_story reason and falls back to no_job for a legacy verdict", () => {
    const noted = attribute({
      jobs: [makeJob({ slug: "buy-offer", segments: ["families"] })],
      pageJobs: [
        pageJob("/noted", null, "no_job", undefined, "Searchers want a service no supplied job covers."),
        pageJob("/legacy", null, "no_job"),
      ],
      pages: ["/noted", "/legacy"],
      pageTypeRules: [{ type: "blog", pattern: "/noted" }, { type: "blog", pattern: "/legacy" }],
    });
    expect(byPath(noted, "/noted")).toMatchObject({
      basis: "no_job",
      status: "off_story",
      reason: "Searchers want a service no supplied job covers.",
    });
    expect(byPath(noted, "/legacy")).toMatchObject({
      basis: "no_job",
      status: "off_story",
      reason: "no_job",
    });
  });

  it("keeps a listing page utility without evidence or when a stale job claim names it, and takes evidence at the threshold", () => {
    const records = attribute({
      jobs: [
        makeJob({ slug: "investor-job", segments: ["collectors"], page: "/blog/claimed" }),
        makeJob({ slug: "family-job", segments: ["families"] }),
      ],
      verdicts: [verdict("listing query", "investor-job")],
      pageJobs: [
        pageJob("/blog/low", "investor-job"),
        pageJob("/blog/claimed", null, "no_job", undefined, "Searchers want a topic."),
      ],
      pages: ["/blog", "/blog/low", "/blog/claimed"],
      traffic: [
        traffic("listing query", "/blog", 20),
        traffic("listing query", "/blog/low", 9),
      ],
      pageTypeRules: [
        { type: "listing", pattern: "/blog" },
        { type: "listing", pattern: "/blog/low" },
        { type: "listing", pattern: "/blog/claimed" },
      ],
    });
    expect(byPath(records, "/blog")).toMatchObject({
      pageType: "listing",
      basis: "evidence",
      status: "ranking",
      segments: ["collectors"],
      evidenceSegments: ["collectors"],
      job: null,
      role: "entry",
      judgedImpressions: 20,
    });
    expect(byPath(records, "/blog/low")).toMatchObject({
      pageType: "listing",
      basis: "utility",
      status: "utility",
      segments: [],
      evidenceSegments: [],
      job: null,
      judgedImpressions: 9,
    });
    expect(byPath(records, "/blog/claimed")).toMatchObject({
      pageType: "listing",
      basis: "utility",
      status: "utility",
      segments: [],
      job: null,
    });
  });

  it("matches excludePaths as path prefixes and globs", () => {
    const records = attribute({
      pages: ["/legal/terms", "/account/profile", "/catalog/item", "/cart"],
      excludePaths: [
        { path: "/legal/", reason: "Legal." },
        { path: "/account/*", reason: "Account." },
        { path: "/cart", reason: "Cart." },
      ],
      pageJobs: [pageJob("/catalog/item", null, "no_job")],
    });
    expect(byPath(records, "/legal/terms").status).toBe("excluded");
    expect(byPath(records, "/account/profile").status).toBe("excluded");
    expect(byPath(records, "/cart").status).toBe("excluded");
    expect(byPath(records, "/catalog/item").status).toBe("off_story");
  });
});
