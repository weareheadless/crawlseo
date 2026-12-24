import { describe, expect, it } from "vitest";

import {
  evaluateJobMapRefreshGate,
  jobIsContentFormat,
  parseJobMap,
  type Job,
  type JobMap,
  type JobMapInput,
} from "@/lib/research/job-map";
import { jobMapRefreshGate } from "@/lib/research/topic-map-run";

const STORY = {
  segments: [
    { key: "alpha", name: "Alpha", desire: "A first outcome", externalProblem: "No path." },
    { key: "beta", name: "Beta", desire: "A second outcome", externalProblem: "No proof." },
  ],
};

function job(overrides: Partial<Job> = {}): Job {
  const slug = overrides.slug ?? "job-a";
  return {
    slug,
    statement: `I want ${slug}`,
    who: "buyer",
    stage: "buy",
    language: "en",
    market: { scope: "international", places: [] },
    businessFit: "serves",
    topic: {
      name: slug,
      kind: "market",
      intent: "commercial",
      relevance: "high",
      coverageKind: "product",
      offerKey: "Catalog",
      needTerms: [slug],
      localIntent: [],
      actionHint: "",
    },
    queries: [`${slug} query`],
    page: null,
    segments: ["alpha"],
    reason: "The query names this need.",
    ...overrides,
  };
}

function jobMap(jobs: Job[], overrides: Partial<JobMap> = {}): JobMap {
  return {
    version: 1,
    proposedBy: "ai",
    model: "test-model",
    generatedAt: "2026-12-23T10:00:00.000Z",
    jobs,
    verdicts: [],
    summary: null,
    pageTypeRules: [{ type: "product", pattern: "/*" }],
    excludePaths: [],
    pageJobs: [],
    retirements: [],
    newsQueries: [],
    counts: { queries: 0, sent: 0, assigned: 0, unassigned: 0, deferred: 0, judged: 0, carried: 0 },
    ...overrides,
  };
}

function cleanJobs(): Job[] {
  return [
    job({ slug: "buy-a", page: "/a", segments: ["alpha"] }),
    job({ slug: "buy-b", page: "/b", segments: ["beta"] }),
    job({ slug: "brand", page: null, segments: ["alpha", "beta"], queries: ["brand query"], topic: {
      name: "Brand",
      kind: "brand",
      intent: "commercial",
      relevance: "high",
      coverageKind: "brand",
      offerKey: "Catalog",
      needTerms: ["brand"],
      localIntent: [],
      actionHint: "",
    } }),
  ];
}

function input(overrides: Partial<JobMapInput> = {}): JobMapInput {
  return {
    domain: "example.test",
    language: "en",
    country: null,
    business: {
      name: "Example",
      services: ["Catalog"],
      location: null,
      serviceArea: [],
      audience: null,
      differentiators: [],
      concerns: [],
    },
    offers: [{ offer: "Catalog", scope: "international" }],
    pages: [
      { url: "https://example.test/a", path: "/a", title: "A", h1: "A", wordCount: 300 },
      { url: "https://example.test/b", path: "/b", title: "B", h1: "B", wordCount: 300 },
    ],
    queries: [{ query: "brand query", impressions: 10, volume: null }],
    story: STORY,
    previous: null,
    ...overrides,
  };
}

function gate(jobs: Job[], overrides: { map?: Partial<JobMap>; input?: Partial<JobMapInput>; callErrors?: Array<{ title: string; reason: string }> } = {}) {
  return evaluateJobMapRefreshGate({
    jobMap: jobMap(jobs, overrides.map),
    proposal: input(overrides.input),
    callErrors: overrides.callErrors,
  });
}

function rawJob(job: Job): Record<string, unknown> {
  return {
    slug: job.slug,
    statement: job.statement,
    who: job.who,
    stage: job.stage,
    language: job.language,
    marketScope: job.market.scope,
    marketPlaces: job.market.places,
    businessFit: job.businessFit,
    topic: {
      name: job.topic.name,
      kind: job.topic.kind,
      intent: job.topic.intent,
      relevance: job.topic.relevance,
      coverageKind: job.topic.coverageKind,
      offerKey: job.topic.offerKey,
      needTerms: job.topic.needTerms,
      localIntent: job.topic.localIntent,
      actionHint: job.topic.actionHint,
    },
    queries: job.queries,
    page: job.page,
    segments: job.segments,
    reason: job.reason,
  };
}

describe("job map save gate", () => {
  it("saves a clean final map with every segment led, a brand job and no orphan verdict", () => {
    expect(gate(cleanJobs())).toEqual({ status: "saved", issues: [] });
    expect(jobMapRefreshGate({
      proposal: input(),
      proposed: {
        jobMap: jobMap(cleanJobs()),
        rejected: [],
        unassigned: [],
        error: null,
        model: "test-model",
        jobIssuesBefore: [],
        jobIssues: [],
        retiredJobs: [],
      },
      settlement: null,
    })).toEqual({ status: "saved", issues: [] });
  });

  it("refuses each job contract failure over the final map", () => {
    const missingNeed = gate(cleanJobs().map((entry) =>
      entry.slug === "buy-a" ? { ...entry, topic: { ...entry.topic, needTerms: [] } } : entry
    ));
    expect(missingNeed.status).toBe("refused");
    expect(missingNeed.issues).toContainEqual({ title: "job buy-a", reason: "topic has no need terms" });

    const unknownOffer = gate(cleanJobs().map((entry) =>
      entry.slug === "buy-a" ? { ...entry, topic: { ...entry.topic, offerKey: "Other" } } : entry
    ));
    expect(unknownOffer.issues).toContainEqual({ title: "job buy-a", reason: "offerKey is not a supplied offer" });

    const missingPage = gate(cleanJobs().map((entry) =>
      entry.slug === "buy-a" ? { ...entry, page: "/missing" } : entry
    ));
    expect(missingPage.issues).toContainEqual({ title: "job buy-a", reason: "page is not in the supplied inventory" });

    const parsed = parseJobMap(
      {
        jobs: [
          {
            slug: "buy-a",
            statement: "I want buy-a",
            who: "buyer",
            stage: "buy",
            language: "en",
            marketScope: "international",
            marketPlaces: [],
            businessFit: "serves",
            topic: {
              name: "buy-a",
              kind: "market",
              intent: "commercial",
              relevance: "high",
              coverageKind: "product",
              offerKey: "Catalog",
              needTerms: ["buy-a"],
              localIntent: [],
              actionHint: "",
            },
            queries: ["buy-a query"],
            page: "/a",
            segments: ["ghost"],
            reason: "The query names the need.",
          },
        ],
        verdicts: [],
      },
      input(),
      { proposedBy: "ai", model: "test-model" }
    );
    const unknownSegment = evaluateJobMapRefreshGate({
      jobMap: parsed.jobMap,
      proposal: input(),
    });
    expect(unknownSegment.status).toBe("refused");
    expect(unknownSegment.issues).toContainEqual({
      title: "job buy-a",
      reason: 'segment "ghost" is not a key of the trusted story',
    });
  });

  it("refuses missing segment leads, a missing brand job, orphan verdicts and format jobs", () => {
    const noBetaLead = gate(cleanJobs().map((entry) =>
      entry.slug === "buy-b" ? { ...entry, segments: ["alpha"] } : entry
    ));
    expect(noBetaLead.issues).toContainEqual({
      title: "story segment beta",
      reason: 'no non-brand job has "beta" as its first story segment',
    });

    const noBrand = gate(cleanJobs().filter((entry) => entry.slug !== "brand"));
    expect(noBrand.issues).toContainEqual({
      title: "story brand",
      reason: "a trusted story needs a brand job voicing every segment",
    });

    const orphan = gate(cleanJobs(), {
      map: {
        verdicts: [{ query: "orphan query", verdict: "demand", job: "gone-job", reason: "" }],
      },
    });
    expect(orphan.issues).toContainEqual({
      title: "verdict orphan query",
      reason: 'verdict points at job "gone-job" missing from the job map',
    });

  });

  it("requires a format word to come from a supplied offer that names more than the section", () => {
    const withOffers = (offers: string[], jobs: Job[]) => gate(jobs, {
      input: {
        offers: offers.map((offer) => ({ offer, scope: "international" })),
      },
    });
    const replaceBuyA = (change: Partial<Job>) => cleanJobs().map((entry) =>
      entry.slug === "buy-a" ? { ...entry, ...change } : entry
    );

    const statementWords = gate(replaceBuyA({ statement: "I want the latest news and blog updates about this need" }));
    expect(statementWords).toEqual({ status: "saved", issues: [] });

    const consultingJob = job({
      slug: "human-resources-consulting",
      topic: { ...job().topic, name: "Human resources consulting", offerKey: "Human resources consulting" },
    });
    expect(jobIsContentFormat(
      consultingJob,
      [{ offer: "Human resources consulting" }]
    )).toBe(false);
    const consulting = withOffers(["Catalog", "Human resources consulting"], replaceBuyA(consultingJob));
    expect(consulting).toEqual({ status: "saved", issues: [] });

    const blogJob = job({
      slug: "blog-artisanat",
      topic: { ...job().topic, name: "Blog artisanat", offerKey: "Blog" },
    });
    expect(jobIsContentFormat(blogJob, [{ offer: "Blog" }])).toBe(true);
    const blog = withOffers(["Catalog", "Blog"], replaceBuyA(blogJob));
    expect(blog.issues).toContainEqual({
      title: "job blog-artisanat",
      reason: "a job is a need, never a blog, news or resources section",
    });

    const restaurationJob = job({
      slug: "blog-restauration",
      topic: { ...job().topic, name: "Restauration", offerKey: "Restauration" },
    });
    expect(jobIsContentFormat(restaurationJob, [{ offer: "Restauration" }])).toBe(true);
    const restauration = withOffers(["Catalog", "Restauration"], replaceBuyA(restaurationJob));
    expect(restauration.issues).toContainEqual({
      title: "job blog-restauration",
      reason: "a job is a need, never a blog, news or resources section",
    });

    const resourcesOnlyOffer = job({
      slug: "topic-center",
      topic: { ...job().topic, name: "Resources center", offerKey: "Resources" },
    });
    const resources = withOffers(["Catalog", "Resources"], replaceBuyA(resourcesOnlyOffer));
    expect(resources.issues.some((issue) => /never a blog, news or resources section/.test(issue.reason))).toBe(true);

    const notFromOffer = job({
      slug: "blog-consulting",
      topic: { ...job().topic, name: "Blog consulting", offerKey: "Human resources consulting" },
    });
    const fromOtherOffer = withOffers(["Catalog", "Human resources consulting"], replaceBuyA(notFromOffer));
    expect(fromOtherOffer.issues.some((issue) => /never a blog, news or resources section/.test(issue.reason))).toBe(true);
  });

  it("refuses a missing carried job and config only when arrays are missing or a multi-page inventory has no rule", () => {
    const carriedInput = input({
      queries: [
        { query: "carried query", impressions: 5, volume: null },
        ...Array.from({ length: 250 }, (_, index) => ({
          query: `query ${index}`,
          impressions: 0,
          volume: null,
        })),
      ],
      previous: jobMap(cleanJobs(), {
        verdicts: [{
          query: "carried query",
          verdict: "demand",
          job: "carried-job",
          reason: "Still owns carried demand.",
          judgedAt: "2026-12-20T10:00:00.000Z",
        }],
      }),
    });
    const missingCarried = evaluateJobMapRefreshGate({
      jobMap: jobMap(cleanJobs()),
      proposal: carriedInput,
    });
    expect(missingCarried.issues).toContainEqual({
      title: "job carried-job",
      reason: "a job that still owns carried demand is missing from the job map",
    });

    const noRule = gate(cleanJobs(), { map: { pageTypeRules: [] } });
    expect(noRule.status).toBe("refused");
    expect(noRule.issues).toContainEqual({
      title: "pageTypeRules",
      reason: "the inventory has pages other than / but the map has no valid page type rule",
    });

    const missingRules = gate(cleanJobs(), { map: { pageTypeRules: undefined as never } });
    expect(missingRules.issues).toContainEqual({ title: "pageTypeRules", reason: "pageTypeRules must be an array" });

    const missingExclusions = gate(cleanJobs(), { map: { excludePaths: undefined as never } });
    expect(missingExclusions.issues).toContainEqual({ title: "excludePaths", reason: "excludePaths must be an array" });

    const homeOnly = gate(cleanJobs().map((entry) => ({ ...entry, page: null })), {
      map: { pageTypeRules: [] },
      input: {
        pages: [{ url: "https://example.test/", path: "/", title: "Home", h1: "Home", wordCount: 300 }],
      },
    });
    expect(homeOnly).toEqual({ status: "saved", issues: [] });
  });

  it("saves with one dropped config row among valid rules and keeps first-pass config issues as warnings", () => {
    const parsed = parseJobMap(
      {
        jobs: cleanJobs().map(rawJob),
        verdicts: [],
        pageTypeRules: [
          { type: "product", pattern: "/a" },
          { type: "invented", pattern: "/x" },
        ],
        excludePaths: [
          { path: "https://example.test/legal/", reason: "Legal." },
          { path: "/missing" },
        ],
      },
      input(),
      { proposedBy: "ai", model: "test-model" }
    );
    expect(parsed.rejected).toContainEqual({
      title: 'pageTypeRule type="invented" pattern="/x"',
      reason: "page type rule needs a known type and a valid URL path",
    });
    expect(parsed.rejected).toContainEqual({
      title: 'excludePath path="/missing" reason=undefined',
      reason: "each exclusion needs a path and a reason",
    });
    expect(parsed.jobMap.pageTypeRules).toEqual([{ type: "product", pattern: "/a" }]);
    expect(parsed.jobMap.excludePaths).toEqual([{ path: "/legal/", reason: "Legal." }]);
    expect(evaluateJobMapRefreshGate({ jobMap: parsed.jobMap, proposal: input() })).toEqual({
      status: "saved",
      issues: [],
    });

    const firstPassWarning = jobMapRefreshGate({
      proposal: input(),
      proposed: {
        jobMap: jobMap(cleanJobs()),
        rejected: parsed.rejected,
        unassigned: [],
        error: null,
        model: "test-model",
        jobIssuesBefore: [{ title: "pageTypeRules", reason: "each page type rule needs a valid type and a pattern starting with /" }],
        jobIssues: [{ title: "pageTypeRules", reason: "each page type rule needs a valid type and a pattern starting with /" }],
        retiredJobs: [],
      },
      settlement: null,
    });
    expect(firstPassWarning).toEqual({ status: "saved", issues: [] });
  });

  it("refuses on every failed story-map call", () => {
    const map = jobMap(cleanJobs());
    const baseProposed = {
      jobMap: map,
      rejected: [],
      unassigned: [],
      error: null,
      model: "test-model",
      jobIssuesBefore: [],
      jobIssues: [],
      retiredJobs: [],
    };
    const baseSettlement = {
      jobMap: map,
      pageJobsProposal: { error: null },
      noJobRevision: null,
    };

    expect(jobMapRefreshGate({
      proposal: input(),
      proposed: { ...baseProposed, jobMap: null, error: "job map down" },
      settlement: null,
    }).issues).toContainEqual({ title: "job map call", reason: "job map down" });

    expect(jobMapRefreshGate({
      proposal: input(),
      proposed: { ...baseProposed, error: "verdicts down" },
      settlement: baseSettlement as never,
    }).issues).toContainEqual({ title: "verdict call", reason: "verdicts down" });

    expect(jobMapRefreshGate({
      proposal: input(),
      proposed: baseProposed,
      settlement: {
        ...baseSettlement,
        pageJobsProposal: { error: "page jobs down" },
      } as never,
    }).issues).toContainEqual({ title: "page-job call", reason: "page jobs down" });

    expect(jobMapRefreshGate({
      proposal: input(),
      proposed: baseProposed,
      settlement: {
        ...baseSettlement,
        noJobRevision: { error: "revision down", rejudgeError: null, verdictRefresh: { error: null } },
      } as never,
    }).issues).toContainEqual({ title: "no_job revision call", reason: "revision down" });

    expect(jobMapRefreshGate({
      proposal: input(),
      proposed: baseProposed,
      settlement: {
        ...baseSettlement,
        noJobRevision: { error: null, rejudgeError: "rejudge down", verdictRefresh: { error: null } },
      } as never,
    }).issues).toContainEqual({ title: "no_job re-judge call", reason: "rejudge down" });

    expect(jobMapRefreshGate({
      proposal: input(),
      proposed: baseProposed,
      settlement: {
        ...baseSettlement,
        noJobRevision: { error: null, rejudgeError: null, verdictRefresh: { error: "refresh down" } },
      } as never,
    }).issues).toContainEqual({ title: "verdict refresh call", reason: "refresh down" });
  });
});
