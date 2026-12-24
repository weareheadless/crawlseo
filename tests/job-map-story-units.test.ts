import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  chatJson: vi.fn(),
  contentWriterConfig: vi.fn(() => ({ model: "test-model" })),
}));

vi.mock("@/lib/ai/chat", () => ({ chatJson: mocks.chatJson }));
vi.mock("@/lib/ai-seo/writer", () => ({ contentWriterConfig: mocks.contentWriterConfig }));

import {
  SITE_STORY_UNIT,
  storyUnitsForJobMap,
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
        { key: "investors", name: "Investors", desire: "A rental yield", externalProblem: "Unclear returns." },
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

beforeEach(() => {
  vi.clearAllMocks();
});


type UnitUser = {
  storyUnit: { segment?: string; site?: boolean };
  pages: Array<Record<string, unknown>>;
  offers: Array<{ offer: string }>;
  previous: { jobs: Array<{ slug: string }> } | null;
  otherJobs?: Array<{ slug: string; segments: string[] }>;
  segmentJobs?: Array<{ slug: string; segments: string[] }>;
  queries?: Array<{ query: string }>;
};

function verdictAnswer(user: { queries?: Array<{ query: string }> }) {
  return {
    verdicts: (user.queries ?? []).map((query) => ({
      query: query.query,
      verdict: "demand",
      job: query.query === "buy a" ? "buy-a" : "buy-b",
      reason: "Buys the offer.",
    })),
  };
}

function storedMap(jobs: Job[]): NonNullable<JobMapInput["previous"]> {
  return {
    version: 1,
    proposedBy: "ai",
    model: "test-model",
    generatedAt: "2026-12-23T10:00:00.000Z",
    jobs,
    verdicts: [],
    summary: "Stored map.",
    pageTypeRules: [{ type: "other", pattern: "/p*" }],
    excludePaths: [],
    pageJobs: [],
    retirements: [],
    newsQueries: [],
    counts: { queries: 0, sent: 0, assigned: 0, unassigned: 0, deferred: 0, judged: 0, carried: 0 },
  };
}

describe("storyUnitsForJobMap", () => {
  it("gives each segment its stored jobs by first segment and the rest to the site unit, site last", () => {
    const brand = storedJob({ slug: "brand", segments: ["families", "investors"], page: "/" });
    brand.topic.kind = "brand";
    const units = storyUnitsForJobMap(
      [{ key: "families" }, { key: "investors" }],
      [
        storedJob({ slug: "fam", segments: ["families"], page: "/a" }),
        storedJob({ slug: "inv", segments: ["investors", "families"], page: "/b" }),
        storedJob({ slug: "off-story", segments: [], page: "/c" }),
        storedJob({ slug: "gone-segment", segments: ["retirees"], page: "/d" }),
        brand,
      ]
    );
    expect(units.map((unit) => unit.key)).toEqual(["families", "investors", SITE_STORY_UNIT]);
    expect(units.map((unit) => unit.previousJobs.map((job) => job.slug))).toEqual([
      ["fam"],
      ["inv"],
      ["off-story", "gone-segment", "brand"],
    ]);
  });
});

describe("proposeJobMap under a trusted story", () => {
  it("proposes one call per segment and one site call, with no merge call and compact pages", async () => {
    const seen: UnitUser[] = [];
    mocks.chatJson.mockImplementation(async (call: { system: string; user: string }) => {
      const user = JSON.parse(call.user) as UnitUser;
      if (call.system.startsWith("You receive the jobs")) return verdictAnswer(user);
      seen.push(user);
      expect(user.pages).toHaveLength(260);
      expect(Object.keys(user.pages[0]).sort()).toEqual(["path", "title"]);
      expect(user.offers).toHaveLength(2);
      if (user.storyUnit.segment === "families") {
        expect(call.system).toContain("jobs of one story segment only");
        return {
          jobs: [
            rawJob({ slug: "buy-a", segments: ["families"], page: "/p001", queries: ["buy a"] }),
            // A segment call never owns the brand job.
            rawJob({ slug: "stray-brand", kind: "brand", segments: ["families", "investors"], page: "/" }),
          ],
        };
      }
      if (user.storyUnit.segment === "investors") {
        expect(user.otherJobs?.map((job) => job.slug)).toEqual(["buy-a"]);
        return { jobs: [rawJob({ slug: "buy-b", segments: ["investors"], page: "/p002", queries: ["buy b"] })] };
      }
      expect(call.system).toContain("site-level part of the job map");
      expect(user.segmentJobs?.map((job) => job.slug).sort()).toEqual(["buy-a", "buy-b"]);
      return {
        summary: "Whole map.",
        jobs: [rawJob({ slug: "brand", kind: "brand", segments: ["families", "investors"], page: "/" })],
        pageTypeRules: [{ type: "other", pattern: "/p*" }],
        excludePaths: [],
        newsQueries: [],
      };
    });
    const result = await proposeJobMap(largeInput());
    expect(result.error).toBeNull();
    expect(result.jobMap?.jobs.map((job) => job.slug).sort()).toEqual(["brand", "buy-a", "buy-b"]);
    expect(result.jobMap?.pageTypeRules).toEqual([{ type: "other", pattern: "/p*" }]);
    expect(result.jobMap?.summary).toBe("Whole map.");
    expect(result.jobMapCall?.calls).toBe(3);
    expect(result.jobMapCall?.reproposed).toBe(false);
    expect(result.jobMapCall?.followUps.map((entry) => entry.unit)).toEqual(["families", "investors", SITE_STORY_UNIT]);
    expect(seen.map((user) => user.storyUnit.segment ?? "site")).toEqual(["families", "investors", "site"]);
  });

  it("sends each unit only its own stored jobs and shows the rest as other jobs", async () => {
    const input = largeInput();
    const brand = storedJob({ slug: "brand", segments: ["families", "investors"], page: "/" });
    brand.topic.kind = "brand";
    input.previous = storedMap([
      storedJob({ slug: "buy-a", segments: ["families"], page: "/p001" }),
      storedJob({ slug: "kept-investor-job", segments: ["investors"], page: "/p003" }),
      brand,
    ]);
    const previousByUnit = new Map<string, string[]>();
    mocks.chatJson.mockImplementation(async (call: { system: string; user: string }) => {
      const user = JSON.parse(call.user) as UnitUser;
      if (call.system.startsWith("You receive the jobs")) return verdictAnswer(user);
      previousByUnit.set(user.storyUnit.segment ?? "site", (user.previous?.jobs ?? []).map((job) => job.slug));
      if (user.storyUnit.segment === "families") {
        return { jobs: [rawJob({ slug: "buy-a", segments: ["families"], page: "/p001", queries: ["buy a"] })] };
      }
      if (user.storyUnit.segment === "investors") {
        expect(user.otherJobs?.map((job) => job.slug).sort()).toEqual(["brand", "buy-a"]);
        return { jobs: [rawJob({ slug: "buy-b", segments: ["investors"], page: "/p002", queries: ["buy b"] })] };
      }
      return {
        summary: "Whole map.",
        jobs: [rawJob({ slug: "brand", kind: "brand", segments: ["families", "investors"], page: "/" })],
        pageTypeRules: [{ type: "other", pattern: "/p*" }],
        excludePaths: [],
        newsQueries: [],
      };
    });
    const result = await proposeJobMap(input);
    expect(previousByUnit.get("families")).toEqual(["buy-a"]);
    expect(previousByUnit.get("investors")).toEqual(["kept-investor-job"]);
    expect(previousByUnit.get("site")).toEqual(["brand"]);
    expect(result.jobMap?.jobs.map((job) => job.slug)).toEqual(expect.arrayContaining(["brand", "buy-a", "buy-b"]));
  });

  it("fails the run and saves nothing when a story unit's call fails on every account", async () => {
    mocks.chatJson.mockImplementation(async (call: { system: string; user: string }) => {
      const user = JSON.parse(call.user) as UnitUser;
      if (user.storyUnit?.segment === "investors") throw new Error("The model returned an empty response at its output limit");
      if (call.system.startsWith("You receive the jobs")) return verdictAnswer(user);
      return { jobs: [rawJob({ slug: "buy-a", segments: ["families"], page: "/p001", queries: ["buy a"] })] };
    });
    const result = await proposeJobMap(largeInput());
    expect(result.jobMap).toBeNull();
    expect(result.error).toContain("story unit investors");
    expect(result.jobMapCall?.followUps.at(-1)).toMatchObject({ kind: "story-unit", unit: "investors" });
    const investorCalls = mocks.chatJson.mock.calls.filter((args) => (JSON.parse((args[0] as { user: string }).user) as UnitUser).storyUnit?.segment === "investors");
    expect(investorCalls).toHaveLength(2);
  });

  it("sends a story unit once more when its first call fails, and keeps the second answer", async () => {
    let investorCalls = 0;
    mocks.chatJson.mockImplementation(async (call: { system: string; user: string }) => {
      const user = JSON.parse(call.user) as UnitUser;
      if (call.system.startsWith("You receive the jobs")) return verdictAnswer(user);
      if (user.storyUnit?.segment === "investors") {
        investorCalls += 1;
        if (investorCalls === 1) throw new Error("The model returned a truncated JSON response");
        return { jobs: [rawJob({ slug: "buy-b", segments: ["investors"], page: "/p002", queries: ["buy b"] })] };
      }
      return { jobs: [rawJob({ slug: "buy-a", segments: ["families"], page: "/p001", queries: ["buy a"] })] };
    });
    const result = await proposeJobMap(largeInput());
    expect(investorCalls).toBe(2);
    expect(result.jobMap?.jobs.map((job) => job.slug)).toEqual(expect.arrayContaining(["buy-a", "buy-b"]));
    expect(result.jobMapCall?.followUps).toEqual(expect.arrayContaining([expect.objectContaining({ unit: "investors", resent: true })]));
  });
});
