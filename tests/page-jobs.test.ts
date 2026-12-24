import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  chatJson: vi.fn(),
  contentWriterConfig: vi.fn(() => ({ model: "test-model" })),
}));

vi.mock("@/lib/ai/chat", () => ({ chatJson: mocks.chatJson }));
vi.mock("@/lib/ai-seo/writer", () => ({ contentWriterConfig: mocks.contentWriterConfig }));

import type { Job, JobMap, PageJobVerdict } from "@/lib/research/job-map";
import {
  PAGE_JOB_BATCH_SIZE,
  parsePageJobVerdicts,
  proposePageJobs,
  selectPageJobTranche,
  type PageJobTrancheEntry,
} from "@/lib/research/page-jobs";

function makeJob(slug: string, page: string | null, segments: string[] = ["families"]): Job {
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
    queries: [],
    page,
    segments,
    reason: "",
  };
}

function makeJobMap(jobs: Job[]): JobMap {
  return {
    version: 1,
    proposedBy: "ai",
    model: "test-model",
    generatedAt: "2026-12-23T10:00:00.000Z",
    jobs,
    verdicts: [],
    summary: null,
    pageTypeRules: [{ type: "action", pattern: "/contact" }],
    excludePaths: [],
    pageJobs: [],
    retirements: [],
    newsQueries: [],
    counts: { queries: 0, sent: 0, assigned: 0, unassigned: 0, deferred: 0, judged: 0, carried: 0 },
  };
}

function prior(path: string, title: string, job: string | null, reason = "matches"): PageJobVerdict {
  return { path, title, job, reason, judgedAt: "2026-12-01T00:00:00.000Z" };
}

function pages() {
  return [
    { url: "https://example.test/unchanged", path: "/unchanged", title: "Unchanged", h1: "Unchanged H1" },
    { url: "https://example.test/retitled", path: "/retitled", title: "New title", h1: "New H1" },
    { url: "https://example.test/retired", path: "/retired", title: "Retired", h1: "Retired H1" },
    { url: "https://example.test/owned", path: "/owned", title: "Owned by a job", h1: "Owned H1" },
    { url: "https://example.test/privacy", path: "/privacy", title: "Privacy", h1: "Privacy H1" },
    { url: "https://example.test/new", path: "/new", title: "New page", h1: "New page H1" },
    { url: "https://example.test/contact", path: "/contact", title: "Contact", h1: "Contact H1" },
  ];
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("page-job carry-over", () => {
  it("keeps unchanged verdicts and re-judges retitled, retired-job and new pages, skipping a job's own page", () => {
    const jobMap = makeJobMap([makeJob("job-a", "/owned")]);
    const selection = selectPageJobTranche({
      jobMap,
      pages: pages(),
      previous: [
        prior("/unchanged", "Unchanged", "job-a"),
        prior("/retitled", "Old title", "job-a"),
        prior("/retired", "Retired", "retired-job"),
        prior("/owned", "Owned by a job", "job-a"),
        prior("/privacy", "Privacy", null, "utility"),
      ],
    });
    expect(selection.carried.map((row) => row.path)).toEqual(["/unchanged", "/privacy"]);
    expect(selection.skippedJobPages).toBe(1);
    expect(selection.deferred).toBe(0);
    expect(selection.tranche.map((row) => row.path)).toEqual(["/retitled", "/retired", "/new", "/contact"]);
    expect(selection.tranche.find((row) => row.path === "/contact")?.pageType).toBe("action");
  });

  it("never sends listing pages to the page-job call or carries their prior verdicts", () => {
    const jobMap = {
      ...makeJobMap([makeJob("job-a", null)]),
      pageTypeRules: [
        { type: "action" as const, pattern: "/contact" },
        { type: "listing" as const, pattern: "/blog" },
        { type: "blog" as const, pattern: "/post/*" },
      ],
    };
    const selection = selectPageJobTranche({
      jobMap,
      pages: [
        { url: "https://example.test/blog", path: "/blog", title: "Blog", h1: "Blog" },
        { url: "https://example.test/blog/archive", path: "/blog/archive", title: "Archive", h1: "Archive" },
        { url: "https://example.test/post/a", path: "/post/a", title: "A", h1: "A" },
      ],
      previous: [
        prior("/blog", "Blog", "job-a"),
        prior("/post/a", "A", "job-a"),
      ],
    });
    expect(selection.skippedListingPages).toBe(1);
    expect(selection.tranche.map((row) => row.path)).toEqual(["/blog/archive"]);
    expect(selection.carried.map((row) => row.path)).toEqual(["/post/a"]);
    expect(selection.tranche.find((row) => row.path === "/blog/archive")?.pageType).toBe("other");
  });

  it("caps the tranche and reports deferred pages instead of dropping them silently", () => {
    const jobMap = makeJobMap([makeJob("job-a", null)]);
    const selection = selectPageJobTranche({
      jobMap,
      pages: [
        { url: "https://example.test/a", path: "/a", title: "A" },
        { url: "https://example.test/b", path: "/b", title: "B" },
        { url: "https://example.test/c", path: "/c", title: "C" },
      ],
      previous: [],
      limit: 2,
    });
    expect(selection.tranche.map((row) => row.path)).toEqual(["/a", "/b"]);
    expect(selection.deferred).toBe(1);
  });

  it("re-judges the pages of a job that handed a page to a new job and carries the rest", () => {
    const previousJobs = [makeJob("buy-town", "/town"), makeJob("guide", "/guide")];
    const jobMap = makeJobMap([...previousJobs, makeJob("buy-town-condo", "/town-condos")]);
    const sitePages = ["/town", "/guide", "/town-condos", "/es/town-condos", "/listing-1", "/article"].map((path) => ({
      url: `https://example.test${path}`,
      path,
      title: path,
    }));
    const previous = [
      prior("/town-condos", "/town-condos", "buy-town"),
      prior("/es/town-condos", "/es/town-condos", "buy-town"),
      prior("/listing-1", "/listing-1", "buy-town"),
      prior("/article", "/article", "guide"),
    ];

    const selection = selectPageJobTranche({ jobMap, pages: sitePages, previous, previousJobs });
    expect(selection.splitJobs).toEqual(["buy-town"]);
    expect(selection.rejudgedSplit).toBe(2);
    expect(selection.tranche.map((row) => row.path)).toEqual(["/es/town-condos", "/listing-1"]);
    expect(selection.carried.map((row) => row.path)).toEqual(["/article"]);
    expect(selection.skippedJobPages).toBe(3);

    // Without the previous jobs nothing counts as split: every verdict is carried.
    const unaware = selectPageJobTranche({ jobMap, pages: sitePages, previous });
    expect(unaware.splitJobs).toEqual([]);
    expect(unaware.carried.map((row) => row.path)).toEqual(["/es/town-condos", "/listing-1", "/article"]);

    // A job that existed before and keeps its pages splits nothing.
    const stable = selectPageJobTranche({ jobMap: makeJobMap(previousJobs), pages: sitePages, previous, previousJobs });
    expect(stable.splitJobs).toEqual([]);
    expect(stable.tranche).toEqual([]);
  });
});

describe("page-job contract", () => {
  const tranche: PageJobTrancheEntry[] = [
    { path: "/a", title: "A", h1: "A", description: "", pageType: "product" },
    { path: "/b", title: "B", h1: "B", description: "", pageType: "other" },
  ];
  const jobSlugs = new Set(["job-a"]);

  it("accepts one known slug or null with utility/no_job for every tranche page", () => {
    const parsed = parsePageJobVerdicts(
      {
        pageJobs: [
          { path: "/a", job: "job-a", reason: "Sells the catalog item." },
          { path: "/b", job: null, reason: "utility", note: "A privacy policy page." },
        ],
      },
      tranche,
      jobSlugs,
      "2026-12-23T10:00:00.000Z"
    );
    expect(parsed.issues).toEqual([]);
    expect(parsed.verdicts).toEqual([
      { path: "/a", title: "A", job: "job-a", reason: "Sells the catalog item.", judgedAt: "2026-12-23T10:00:00.000Z" },
      { path: "/b", title: "B", job: null, reason: "utility", note: "A privacy policy page.", judgedAt: "2026-12-23T10:00:00.000Z" },
    ]);
  });

  it("reports missing, duplicate, unexpected, unknown-job and bad-null-reason rows", () => {
    const parsed = parsePageJobVerdicts(
      {
        pageJobs: [
          { path: "/a", job: "unknown-job", reason: "No such job." },
          { path: "/a", job: "job-a", reason: "Duplicate." },
          { path: "/elsewhere", job: "job-a", reason: "Not in tranche." },
          { path: "/b", job: null, reason: "something else", note: "Not a label." },
        ],
      },
      tranche,
      jobSlugs,
      "2026-12-23T10:00:00.000Z"
    );
    expect(parsed.invalidVerdicts).toBe(2);
    expect(parsed.duplicatePages).toBe(1);
    expect(parsed.unexpectedPages).toBe(1);
    expect(parsed.missingPages).toEqual(["/a", "/b"]);
  });

  it("requires the note on a null job and carries a stored note window", () => {
    const missingNote = parsePageJobVerdicts(
      {
        pageJobs: [
          { path: "/a", job: "job-a", reason: "Sells the item." },
          { path: "/b", job: null, reason: "no_job" },
        ],
      },
      tranche,
      jobSlugs,
      "2026-12-23T10:00:00.000Z"
    );
    expect(missingNote.issues).toContainEqual({
      title: "/b",
      reason: "a null job needs a note saying what kind of page it is or who searches it",
    });
    expect(missingNote.missingPages).toEqual(["/b"]);

    const carried = selectPageJobTranche({
      jobMap: makeJobMap([makeJob("job-a", null)]),
      pages: [{ url: "https://example.test/b", path: "/b", title: "B", h1: "B" }],
      previous: [{
        path: "/b",
        title: "B",
        job: null,
        reason: "no_job",
        note: "Searchers want a topic no supplied job covers.",
      }],
    });
    expect(carried.carried[0]).toMatchObject({
      path: "/b",
      job: null,
      reason: "no_job",
      note: "Searchers want a topic no supplied job covers.",
    });
  });
});

describe("page-job proposal", () => {
  it("re-proposes once with the recorded reason and stores the corrected verdicts", async () => {
    mocks.chatJson
      .mockResolvedValueOnce({
        pageJobs: [{ path: "/p1", job: "job-a", reason: "Answers the first job." }],
      })
      .mockResolvedValueOnce({
        pageJobs: [
          { path: "/p1", job: "job-a", reason: "Answers the first job." },
          { path: "/p2", job: null, reason: "no_job", note: "Searchers want a topic no supplied job covers." },
        ],
      });
    const jobMap = makeJobMap([makeJob("job-a", null)]);
    const result = await proposePageJobs({
      jobMap,
      pages: [
        { url: "https://example.test/p1", path: "/p1", title: "P1", h1: "P1" },
        { url: "https://example.test/p2", path: "/p2", title: "P2", h1: "P2" },
      ],
      previous: [prior("/carried", "Carried", "job-a")],
      now: new Date("2026-12-23T10:00:00.000Z"),
    });
    expect(mocks.chatJson).toHaveBeenCalledTimes(2);
    expect(result.pageJobsCall).toMatchObject({
      calls: 2,
      reproposed: true,
      reproposalReason: {
        missingPages: ["/p2"],
        unexpectedPages: 0,
        duplicatePages: 0,
        invalidVerdicts: 0,
      },
      trancheSize: 2,
    });
    expect(result.issues).toEqual([]);
    expect(result.pageJobs.map((row) => row.path).sort()).toEqual(["/p1", "/p2"]);
  });

  it("keeps a valid first-pass verdict when the correction omits that page", async () => {
    mocks.chatJson
      .mockResolvedValueOnce({
        pageJobs: [
          { path: "/p1", job: "job-a", reason: "Answers the first job." },
          { path: "/p2", job: "job-a", reason: "Answers the first job." },
          { path: "/elsewhere", job: "job-a", reason: "Hallucinated path." },
        ],
      })
      .mockResolvedValueOnce({
        pageJobs: [{ path: "/p1", job: "job-a", reason: "Answers the first job." }],
      });
    const jobMap = makeJobMap([makeJob("job-a", null)]);
    const result = await proposePageJobs({
      jobMap,
      pages: [
        { url: "https://example.test/p1", path: "/p1", title: "P1", h1: "P1" },
        { url: "https://example.test/p2", path: "/p2", title: "P2", h1: "P2" },
      ],
      previous: [],
      now: new Date("2026-12-23T10:00:00.000Z"),
    });
    expect(result.pageJobsCall).toMatchObject({
      calls: 2,
      reproposed: true,
      reproposalReason: { unexpectedPages: 1, missingPages: [] },
    });
    expect(result.issues).toEqual([]);
    expect(result.pageJobs.map((row) => row.path).sort()).toEqual(["/p1", "/p2"]);
  });

  it("judges the tranche in batches, one call per batch", async () => {
    mocks.chatJson.mockImplementation(async ({ user }: { user: string }) => ({
      pageJobs: (JSON.parse(user).pages as Array<{ path: string }>).map((page) => ({
        path: page.path,
        job: "job-a",
        reason: "Answers the first job.",
      })),
    }));
    const count = PAGE_JOB_BATCH_SIZE * 2 + 5;
    const result = await proposePageJobs({
      jobMap: makeJobMap([makeJob("job-a", null)]),
      pages: Array.from({ length: count }, (_, index) => ({
        url: `https://example.test/p${index}`,
        path: `/p${index}`,
        title: `P${index}`,
        h1: `P${index}`,
      })),
      previous: [],
      now: new Date("2026-12-23T10:00:00.000Z"),
    });
    const sent = mocks.chatJson.mock.calls.map(([arg]) => (JSON.parse(arg.user).pages as unknown[]).length);
    mocks.chatJson.mockReset();
    expect(sent).toEqual([PAGE_JOB_BATCH_SIZE, PAGE_JOB_BATCH_SIZE, 5]);
    expect(result.pageJobsCall).toMatchObject({ calls: 3, batches: 3, retriedBatches: 0, reproposed: false, trancheSize: count });
    expect(result.error).toBeNull();
    expect(result.issues).toEqual([]);
    expect(result.pageJobs).toHaveLength(count);
  });

  it("sends a batch whose call failed once more as two halves", async () => {
    mocks.chatJson
      .mockRejectedValueOnce(new Error("The model returned an empty response at its output limit"))
      .mockResolvedValueOnce({ pageJobs: [{ path: "/p1", job: "job-a", reason: "Answers the first job." }] })
      .mockResolvedValueOnce({ pageJobs: [{ path: "/p2", job: "job-a", reason: "Answers the first job." }] });
    const result = await proposePageJobs({
      jobMap: makeJobMap([makeJob("job-a", null)]),
      pages: [
        { url: "https://example.test/p1", path: "/p1", title: "P1", h1: "P1" },
        { url: "https://example.test/p2", path: "/p2", title: "P2", h1: "P2" },
      ],
      previous: [],
      now: new Date("2026-12-23T10:00:00.000Z"),
    });
    const sent = mocks.chatJson.mock.calls.map(([arg]) =>
      (JSON.parse(arg.user).pages as Array<{ path: string }>).map((page) => page.path)
    );
    expect(sent).toEqual([["/p1", "/p2"], ["/p1"], ["/p2"]]);
    expect(result.pageJobsCall).toMatchObject({ calls: 3, batches: 1, retriedBatches: 1 });
    expect(result.error).toBeNull();
    expect(result.issues).toEqual([]);
    expect(result.pageJobs.map((row) => row.path)).toEqual(["/p1", "/p2"]);
  });

  it("keeps the judged half and reports the error when a half fails again", async () => {
    mocks.chatJson
      .mockRejectedValueOnce(new Error("The model returned an empty response at its output limit"))
      .mockResolvedValueOnce({ pageJobs: [{ path: "/p1", job: "job-a", reason: "Answers the first job." }] })
      .mockRejectedValueOnce(new Error("The model returned an empty response at its output limit"));
    const result = await proposePageJobs({
      jobMap: makeJobMap([makeJob("job-a", null)]),
      pages: [
        { url: "https://example.test/p1", path: "/p1", title: "P1", h1: "P1" },
        { url: "https://example.test/p2", path: "/p2", title: "P2", h1: "P2" },
      ],
      previous: [],
      now: new Date("2026-12-23T10:00:00.000Z"),
    });
    expect(result.pageJobsCall).toMatchObject({ calls: 3, batches: 1, retriedBatches: 1 });
    expect(result.error).toBe("The model returned an empty response at its output limit");
    expect(result.issues).toEqual([
      { title: "pageJobs", reason: "The model returned an empty response at its output limit" },
    ]);
    expect(result.pageJobs.map((row) => row.path)).toEqual(["/p1"]);
  });
});
