import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  chatJson: vi.fn(),
  contentWriterConfig: vi.fn(() => ({ model: "test-model" })),
}));

vi.mock("@/lib/ai/chat", () => ({ chatJson: mocks.chatJson }));
vi.mock("@/lib/ai-seo/writer", () => ({ contentWriterConfig: mocks.contentWriterConfig }));

import {
  JOB_MAP_PAGE_BATCH_SIZE,
  partitionJobMapInventory,
  proposeJobMap,
  type Job,
  type JobMapInput,
} from "@/lib/research/job-map";

function page(index: number, path?: string) {
  const value = path ?? `/p${String(index).padStart(3, "0")}`;
  return {
    url: `https://example.test${value}`,
    path: value,
    title: `Page ${index}`,
    h1: `Page ${index} H1`,
    wordCount: 400,
    description: `Page ${index} description`,
  };
}

function largeInput(): JobMapInput {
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
    offers: [
      { offer: "Catalog", scope: "international" },
      { offer: "Other", scope: "international" },
    ],
    pages: [page(0, "/"), ...Array.from({ length: 259 }, (_, index) => page(index + 1))],
    queries: [
      { query: "buy a", impressions: 20, volume: 100 },
      { query: "buy b", impressions: 10, volume: 50 },
    ],
    story: {
      segments: [
        { key: "families", name: "Families", desire: "A family home", externalProblem: "No clear path." },
      ],
    },
    previous: null,
  };
}

function rawJob(input: {
  slug: string;
  kind?: "market" | "brand";
  segments: string[];
  page: string | null;
  queries?: string[];
  statement?: string;
}): Record<string, unknown> {
  return {
    slug: input.slug,
    statement: input.statement ?? `I want ${input.slug}`,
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
    page: input.page,
    segments: input.segments,
    reason: "Grounded in the supplied offer.",
  };
}

function storedJob(input: {
  slug: string;
  segments: string[];
  page: string | null;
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
      kind: "market",
      intent: "commercial",
      relevance: "high",
      coverageKind: "product",
      offerKey: "Catalog",
      needTerms: [input.slug],
      localIntent: [],
      actionHint: "",
    },
    queries: [],
    page: input.page,
    segments: input.segments,
    reason: "Stored job.",
  };
}

function callUser(index: number): { system: string; user: string } {
  return mocks.chatJson.mock.calls[index]?.[0] as { system: string; user: string };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("partitionJobMapInventory", () => {
  it("sorts pages by path, keeps every part within the batch size and splits offers and stored jobs once", () => {
    const input: JobMapInput = {
      ...largeInput(),
      pages: [page(1, "/z"), page(2, "/a"), page(3, "/m"), page(4, "/b")],
    };
    const previous = [
      storedJob({ slug: "by-page", segments: ["families"], page: "/p599" }),
      storedJob({ slug: "by-offer", segments: ["families"], page: null }),
    ];
    previous[1].topic.offerKey = "Other";
    const parts = partitionJobMapInventory({ ...input, pages: Array.from({ length: 600 }, (_, index) => page(index)) }, previous);
    expect(parts).toHaveLength(3);
    for (const part of parts) expect(part.pages.length).toBeLessThanOrEqual(JOB_MAP_PAGE_BATCH_SIZE);
    expect(parts.reduce((sum, part) => sum + part.pages.length, 0)).toBe(600);
    const partPaths = parts.flatMap((part) => part.pages.map((entry) => entry.path));
    expect(partPaths).toEqual([...partPaths].sort());
    const offers = parts.flatMap((part) => part.offersToPropose.map((offer) => offer.offer));
    expect(offers.sort()).toEqual(["Catalog", "Other"]);
    expect(parts.find((part) => part.previousJobs.some((job) => job.slug === "by-page"))?.pages.some((entry) => entry.path === "/p599")).toBe(true);
    expect(parts.find((part) => part.previousJobs.some((job) => job.slug === "by-offer"))?.offersToPropose.some((offer) => offer.offer === "Other")).toBe(true);
    expect(parts.reduce((sum, part) => sum + part.previousJobs.length, 0)).toBe(2);
  });
});

describe("proposeJobMap on a large inventory", () => {
  it("proposes in inventory parts, merges with a consolidation call and stays bounded", async () => {
    mocks.chatJson.mockImplementation(async (call: { system: string; user: string }) => {
      const user = JSON.parse(call.user) as {
        inventoryPart?: { index: number; count: number };
        pages: any[];
        offers: Array<{ offer: string }>;
        offersToPropose: Array<{ offer: string }>;
        trancheQueries?: string[];
        candidateJobs?: Array<{ slug: string }>;
        queries?: Array<{ query: string }>;
      };
      if (call.system.includes("one part of the site's page inventory")) {
        expect(user.pages.length).toBeLessThanOrEqual(JOB_MAP_PAGE_BATCH_SIZE);
        expect(user.offers.length).toBe(2);
        if (user.inventoryPart?.index === 1) {
          return {
            jobs: [
              rawJob({ slug: "brand", kind: "brand", segments: ["families"], page: "/" }),
              rawJob({ slug: "buy-a", segments: ["families"], page: user.pages[1].path, queries: ["buy a"] }),
            ],
            pageTypeRules: [],
            excludePaths: [],
            newsQueries: [],
            summary: "",
          };
        }
        return {
          jobs: [
            rawJob({ slug: "buy-b", segments: ["families"], page: user.pages[0].path, queries: ["buy b"] }),
            rawJob({ slug: "buy-a-copy", segments: ["families"], page: user.pages[1].path, queries: ["buy a"], statement: "I want buy-a" }),
          ],
          pageTypeRules: [],
          excludePaths: [],
          newsQueries: [],
          summary: "",
        };
      }
      if (call.system.includes("merges the job map proposed from separate parts")) {
        expect(user.pages).toHaveLength(260);
        expect(typeof user.pages[0]).toBe("string");
        expect(user.pages[0]).toBe("/");
        expect((user.candidateJobs ?? []).map((job) => Object.keys(job).sort().join(","))[0]).toBe(
          "page,queries,segments,slug,statement,topic,who"
        );
        expect((user.candidateJobs ?? []).map((job) => job.slug).sort()).toEqual(["brand", "buy-a", "buy-a-copy", "buy-b"]);
        expect(user.trancheQueries).toEqual(["buy a", "buy b"]);
        return {
          summary: "Merged map.",
          jobs: [],
          retirements: [{ slug: "buy-a-copy", successor: "buy-a", reason: "Same need and one page answers it." }],
          pageTypeRules: [{ type: "other", pattern: "/p*" }],
          excludePaths: [],
          newsQueries: [],
        };
      }
      if (call.system.startsWith("You receive the jobs")) {
        expect(user.queries?.length).toBeGreaterThan(0);
        return {
          verdicts: (user.queries ?? []).map((query) => ({
            query: query.query,
            verdict: "demand",
            job: query.query === "buy a" ? "buy-a" : "buy-b",
            reason: "Buys the offer.",
          })),
        };
      }
      throw new Error(`unexpected prompt: ${call.system.slice(0, 80)}`);
    });
    const result = await proposeJobMap(largeInput());
    expect(result.error).toBeNull();
    expect(result.jobMap?.jobs.map((job) => job.slug).sort()).toEqual(["brand", "buy-a", "buy-b"]);
    expect(result.jobMap?.retirements).toMatchObject([{ slug: "buy-a-copy", successor: "buy-a" }]);
    expect(result.jobMap?.pageTypeRules).toEqual([{ type: "other", pattern: "/p*" }]);
    expect(result.jobMap?.summary).toBe("Merged map.");
    expect(result.jobMapCall?.calls).toBe(3);
    expect(result.jobMapCall?.reproposed).toBe(false);
    expect(result.jobMapCall?.followUps.map((entry) => entry.kind)).toEqual([
      "inventory-part",
      "inventory-part",
      "inventory-merge",
    ]);
    const partCalls = mocks.chatJson.mock.calls
      .map((entry) => entry[0] as { system: string; user: string })
      .filter((call) => call.system.includes("one part of the site's page inventory"));
    expect(partCalls).toHaveLength(2);
    expect(partCalls.reduce((sum, call) => sum + (JSON.parse(call.user) as { pages: unknown[] }).pages.length, 0)).toBe(260);
  });

  it("re-sends a failed inventory part as two halves and still merges the map", async () => {
    mocks.chatJson.mockImplementation(async (call: { system: string; user: string }) => {
      const user = JSON.parse(call.user) as {
        inventoryPart?: { index: number };
        pages: Array<{ path: string }>;
        queries?: Array<{ query: string }>;
      };
      if (call.system.includes("one part of the site's page inventory")) {
        if (user.inventoryPart?.index === 1 && user.pages.length > 125) {
          throw new Error("The model returned an empty response at its output limit");
        }
        if (user.inventoryPart?.index === 1) {
          if (!user.pages.some((entry) => entry.path === "/")) return { jobs: [] };
          return {
            jobs: [
              rawJob({ slug: "brand", kind: "brand", segments: ["families"], page: "/" }),
              rawJob({ slug: "buy-a", segments: ["families"], page: user.pages[1].path, queries: ["buy a"] }),
            ],
          };
        }
        return {
          jobs: [rawJob({ slug: "buy-b", segments: ["families"], page: user.pages[0].path, queries: ["buy b"] })],
        };
      }
      if (call.system.includes("merges the job map proposed from separate parts")) {
        return {
          summary: "Merged map.",
          jobs: [],
          retirements: [],
          pageTypeRules: [{ type: "other", pattern: "/p*" }],
          excludePaths: [],
          newsQueries: [],
        };
      }
      if (call.system.startsWith("You receive the jobs")) {
        return {
          verdicts: (user.queries ?? []).map((query) => ({
            query: query.query,
            verdict: "demand",
            job: query.query === "buy a" ? "buy-a" : "buy-b",
            reason: "Buys the offer.",
          })),
        };
      }
      throw new Error(`unexpected prompt: ${call.system.slice(0, 80)}`);
    });
    const result = await proposeJobMap(largeInput());
    expect(result.error).toBeNull();
    expect(result.jobMap?.jobs.map((job) => job.slug).sort()).toEqual(["brand", "buy-a", "buy-b"]);
    expect(result.jobMapCall?.followUps.some((entry) => entry.kind === "inventory-part-split")).toBe(true);
    expect(result.jobMapCall?.calls).toBe(5);
  });

  it("restores a stored job its inventory part omitted before the merge call", async () => {
    const input = largeInput();
    const stored = storedJob({ slug: "stored-job", segments: ["families"], page: "/p259" });
    input.previous = {
      version: 1,
      proposedBy: "ai",
      model: "test-model",
      generatedAt: "2026-12-23T10:00:00.000Z",
      jobs: [stored],
      verdicts: [],
      summary: "Stored map.",
      pageTypeRules: [{ type: "other", pattern: "/p*" }],
      excludePaths: [],
      pageJobs: [],
      retirements: [],
      newsQueries: [],
      counts: { queries: 0, sent: 0, assigned: 0, unassigned: 0, deferred: 0, judged: 0, carried: 0 },
    };
    let mergeCandidateSlugs: string[] = [];
    mocks.chatJson.mockImplementation(async (call: { system: string; user: string }) => {
      const user = JSON.parse(call.user) as {
        inventoryPart?: { index: number };
        pages: Array<{ path: string }>;
        candidateJobs?: Array<{ slug: string }>;
        queries?: Array<{ query: string }>;
      };
      if (call.system.includes("one part of the site's page inventory")) {
        if (user.inventoryPart?.index === 1) {
          return {
            jobs: [
              rawJob({ slug: "brand", kind: "brand", segments: ["families"], page: "/" }),
              rawJob({ slug: "buy-a", segments: ["families"], page: user.pages[1].path, queries: ["buy a"] }),
            ],
          };
        }
        return { jobs: [rawJob({ slug: "buy-b", segments: ["families"], page: user.pages[0].path, queries: ["buy b"] })] };
      }
      if (call.system.includes("merges the job map proposed from separate parts")) {
        mergeCandidateSlugs = (user.candidateJobs ?? []).map((job) => job.slug);
        return {
          summary: "Merged map.",
          jobs: [],
          retirements: [{ slug: "stored-job", successor: "buy-b", reason: "One need with buy-b." }],
          pageTypeRules: [{ type: "other", pattern: "/p*" }],
          excludePaths: [],
          newsQueries: [],
        };
      }
      if (call.system.startsWith("You receive the jobs")) {
        return {
          verdicts: (user.queries ?? []).map((query) => ({
            query: query.query,
            verdict: "demand",
            job: query.query === "buy a" ? "buy-a" : "buy-b",
            reason: "Buys the offer.",
          })),
        };
      }
      throw new Error(`unexpected prompt: ${call.system.slice(0, 80)}`);
    });
    const result = await proposeJobMap(input);
    expect(mergeCandidateSlugs).toContain("stored-job");
    expect(result.jobMap?.jobs.map((job) => job.slug).sort()).toEqual(["brand", "buy-a", "buy-b"]);
    expect(result.jobMap?.retirements).toMatchObject([{ slug: "stored-job", successor: "buy-b" }]);
  });
});
