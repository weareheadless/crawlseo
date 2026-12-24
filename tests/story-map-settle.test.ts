import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  chatJson: vi.fn(),
  contentWriterConfig: vi.fn(() => ({ model: "test-model" })),
}));

// Under a trusted story the job map is proposed per story unit (each segment,
// then the site). These tests script one whole-map answer per proposal, so the
// shim hands that answer's segment jobs to the segment call and its brand and
// off-story jobs and site config to the site call, without a second scripted
// answer; the story-unit split itself is tested in job-map-story-units.test.ts.
const unitAnswers = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("@/lib/ai/chat", () => ({
  chatJson: async (call: { system: string }) => {
    const siteJob = (job: any) => job?.topic?.kind === "brand" || (job?.segments ?? []).length === 0;
    if (call.system.includes("site-level part of the job map")) {
      const answer = unitAnswers.pop() ?? {};
      return { ...answer, jobs: ((answer.jobs as unknown[]) ?? []).filter(siteJob) };
    }
    const answer = (await mocks.chatJson(call)) as Record<string, unknown>;
    if (call.system.includes("jobs of one story segment only")) {
      unitAnswers.push(answer ?? {});
      return { ...answer, jobs: (((answer ?? {}).jobs as unknown[]) ?? []).filter((job) => !siteJob(job)) };
    }
    return answer;
  },
}));
vi.mock("@/lib/ai-seo/writer", () => ({ contentWriterConfig: mocks.contentWriterConfig }));

import type { Job, JobMap, JobMapInput } from "@/lib/research/job-map";
import {
  evaluateJobMapRefreshGate,
  loadJobMap,
  mergeJobs,
  proposeJobMap,
  refreshVerdictsForJobMap,
  resolveCurrentJobSlug,
  reviseJobMapForNoJobPages,
  wholeMapJobIssues,
} from "@/lib/research/job-map";
import { proposePageJobs } from "@/lib/research/page-jobs";
import { attributeStoryPages } from "@/lib/research/story-pages";
import { foldedOwnPages, settleStoryMapJobs } from "@/lib/research/story-map-settle";

function rawJob(input: {
  slug: string;
  kind?: "market" | "brand";
  segments: string[];
  page?: string | null;
  queries?: string[];
  reason?: string;
}): Record<string, unknown> {
  return {
    slug: input.slug,
    statement: `I want ${input.slug}`,
    who: "buyer",
    stage: "buy",
    language: "en",
    marketScope: "international",
    marketPlaces: [],
    businessFit: "serves",
    topic: {
      name: input.slug,
      kind: input.kind ?? "market",
      intent: "commercial",
      relevance: "high",
      coverageKind: input.kind === "brand" ? "brand" : "product",
      offerKey: "Catalog",
      needTerms: [input.slug],
      localIntent: [],
      actionHint: "",
    },
    queries: input.queries ?? [],
    page: input.page ?? null,
    segments: input.segments,
    reason: input.reason ?? "Grounded in the supplied offer.",
  };
}

function parsedJob(input: {
  slug: string;
  kind?: "market" | "brand";
  segments: string[];
  page?: string | null;
}): Job {
  return {
    slug: input.slug,
    statement: `I want ${input.slug}`,
    who: "buyer",
    stage: "buy",
    language: "en",
    market: { scope: "international", places: [] },
    businessFit: "serves",
    topic: {
      name: input.slug,
      kind: input.kind ?? "market",
      intent: "commercial",
      relevance: "high",
      coverageKind: input.kind === "brand" ? "brand" : "product",
      offerKey: "Catalog",
      needTerms: [input.slug],
      localIntent: [],
      actionHint: "",
    },
    queries: [],
    page: input.page ?? null,
    segments: input.segments,
    reason: "Grounded in the supplied offer.",
  };
}

function jobMapWith(jobs: Job[]): JobMap {
  return {
    version: 1,
    proposedBy: "ai",
    model: "test-model",
    generatedAt: "2026-12-23T10:00:00.000Z",
    jobs,
    verdicts: [],
    summary: "Initial jobs.",
    pageTypeRules: [{ type: "blog", pattern: "/post/*" }],
    excludePaths: [{ path: "/privacy", reason: "Legal." }],
    pageJobs: [],
    retirements: [],
    newsQueries: [],
    counts: { queries: 0, sent: 0, assigned: 0, unassigned: 0, deferred: 0, judged: 0, carried: 0 },
  };
}

function proposalInput(): JobMapInput {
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
      { url: "https://example.test/p1", path: "/p1", title: "P1", h1: "P1 H1", wordCount: 400, description: "P1 description" },
      { url: "https://example.test/p2", path: "/p2", title: "P2", h1: "P2 H1", wordCount: 400, description: "P2 description" },
    ],
    queries: [],
    story: {
      segments: [
        { key: "families", name: "Families", desire: "A family home", externalProblem: "No clear path." },
      ],
    },
    previous: null,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  unitAnswers.length = 0;
});

/** The story units of one proposal read as the one first-pass call these tests script. */
function firstPassAsOneCall<T extends { calls: number; followUps: Array<{ kind: string }> } | undefined>(call: T): T {
  if (!call) return call;
  const units = call.followUps.filter((entry) => entry.kind === "story-unit").length;
  return {
    ...call,
    calls: call.calls - Math.max(0, units - 1),
    followUps: call.followUps.filter((entry) => entry.kind !== "story-unit"),
  };
}

describe("job-map story checks and no_job revision", () => {
  it("re-proposes once and merges a correction that returns only the missing jobs", async () => {
    mocks.chatJson
      .mockResolvedValueOnce({
        jobs: [
          rawJob({ slug: "buy-a", segments: ["families"], page: "/p1", queries: ["buy a"] }),
          rawJob({ slug: "buy-b", segments: ["families"], page: "/p2" }),
        ],
      })
      .mockResolvedValueOnce({
        jobs: [rawJob({ slug: "brand", kind: "brand", segments: ["families"], queries: [] })],
      })
      .mockResolvedValueOnce({
        verdicts: [{ query: "buy a", verdict: "demand", job: "buy-a", reason: "Buys the offer." }],
      });
    const input = proposalInput();
    input.queries = [{ query: "buy a", impressions: 20, volume: 100 }];
    input.queryLandingPages = { "buy a": { path: "/p1", title: "P1" } };
    const result = await proposeJobMap(input);
    expect(result.jobMap?.jobs.map((job) => job.slug).sort()).toEqual(["brand", "buy-a", "buy-b"]);
    expect(firstPassAsOneCall(result.jobMapCall)).toMatchObject({ calls: 2, reproposed: true });
    expect(firstPassAsOneCall(result.jobMapCall)?.reproposalReason).toMatchObject({ jobIssues: 1 });
    expect(firstPassAsOneCall(result.jobMapCall)?.followUps).toEqual([
      { kind: "reproposal", jobsBefore: 2, jobsReturned: 1, jobsAfter: 3 },
    ]);
    expect(result.jobIssues).toEqual([]);
    expect(mocks.chatJson.mock.calls[1]?.[0]).toMatchObject({
      user: expect.stringContaining("story brand"),
    });
    const verdictCall = mocks.chatJson.mock.calls[2]?.[0] as { user: string; system: string };
    expect(verdictCall.system).toContain("Use that page only to see what the site offers under that name");
    expect(JSON.parse(verdictCall.user).queries).toEqual([
      { query: "buy a", impressions: 20, volume: 100, page: { path: "/p1", title: "P1" } },
    ]);
  });

  it("sends no_job pages back once with path, title, h1 and description and re-judges only those pages", async () => {
    const current = jobMapWith([
      parsedJob({ slug: "buy-a", segments: ["families"] }),
      parsedJob({ slug: "brand", kind: "brand", segments: ["families"] }),
    ]);
    const newJob = rawJob({ slug: "new-page-job", segments: ["families"], page: null });
    mocks.chatJson.mockImplementation(async (input: { system: string; user: string }) => {
      if (input.system.startsWith("You match each supplied indexable page")) {
        const user = JSON.parse(input.user) as { pages: Array<{ path: string }> };
        if (user.pages.some((page) => page.path === "/p2")) {
          return {
            pageJobs: [
              { path: "/p1", job: null, reason: "no_job", note: "Searchers want a topic no supplied job covers." },
              { path: "/p2", job: null, reason: "utility", note: "A utility page." },
            ],
          };
        }
        return {
          pageJobs: [{ path: "/p1", job: "new-page-job", reason: "P1 answers the new need." }],
        };
      }
      if (input.system.startsWith("You map search demand")) {
        // Returning only the added job proves the settled jobs are preserved.
        return { summary: "Added the job P1 answers.", jobs: [newJob] };
      }
      throw new Error(`unexpected prompt: ${input.system.slice(0, 40)}`);
    });

    const input = proposalInput();
    const result = await settleStoryMapJobs({
      proposalInput: input,
      jobMap: current,
      pages: input.pages.map((page) => ({
        url: page.url as string,
        path: page.path,
        title: page.title,
        h1: page.h1,
        description: page.description,
      })),
      previousPageJobs: [],
      now: new Date("2026-12-23T10:00:00.000Z"),
    });

    expect(mocks.chatJson).toHaveBeenCalledTimes(3);
    const revisionCall = mocks.chatJson.mock.calls[1]?.[0] as { user: string; system: string };
    expect(revisionCall.system.startsWith("You map search demand")).toBe(true);
    const revisionUser = JSON.parse(revisionCall.user) as {
      pagesWithoutJob: Array<{ path: string; title: string; h1: string; description: string }>;
      correction: { pagesWithoutJob: Array<{ path: string }> };
    };
    expect(revisionUser.pagesWithoutJob).toEqual([
      { path: "/p1", title: "P1", h1: "P1 H1", description: "P1 description" },
    ]);
    expect(revisionUser.correction.pagesWithoutJob.map((page) => page.path)).toEqual(["/p1"]);

    const rejudgeCall = mocks.chatJson.mock.calls[2]?.[0] as { user: string };
    const rejudgeUser = JSON.parse(rejudgeCall.user) as { pages: Array<{ path: string }> };
    expect(rejudgeUser.pages.map((page) => page.path)).toEqual(["/p1"]);

    expect(result.jobMap.jobs.map((job) => job.slug).sort()).toEqual(["brand", "buy-a", "new-page-job"]);
    expect(result.jobMap.pageTypeRules).toEqual(current.pageTypeRules);
    expect(result.jobMap.excludePaths).toEqual(current.excludePaths);
    expect(result.jobMap.pageJobs.map((row) => [row.path, row.job, row.reason, row.note])).toEqual([
      ["/p1", "new-page-job", "P1 answers the new need.", undefined],
      ["/p2", null, "utility", "A utility page."],
    ]);
    expect(result.noJobRevision).toMatchObject({
      issues: [],
      error: null,
      rejudgeIssues: [],
      rejudgeError: null,
      stillNoJob: 0,
    });
    expect(result.noJobRevision?.jobMapCall).toMatchObject({
      calls: 1,
      pagesSent: 1,
      followUps: [{ kind: "revision", jobsBefore: 2, jobsReturned: 1, jobsAfter: 3 }],
    });
    expect(result.noJobRevision?.rejudgeCall?.trancheSize).toBe(1);
    expect(result.noJobRevision?.verdictRefresh).toMatchObject({
      queries: [],
      changes: [],
      error: null,
      verdictCall: null,
    });
  });

  it("keeps a page answered by the retirement successor when the no_job revision loses its job owner", async () => {
    const current = jobMapWith([
      parsedJob({ slug: "old-job", segments: ["families"], page: "/p1" }),
      parsedJob({ slug: "successor-job", segments: ["families"], page: "/p3" }),
      parsedJob({ slug: "brand", kind: "brand", segments: ["families"], page: null }),
    ]);
    const input = proposalInput();
    input.pages.push({
      url: "https://example.test/p3",
      path: "/p3",
      title: "P3",
      h1: "P3 H1",
      wordCount: 400,
      description: "P3 description",
    });
    mocks.chatJson.mockImplementation(async (call: { system: string; user: string }) => {
      if (call.system.startsWith("You match each supplied indexable page")) {
        const user = JSON.parse(call.user) as { pages: Array<{ path: string }> };
        if (user.pages.some((page) => page.path === "/p2")) {
          return {
            pageJobs: [{ path: "/p2", job: null, reason: "no_job", note: "Searchers want a topic no supplied job covers." }],
          };
        }
        return { pageJobs: [{ path: "/p2", job: "successor-job", reason: "P2 answers the successor need." }] };
      }
      if (call.system.startsWith("You map search demand")) {
        return {
          jobs: [rawJob({ slug: "successor-job", segments: ["families"], page: "/p3" })],
          retirements: [{ slug: "old-job", successor: "successor-job", reason: "Same need, regrouped." }],
        };
      }
      throw new Error(`unexpected prompt: ${call.system.slice(0, 40)}`);
    });

    const result = await settleStoryMapJobs({
      proposalInput: input,
      jobMap: current,
      pages: input.pages.map((page) => ({
        url: page.url as string,
        path: page.path,
        title: page.title,
        h1: page.h1,
        description: page.description,
      })),
      previousPageJobs: [],
      now: new Date("2026-12-23T10:00:00.000Z"),
    });

    expect(mocks.chatJson).toHaveBeenCalledTimes(3);
    expect(result.jobMap.jobs.map((job) => job.slug).sort()).toEqual(["brand", "successor-job"]);
    expect(result.jobMap.pageJobs.find((verdict) => verdict.path === "/p1")).toMatchObject({
      path: "/p1",
      title: "P1",
      job: "successor-job",
      reason: "old-job retired into successor-job: Same need, regrouped.",
    });
    const [lostPage] = attributeStoryPages({
      jobMap: result.jobMap,
      segmentKeys: ["families"],
      pages: [{ url: "https://example.test/p1", path: "/p1" }],
      traffic: [],
    });
    expect(lostPage).toMatchObject({
      path: "/p1",
      job: "successor-job",
      segments: ["families"],
      basis: "intent",
      status: "not_ranking",
    });
  });

  it("re-judges only searches landing on the no_job pages against the revised jobs", async () => {
    const current = jobMapWith([
      parsedJob({ slug: "buy-a", segments: ["families"] }),
      parsedJob({ slug: "brand", kind: "brand", segments: ["families"] }),
    ]);
    current.verdicts = [{
      query: "new page query",
      verdict: "context",
      job: null,
      reason: "Before the job existed.",
      judgedAt: "2026-12-20T10:00:00.000Z",
    }];
    mocks.chatJson.mockImplementation(async (input: { system: string; user: string }) => {
      if (input.system.startsWith("You match each supplied indexable page")) {
        const user = JSON.parse(input.user) as { pages: Array<{ path: string }> };
        if (user.pages.length === 2) {
          return {
            pageJobs: [
              { path: "/p1", job: null, reason: "no_job", note: "Searchers want a topic no supplied job covers." },
              { path: "/p2", job: null, reason: "utility", note: "A utility page." },
            ],
          };
        }
        return { pageJobs: [{ path: "/p1", job: "new-page-job", reason: "P1 answers the new need." }] };
      }
      if (input.system.startsWith("You map search demand")) {
        return { summary: "Added the job P1 answers.", jobs: [rawJob({ slug: "new-page-job", segments: ["families"], page: null })] };
      }
      if (input.system.startsWith("You receive the jobs")) {
        return { verdicts: [{ query: "new page query", verdict: "demand", job: "new-page-job", reason: "P1 sells it." }] };
      }
      throw new Error(`unexpected prompt: ${input.system.slice(0, 40)}`);
    });
    const input = proposalInput();
    const result = await settleStoryMapJobs({
      proposalInput: input,
      jobMap: current,
      pages: input.pages.map((page) => ({
        url: page.url as string,
        path: page.path,
        title: page.title,
        h1: page.h1,
        description: page.description,
      })),
      previousPageJobs: [],
      traffic: [
        { query: "new page query", page: "https://example.test/p1", impressions: 30 },
        { query: "other page query", page: "https://example.test/p2", impressions: 100 },
      ],
      now: new Date("2026-12-23T10:00:00.000Z"),
    });
    expect(mocks.chatJson).toHaveBeenCalledTimes(4);
    const refreshCall = mocks.chatJson.mock.calls[3]?.[0] as { system: string; user: string };
    expect(refreshCall.system.startsWith("You receive the jobs")).toBe(true);
    expect(JSON.parse(refreshCall.user).queries).toEqual([
      {
        query: "new page query",
        impressions: 30,
        volume: null,
        page: { path: "/p1", title: "P1" },
      },
    ]);
    expect(result.jobMap.verdicts.find((verdict) => verdict.query === "new page query")).toMatchObject({
      query: "new page query",
      verdict: "demand",
      job: "new-page-job",
    });
    expect(result.jobMap.verdicts.some((verdict) => verdict.query === "other page query")).toBe(false);
    expect(result.noJobRevision?.verdictRefresh).toMatchObject({
      queries: ["new page query"],
      changes: [{
        query: "new page query",
        before: { verdict: "context", job: null },
        after: { verdict: "demand", job: "new-page-job" },
      }],
      rejected: [],
      error: null,
    });
    expect(result.noJobRevision?.verdictRefresh.verdictCall).toMatchObject({ calls: 1 });
  });

  it("persists retirements from the no_job revision with the saved job map", async () => {
    const current = jobMapWith([
      parsedJob({ slug: "buy-a", segments: ["families"] }),
      parsedJob({ slug: "brand", kind: "brand", segments: ["families"] }),
      parsedJob({ slug: "obsolete", segments: ["families"] }),
    ]);
    current.retirements = [{
      slug: "ancient",
      successor: "obsolete",
      retiredAt: "2026-11-01T08:00:00.000Z",
      reason: "Earlier merge.",
    }];
    mocks.chatJson.mockResolvedValueOnce({
      jobs: [rawJob({ slug: "buy-a", segments: ["families"] })],
      retirements: [{ slug: "obsolete", successor: "buy-a", reason: "Merged by the revision." }],
    });
    const result = await reviseJobMapForNoJobPages({
      proposal: proposalInput(),
      jobMap: current,
      pages: [{ path: "/p1", title: "P1", h1: "P1 H1", description: "P1 description" }],
      now: new Date("2026-12-24T10:00:00.000Z"),
    });
    expect(result.jobMap?.jobs.map((job) => job.slug).sort()).toEqual(["brand", "buy-a"]);
    expect(result.jobMap?.retirements).toEqual(expect.arrayContaining([
      {
        slug: "ancient",
        successor: "obsolete",
        retiredAt: "2026-11-01T08:00:00.000Z",
        reason: "Earlier merge.",
      },
      {
        slug: "obsolete",
        successor: "buy-a",
        retiredAt: "2026-12-24T10:00:00.000Z",
        reason: "Merged by the revision.",
      },
    ]));
    expect(resolveCurrentJobSlug(result.jobMap, "ancient")).toBe("buy-a");
  });

  it("re-proposes a no_job revision once when it still fails the story checks", async () => {
    const current = jobMapWith([
      parsedJob({ slug: "buy-a", segments: ["families"] }),
    ]);
    mocks.chatJson
      .mockResolvedValueOnce({
        jobs: [rawJob({ slug: "new-page-job", segments: ["families"], page: "/p1" })],
      })
      .mockResolvedValueOnce({
        jobs: [
          rawJob({ slug: "new-page-job", segments: ["families"], page: "/p1" }),
          rawJob({ slug: "brand", kind: "brand", segments: ["families"] }),
        ],
      });
    const input = proposalInput();
    const result = await reviseJobMapForNoJobPages({
      proposal: input,
      jobMap: current,
      pages: [{ path: "/p1", title: "P1", h1: "P1 H1", description: "P1 description" }],
    });
    expect(new Set(result.jobMap?.jobs.map((job) => job.slug))).toEqual(new Set(["buy-a", "brand", "new-page-job"]));
    expect(result.revisionCall).toMatchObject({
      calls: 2,
      reproposed: true,
      reproposalReason: { rejectedJobs: 0, jobIssues: 1 },
      followUps: [
        { kind: "revision", jobsBefore: 1, jobsReturned: 1, jobsAfter: 2 },
        { kind: "revision-reproposal", jobsBefore: 2, jobsReturned: 2, jobsAfter: 3 },
      ],
    });
    expect(result.issues).toEqual([]);
  });

  it("restores a carried job the first proposal and correction both left out", async () => {
    const previous = jobMapWith([parsedJob({ slug: "carried-job", segments: ["families"] })]);
    previous.verdicts = [
      {
        query: "carried query",
        verdict: "demand",
        job: "carried-job",
        reason: "Still owns carried demand.",
        judgedAt: "2026-12-20T10:00:00.000Z",
      },
    ];
    mocks.chatJson.mockImplementation(async (input: { system: string }) => {
      if (input.system.startsWith("You receive the jobs")) return { verdicts: [] };
      // First map call omits both the brand job and the carried job; the
      // correction returns only the brand job.
      if (mocks.chatJson.mock.calls.length === 1) {
        return { jobs: [rawJob({ slug: "buy-a", segments: ["families"], page: "/p1" })] };
      }
      return { jobs: [rawJob({ slug: "brand", kind: "brand", segments: ["families"] })] };
    });
    const input = proposalInput();
    input.queries = [
      { query: "carried query", impressions: 0, volume: null },
      ...Array.from({ length: 250 }, (_, index) => ({ query: `query ${index}`, impressions: 0, volume: null })),
    ];
    input.previous = previous;
    const result = await proposeJobMap(input);
    expect(result.jobMap?.jobs.map((job) => job.slug).sort()).toEqual(["brand", "buy-a", "carried-job"]);
    expect(result.jobIssues).toEqual([]);
    expect(firstPassAsOneCall(result.jobMapCall)?.followUps).toEqual([
      {
        kind: "reproposal",
        jobsBefore: 1,
        jobsReturned: 1,
        jobsAfter: 3,
        carriedJobsReturned: [],
        carriedJobsRestored: ["carried-job"],
      },
    ]);
    const correctionCall = mocks.chatJson.mock.calls[1]?.[0] as { user: string };
    expect(correctionCall.user).toContain("return this job with its segments decided");
    expect(correctionCall.user).not.toContain("explain why that demand is no longer served");
  });

  it("fails when a missing carried job's stored definition has no decided segments", async () => {
    const legacyRaw = { ...parsedJob({ slug: "carried-job", segments: ["families"] }), reason: "Legacy reason." };
    delete (legacyRaw as Record<string, unknown>).segments;
    const stored = jobMapWith([]);
    stored.jobs = [legacyRaw as never];
    stored.verdicts = [{
      query: "carried query",
      verdict: "demand",
      job: "carried-job",
      reason: "Still owns carried demand.",
      judgedAt: "2026-12-20T10:00:00.000Z",
    }];
    const previous = await loadJobMap({
      siteProfile: {
        findUnique: async () => ({ constraints: { jobMap: stored } }),
      },
    } as never, "site-1");
    expect(previous?.jobs[0]?.segments).toEqual([]);
    mocks.chatJson.mockImplementation(async (input: { system: string }) => {
      if (input.system.startsWith("You receive the jobs")) return { verdicts: [] };
      if (mocks.chatJson.mock.calls.length === 1) {
        return { jobs: [rawJob({ slug: "buy-a", segments: ["families"], page: "/p1" })] };
      }
      return { jobs: [rawJob({ slug: "brand", kind: "brand", segments: ["families"] })] };
    });
    const input = proposalInput();
    input.queries = [
      { query: "carried query", impressions: 0, volume: null },
      ...Array.from({ length: 250 }, (_, index) => ({ query: `query ${index}`, impressions: 0, volume: null })),
    ];
    input.previous = previous;
    const result = await proposeJobMap(input);
    expect(result.jobMap).toBeNull();
    expect(result.error).toMatch(/carried-job/);
    expect(firstPassAsOneCall(result.jobMapCall)?.followUps).toEqual([
      {
        kind: "reproposal",
        jobsBefore: 1,
        jobsReturned: 1,
        jobsAfter: 2,
        carriedJobsReturned: [],
        carriedJobsRestored: [],
      },
    ]);
  });

  it("drops a listing page claim from a re-proposed job and reports the warning", async () => {
    mocks.chatJson.mockImplementation(async (call: { system: string; user: string }) => {
      if (call.system.startsWith("You receive the jobs")) {
        const user = JSON.parse(call.user) as { queries: Array<{ query: string }> };
        return {
          verdicts: user.queries.map((query) => ({
            query: query.query,
            verdict: "context",
            job: null,
            reason: "The query names the market.",
          })),
        };
      }
      if (call.system.startsWith("You map search demand")) {
        if (mocks.chatJson.mock.calls.length === 1) {
          return {
            jobs: [rawJob({ slug: "buy-a", segments: ["families"], page: "/p2" })],
            pageTypeRules: [{ type: "listing", pattern: "/p1" }],
          };
        }
        return {
          jobs: [rawJob({ slug: "brand", kind: "brand", segments: ["families"], page: "/p1" })],
        };
      }
      throw new Error(`unexpected prompt: ${call.system.slice(0, 40)}`);
    });
    const input = proposalInput();
    input.queries = [{ query: "buy a", impressions: 10, volume: null }];
    const result = await proposeJobMap(input);
    expect(result.jobMap).not.toBeNull();
    expect(result.jobMap?.jobs.find((job) => job.slug === "brand")?.page).toBeNull();
    expect(firstPassAsOneCall(result.jobMapCall)).toMatchObject({ calls: 2, reproposed: true });
    expect(result.jobIssues).toContainEqual({
      title: "job brand",
      reason: "page /p1 is a listing page; a listing page is never a job's page, so the page claim was dropped",
    });
  });

  it("drops a restored carried job's listing page claim and reports the warning", async () => {
    const previous = jobMapWith([parsedJob({ slug: "carried-job", segments: ["families"], page: "/p1" })]);
    previous.verdicts = [{
      query: "carried query",
      verdict: "demand",
      job: "carried-job",
      reason: "Still owns carried demand.",
      judgedAt: "2026-12-20T10:00:00.000Z",
    }];
    mocks.chatJson.mockImplementation(async (call: { system: string }) => {
      if (call.system.startsWith("You receive the jobs")) return { verdicts: [] };
      if (call.system.startsWith("You map search demand")) {
        if (mocks.chatJson.mock.calls.length === 1) {
          return {
            jobs: [rawJob({ slug: "buy-a", segments: ["families"], page: "/p2" })],
            pageTypeRules: [{ type: "listing", pattern: "/p1" }],
          };
        }
        return { jobs: [rawJob({ slug: "brand", kind: "brand", segments: ["families"], page: "/p2" })] };
      }
      throw new Error(`unexpected prompt: ${call.system.slice(0, 40)}`);
    });
    const input = proposalInput();
    input.queries = [
      { query: "carried query", impressions: 0, volume: null },
      ...Array.from({ length: 250 }, (_, index) => ({ query: `query ${index}`, impressions: 0, volume: null })),
    ];
    input.previous = previous;
    const result = await proposeJobMap(input);
    expect(result.jobMap?.jobs.find((job) => job.slug === "carried-job")?.page).toBeNull();
    expect(firstPassAsOneCall(result.jobMapCall)?.followUps).toEqual([
      {
        kind: "reproposal",
        jobsBefore: 1,
        jobsReturned: 1,
        jobsAfter: 3,
        carriedJobsReturned: [],
        carriedJobsRestored: ["carried-job"],
      },
    ]);
    expect(result.jobIssues).toContainEqual({
      title: "job carried-job",
      reason: "page /p1 is a listing page; a listing page is never a job's page, so the page claim was dropped",
    });
  });

  it("keeps a first-pass dropped config row in rejected after a re-proposal", async () => {
    mocks.chatJson.mockImplementation(async (call: { system: string; user: string }) => {
      if (call.system.startsWith("You receive the jobs")) {
        const user = JSON.parse(call.user) as { queries: Array<{ query: string }> };
        return {
          verdicts: user.queries.map((query) => ({
            query: query.query,
            verdict: "context",
            job: null,
            reason: "The query names the market.",
          })),
        };
      }
      if (call.system.startsWith("You map search demand")) {
        if (mocks.chatJson.mock.calls.length === 1) {
          return {
            jobs: [rawJob({ slug: "buy-a", segments: ["families"], page: "/p2" })],
            pageTypeRules: [
              { type: "product", pattern: "/p2" },
              { type: "invented", pattern: "/bad" },
            ],
          };
        }
        return { jobs: [rawJob({ slug: "brand", kind: "brand", segments: ["families"], page: null })] };
      }
      throw new Error(`unexpected prompt: ${call.system.slice(0, 40)}`);
    });
    const input = proposalInput();
    input.queries = [{ query: "buy a", impressions: 10, volume: null }];
    const result = await proposeJobMap(input);
    expect(firstPassAsOneCall(result.jobMapCall)).toMatchObject({ calls: 2, reproposed: true });
    expect(result.rejected).toContainEqual({
      title: 'pageTypeRule type="invented" pattern="/bad"',
      reason: "page type rule needs a known type and a valid URL path",
    });
    expect(result.jobMap?.pageTypeRules).toEqual([{ type: "product", pattern: "/p2" }]);
  });

  it("does not re-propose when only config rows were rejected", async () => {
    mocks.chatJson.mockImplementation(async (call: { system: string; user: string }) => {
      if (call.system.startsWith("You receive the jobs")) {
        const user = JSON.parse(call.user) as { queries: Array<{ query: string }> };
        return {
          verdicts: user.queries.map((query) => ({
            query: query.query,
            verdict: "context",
            job: null,
            reason: "The query names the market.",
          })),
        };
      }
      if (call.system.startsWith("You map search demand")) {
        return {
          jobs: [
            rawJob({ slug: "buy-a", segments: ["families"], page: "/p2" }),
            rawJob({ slug: "brand", kind: "brand", segments: ["families"], page: null }),
          ],
          pageTypeRules: [
            { type: "product", pattern: "/p2" },
            { type: "invented", pattern: "/bad" },
          ],
        };
      }
      throw new Error(`unexpected prompt: ${call.system.slice(0, 40)}`);
    });
    const input = proposalInput();
    input.queries = [{ query: "buy a", impressions: 10, volume: null }];
    const result = await proposeJobMap(input);
    expect(firstPassAsOneCall(result.jobMapCall)).toMatchObject({ calls: 1, reproposed: false, followUps: [] });
    expect(result.rejected).toContainEqual({
      title: 'pageTypeRule type="invented" pattern="/bad"',
      reason: "page type rule needs a known type and a valid URL path",
    });
  });

  it("sweeps a stored job's listing page claim on the settled map", async () => {
    const stored = jobMapWith([parsedJob({ slug: "stored-job", segments: ["families"], page: "/blog" })]);
    stored.pageTypeRules = [{ type: "listing", pattern: "/blog" }];
    const result = await settleStoryMapJobs({
      proposalInput: proposalInput(),
      jobMap: stored,
      pages: [],
      previousPageJobs: [],
    });
    expect(result.jobMap.jobs[0]?.page).toBeNull();
    expect(result.jobIssues).toContainEqual({
      title: "job stored-job",
      reason: "page /blog is a listing page; a listing page is never a job's page, so the page claim was dropped",
    });
  });

  it("retires a stored format job on a site whose offers include Blog, re-judges its verdicts and keeps /blog utility", async () => {
    const retiredJob: Job = {
      ...parsedJob({ slug: "blog-artisanat", segments: [], page: "/blog" }),
      statement: "I want to read the blog",
      topic: {
        ...parsedJob({ slug: "blog-artisanat", segments: [], page: "/blog" }).topic,
        name: "Blog artisanat",
        offerKey: "Blog",
      },
      reason: "Stored format job.",
    };
    const previous = jobMapWith([retiredJob]);
    previous.verdicts = [{
      query: "retired query",
      verdict: "demand",
      job: "blog-artisanat",
      reason: "Owned by the retired format job.",
      judgedAt: "2026-12-20T10:00:00.000Z",
    }];
    const input = proposalInput();
    input.offers = [
      { offer: "Catalog", scope: "international" },
      { offer: "Blog", scope: "international" },
    ];
    input.queries = [
      { query: "retired query", impressions: 0, volume: 0 },
      ...Array.from({ length: 250 }, (_, index) => ({
        query: `other query ${index}`,
        impressions: 0,
        volume: 1000 + index,
      })),
    ];
    input.previous = previous;
    let jobMapUser: string | null = null;
    const verdictQueries: string[] = [];
    mocks.chatJson.mockImplementation(async (call: { system: string; user: string }) => {
      if (call.system.startsWith("You map search demand")) {
        jobMapUser = call.user;
        return {
          jobs: [
            rawJob({ slug: "buy-a", segments: ["families"], page: "/p1", queries: ["retired query"] }),
            rawJob({ slug: "brand", kind: "brand", segments: ["families"] }),
          ],
          pageTypeRules: [{ type: "blog", pattern: "/post/*" }],
        };
      }
      if (call.system.startsWith("You receive the jobs")) {
        const user = JSON.parse(call.user) as { queries: Array<{ query: string }> };
        verdictQueries.push(...user.queries.map((query) => query.query));
        return {
          verdicts: user.queries.map((query) => ({
            query: query.query,
            verdict: query.query === "retired query" ? "demand" : "context",
            job: query.query === "retired query" ? "buy-a" : null,
            reason: "Judged against current jobs.",
          })),
        };
      }
      if (call.system.startsWith("You match each supplied indexable page")) {
        return {
          pageJobs: [{ path: "/blog", job: null, reason: "utility", note: "A blog index lists articles." }],
        };
      }
      throw new Error(`unexpected prompt: ${call.system.slice(0, 40)}`);
    });

    const result = await proposeJobMap(input);
    expect(result.retiredJobs).toEqual([{ slug: "blog-artisanat", queries: ["retired query"] }]);
    expect(JSON.parse(jobMapUser ?? "{}").previous.jobs.some((job: { slug: string }) => job.slug === "blog-artisanat")).toBe(false);
    expect(verdictQueries.filter((query) => query === "retired query")).toHaveLength(1);
    expect(result.jobMap).not.toBeNull();
    expect(result.jobMap?.verdicts.find((verdict) => verdict.query === "retired query")).toMatchObject({
      verdict: "demand",
      job: "buy-a",
    });
    expect(result.jobMap?.verdicts.some((verdict) => verdict.job === "blog-artisanat")).toBe(false);
    const jobs = result.jobMap?.jobs ?? [];
    const slugs = new Set(jobs.map((job) => job.slug));
    expect((result.jobMap?.verdicts ?? []).filter((verdict) => verdict.job && !slugs.has(verdict.job))).toEqual([]);
    expect(evaluateJobMapRefreshGate({ jobMap: result.jobMap, proposal: input })).toEqual({
      status: "saved",
      issues: [],
    });

    const pageJobs = await proposePageJobs({
      jobMap: result.jobMap!,
      pages: [{ url: "https://example.test/blog", path: "/blog", title: "Blog", h1: "Blog", description: "Article index." }],
      previous: [{ path: "/blog", title: "Blog", job: "blog-artisanat", reason: "Stored page job.", judgedAt: "2026-12-20T10:00:00.000Z" }],
    });
    expect(pageJobs.pageJobs).toMatchObject([{
      path: "/blog",
      job: null,
      reason: "utility",
      note: "A blog index lists articles.",
    }]);
    const [blog] = attributeStoryPages({
      jobMap: {
        ...result.jobMap!,
        pageTypeRules: [{ type: "blog", pattern: "/blog" }],
        pageJobs: pageJobs.pageJobs,
      },
      segmentKeys: ["families"],
      pages: [{ url: "https://example.test/blog", path: "/blog" }],
      traffic: [],
    });
    expect(blog).toMatchObject({
      path: "/blog",
      pageType: "blog",
      basis: "utility",
      status: "utility",
      segments: [],
    });
  });

  it("replaces a returned slug in place and keeps every omitted job", () => {
    const first = parsedJob({ slug: "buy-a", segments: ["families"] });
    const second = parsedJob({ slug: "buy-b", segments: ["families"] });
    const updated = { ...first, reason: "Revised reason." };
    const merged = mergeJobs([first, second], [updated]);
    expect(merged.map((job) => job.slug)).toEqual(["buy-a", "buy-b"]);
    expect(merged[0]?.reason).toBe("Revised reason.");
  });

  it("retires a carried job into its successor, moves its demand and never restores it", async () => {
    const oldJob = parsedJob({ slug: "old-job", segments: ["families"], page: "/p1" });
    oldJob.queries = ["carried query"];
    oldJob.reason = "Grounded in the carried demand.";
    const previous = jobMapWith([oldJob]);
    previous.retirements = [{
      slug: "ancient-job",
      successor: "old-job",
      retiredAt: "2026-11-01T08:00:00.000Z",
      reason: "Earlier merge.",
    }];
    previous.verdicts = [{
      query: "carried query",
      verdict: "demand",
      job: "old-job",
      reason: "Still owns carried demand.",
      judgedAt: "2026-12-20T10:00:00.000Z",
    }];
    mocks.chatJson.mockImplementation(async (call: { system: string; user: string }) => {
      if (call.system.startsWith("You receive the jobs")) {
        const user = JSON.parse(call.user) as { queries: Array<{ query: string }> };
        return {
          verdicts: user.queries.map((query) => ({
            query: query.query,
            verdict: "context",
            job: null,
            reason: "The query names the market.",
          })),
        };
      }
      if (call.system.startsWith("You map search demand")) {
        if (mocks.chatJson.mock.calls.length === 1) {
          return {
            jobs: [rawJob({ slug: "successor", segments: ["families"], page: "/p2" })],
            pageTypeRules: [
              { type: "product", pattern: "/p1" },
              { type: "product", pattern: "/p2" },
            ],
          };
        }
        return {
          jobs: [rawJob({ slug: "brand", kind: "brand", segments: ["families"], page: null })],
          retirements: [{ slug: "old-job", successor: "successor", reason: "Same need, regrouped." }],
        };
      }
      throw new Error(`unexpected prompt: ${call.system.slice(0, 40)}`);
    });
    const input = proposalInput();
    input.previous = previous;
    input.queries = [
      { query: "carried query", impressions: 0, volume: null },
      ...Array.from({ length: 250 }, (_, index) => ({
        query: `other query ${index}`,
        impressions: 0,
        volume: 1000 + index,
      })),
    ];
    const result = await proposeJobMap(input);
    expect(result.jobMap?.jobs.map((job) => job.slug)).toEqual(["successor", "brand"]);
    expect(result.jobMap?.jobs.find((job) => job.slug === "old-job")).toBeUndefined();
    expect(result.jobMap?.jobs.find((job) => job.slug === "successor")?.queries).toContain("carried query");
    expect(result.jobMap?.verdicts.find((verdict) => verdict.query === "carried query")).toMatchObject({
      query: "carried query",
      verdict: "demand",
      job: "successor",
    });
    expect(result.jobMap?.verdicts.some((verdict) => verdict.job === "old-job")).toBe(false);
    expect(firstPassAsOneCall(result.jobMapCall)).toMatchObject({
      calls: 2,
      reproposed: true,
      reproposalReason: {
        missingCarriedJobs: ["old-job"],
      },
    });
    expect(firstPassAsOneCall(result.jobMapCall)?.followUps[0]).toMatchObject({
      carriedJobsReturned: [],
      carriedJobsRestored: [],
    });
    expect(result.retirements).toEqual([{
      slug: "old-job",
      successor: "successor",
      queries: ["carried query"],
      verdicts: ["carried query"],
      reason: "Same need, regrouped.",
    }]);
    expect(result.jobMap?.retirements).toEqual(expect.arrayContaining([
      {
        slug: "ancient-job",
        successor: "old-job",
        retiredAt: "2026-11-01T08:00:00.000Z",
        reason: "Earlier merge.",
      },
      expect.objectContaining({
        slug: "old-job",
        successor: "successor",
        retiredAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        reason: "Same need, regrouped.",
      }),
    ]));
    expect(resolveCurrentJobSlug(result.jobMap, "ancient-job")).toBe("successor");
    expect(evaluateJobMapRefreshGate({
      jobMap: result.jobMap,
      proposal: input,
      retirements: result.retirements,
    })).toEqual({ status: "saved", issues: [] });
  });

  it("re-proposes when two non-brand jobs name one page and accepts the correction", async () => {
    mocks.chatJson.mockImplementation(async (call: { system: string; user: string }) => {
      if (call.system.startsWith("You receive the jobs")) {
        const user = JSON.parse(call.user) as { queries: Array<{ query: string }> };
        return {
          verdicts: user.queries.map((query) => ({
            query: query.query,
            verdict: "demand",
            job: "buy-a",
            reason: "The catalog page sells it.",
          })),
        };
      }
      if (call.system.startsWith("You map search demand")) {
        if (mocks.chatJson.mock.calls.length === 1) {
          return {
            jobs: [
              rawJob({ slug: "buy-a", segments: ["families"], page: "/p1", queries: ["buy a"] }),
              rawJob({ slug: "buy-b", segments: ["families"], page: "/p1" }),
              rawJob({ slug: "brand", kind: "brand", segments: ["families"], page: null }),
            ],
            pageTypeRules: [
              { type: "product", pattern: "/p1" },
              { type: "product", pattern: "/p2" },
            ],
          };
        }
        return {
          jobs: [rawJob({ slug: "buy-b", segments: ["families"], page: null })],
        };
      }
      throw new Error(`unexpected prompt: ${call.system.slice(0, 40)}`);
    });
    const input = proposalInput();
    input.queries = [{ query: "buy a", impressions: 10, volume: null }];
    const result = await proposeJobMap(input);
    expect(firstPassAsOneCall(result.jobMapCall)).toMatchObject({
      calls: 2,
      reproposed: true,
      reproposalReason: { rejectedJobs: 0, missingCarriedJobs: [], jobIssues: 1 },
    });
    expect(result.jobMap?.jobs.find((job) => job.slug === "buy-a")?.page).toBe("/p1");
    expect(result.jobMap?.jobs.find((job) => job.slug === "buy-b")?.page).toBeNull();
    expect(result.jobIssues).toEqual([]);
    expect(evaluateJobMapRefreshGate({ jobMap: result.jobMap, proposal: input })).toEqual({
      status: "saved",
      issues: [],
    });
  });

  it("settles a page still named by two non-brand jobs after the correction without another call", async () => {
    mocks.chatJson.mockImplementation(async (call: { system: string; user: string }) => {
      if (call.system.startsWith("You receive the jobs")) {
        const user = JSON.parse(call.user) as { queries: Array<{ query: string }> };
        return {
          verdicts: user.queries.map((query) => ({
            query: query.query,
            verdict: "demand",
            job: "buy-a",
            reason: "The catalog page sells it.",
          })),
        };
      }
      if (call.system.startsWith("You map search demand")) {
        if (mocks.chatJson.mock.calls.length === 1) {
          return {
            jobs: [
              rawJob({ slug: "buy-a", segments: ["families"], page: "/p1", queries: ["buy a"] }),
              rawJob({ slug: "buy-b", segments: ["families"], page: "/p1" }),
              rawJob({ slug: "brand", kind: "brand", segments: ["families"], page: null }),
            ],
            pageTypeRules: [
              { type: "product", pattern: "/p1" },
              { type: "product", pattern: "/p2" },
            ],
          };
        }
        return {
          jobs: [],
        };
      }
      throw new Error(`unexpected prompt: ${call.system.slice(0, 40)}`);
    });
    const input = proposalInput();
    input.queries = [{ query: "buy a", impressions: 10, volume: null }];
    const result = await proposeJobMap(input);
    expect(firstPassAsOneCall(result.jobMapCall)).toMatchObject({ calls: 2, reproposed: true });
    expect(result.jobMap?.jobs.find((job) => job.slug === "buy-a")?.page).toBe("/p1");
    expect(result.jobMap?.jobs.find((job) => job.slug === "buy-b")?.page).toBeNull();
    expect(result.jobMap?.jobs.find((job) => job.slug === "buy-b")?.queries).toEqual([]);
    expect(result.jobIssues).toContainEqual({
      title: "page /p1",
      reason: "page /p1 was named by jobs buy-a, buy-b; kept the page on job buy-a and dropped the page claim from job buy-b",
    });
    expect(result.jobIssues.some((issue) => /more than one job/.test(issue.reason))).toBe(false);
    expect(evaluateJobMapRefreshGate({ jobMap: result.jobMap, proposal: input })).toEqual({
      status: "saved",
      issues: [],
    });
  });

  it("reports a verdict that points at a job missing from the final map", () => {
    const jobs = [parsedJob({ slug: "buy-a", segments: ["families"] })];
    const issues = wholeMapJobIssues(jobs, [{ key: "families" }], {
      verdicts: [{ query: "orphan query", verdict: "demand", job: "gone-job", reason: "" }],
    });
    expect(issues).toContainEqual({
      title: "verdict orphan query",
      reason: 'verdict points at job "gone-job" missing from the job map',
    });
  });
});

describe("verdict batches", () => {
  const jobMap = () =>
    jobMapWith([
      parsedJob({ slug: "buy-a", segments: ["families"], page: "/p1" }),
      parsedJob({ slug: "buy-b", segments: ["families"], page: "/p2" }),
    ]);
  const queries = [
    { query: "buy a", impressions: 20, volume: 100 },
    { query: "buy b", impressions: 10, volume: 50 },
  ];
  const outputLimit = "The model returned an empty response at its output limit";

  it("sends a batch whose call failed once more as two halves instead of refusing the map", async () => {
    mocks.chatJson
      .mockRejectedValueOnce(new Error(outputLimit))
      .mockResolvedValueOnce({ verdicts: [{ query: "buy a", verdict: "demand", job: "buy-a", reason: "Buys a." }] })
      .mockResolvedValueOnce({ verdicts: [{ query: "buy b", verdict: "demand", job: "buy-b", reason: "Buys b." }] });
    const result = await refreshVerdictsForJobMap({ proposal: proposalInput(), jobMap: jobMap(), queries });
    const sent = mocks.chatJson.mock.calls.map(([arg]) =>
      (JSON.parse(arg.user).queries as Array<{ query: string }>).map((row) => row.query)
    );
    expect(sent).toEqual([["buy a", "buy b"], ["buy a"], ["buy b"]]);
    expect(result.error).toBeNull();
    expect(result.verdictCall).toMatchObject({ calls: 3, retriedBatches: 1 });
    expect(result.verdicts.map((row) => [row.query, row.job])).toEqual([
      ["buy a", "buy-a"],
      ["buy b", "buy-b"],
    ]);
  });

  it("keeps the judged half and reports the error when a half fails again", async () => {
    mocks.chatJson
      .mockRejectedValueOnce(new Error(outputLimit))
      .mockResolvedValueOnce({ verdicts: [{ query: "buy a", verdict: "demand", job: "buy-a", reason: "Buys a." }] })
      .mockRejectedValueOnce(new Error(outputLimit));
    const result = await refreshVerdictsForJobMap({ proposal: proposalInput(), jobMap: jobMap(), queries });
    expect(result.error).toBe(outputLimit);
    expect(result.verdictCall).toMatchObject({ calls: 3, retriedBatches: 1 });
    expect(result.verdicts.map((row) => row.query)).toEqual(["buy a"]);
  });
});

describe("category and service pages folded into a broader job", () => {
  function foldMap(): JobMap {
    const map = jobMapWith([
      parsedJob({ slug: "buy-town", segments: ["families"], page: "/town-homes" }),
      parsedJob({ slug: "brand", kind: "brand", segments: ["families"], page: "/" }),
    ]);
    map.pageTypeRules = [
      { type: "category", pattern: "/town-*" },
      { type: "category", pattern: "/es/town-*" },
      { type: "category", pattern: "/shop" },
      { type: "blog", pattern: "/post/*" },
    ];
    return map;
  }
  const verdict = (path: string, job: string | null) => ({ path, title: path, job, reason: "judged", judgedAt: "2026-12-24T00:00:00.000Z" });

  it("finds a category page judged to a job whose own page is another page, never a translation, brand or blog page", () => {
    const folded = foldedOwnPages(foldMap(), [
      verdict("/town-penthouses", "buy-town"),
      verdict("/es/town-homes", "buy-town"),
      verdict("/es/town-penthouses", "buy-town"),
      verdict("/shop", "brand"),
      verdict("/post/town-guide", "buy-town"),
      verdict("/town-homes", "buy-town"),
      verdict("/town-other", null),
    ]);
    expect(folded.map((entry) => entry.path)).toEqual(["/town-penthouses", "/es/town-penthouses"]);
  });

  it("sends a folded page to the revision and keeps its job when the revision adds none", async () => {
    const map = foldMap();
    mocks.chatJson.mockImplementation(async (input: { system: string; user: string }) => {
      if (input.system.startsWith("You match each supplied indexable page")) {
        const user = JSON.parse(input.user) as { pages: Array<{ path: string }> };
        if (user.pages.length > 1) {
          return { pageJobs: [{ path: "/town-penthouses", job: "buy-town", reason: "Lists town homes." }, { path: "/post/a", job: null, reason: "utility", note: "Index." }] };
        }
        throw new Error("re-judge unavailable");
      }
      if (input.system.startsWith("You map search demand")) {
        const user = JSON.parse(input.user) as { pagesWithoutJob: Array<{ path: string; foldedInto?: string }> };
        expect(user.pagesWithoutJob).toEqual([expect.objectContaining({ path: "/town-penthouses", foldedInto: "buy-town" })]);
        return { summary: "No new job.", jobs: [] };
      }
      throw new Error(`unexpected prompt: ${input.system.slice(0, 40)}`);
    });
    const input = proposalInput();
    const result = await settleStoryMapJobs({
      proposalInput: input,
      jobMap: map,
      pages: [
        { url: "https://example.test/town-penthouses", path: "/town-penthouses", title: "Town penthouses" },
        { url: "https://example.test/post/a", path: "/post/a", title: "Post" },
      ],
      previousPageJobs: [],
      now: new Date("2026-12-23T10:00:00.000Z"),
    });
    expect(result.noJobRevision?.pages.map((page) => page.path)).toEqual(["/town-penthouses"]);
    expect(result.noJobRevision?.stillNoJob).toBe(0);
    expect(result.jobMap.pageJobs.find((entry) => entry.path === "/town-penthouses")?.job).toBe("buy-town");
  });
});

