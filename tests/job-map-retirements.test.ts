import { describe, expect, it, vi } from "vitest";

import {
  loadJobMap,
  mergeJobRetirementHistory,
  resolveCurrentJobSlug,
  saveJobMap,
  type Job,
  type JobMap,
} from "@/lib/research/job-map";

// Susi's 1.1 dry run (story-map-phase1/susi-story-map-v15.json): 27 retirements,
// including seven jobs merged into hospitals-healthcare-cancun-riviera-maya.
const SUSI_V15_RETIREMENTS: Array<[string, string]> = [
  ["buy-condo-puerto-morelos", "buy-property-puerto-morelos"],
  ["buy-house-villa-puerto-morelos", "buy-property-puerto-morelos"],
  ["buy-condo-akumal", "buy-property-akumal"],
  ["buy-house-villa-akumal", "buy-property-akumal"],
  ["buy-condo-playa-del-carmen", "buy-property-playa-del-carmen"],
  ["buy-house-villa-playa-del-carmen", "buy-property-playa-del-carmen"],
  ["buy-condo-cozumel", "buy-property-cozumel"],
  ["buy-house-villa-cozumel", "buy-property-cozumel"],
  ["buy-condo-beachfront-puerto-aventuras", "buy-property-puerto-aventuras"],
  ["buy-house-villa-puerto-aventuras", "buy-property-puerto-aventuras"],
  ["buy-condo-tulum", "buy-property-tulum"],
  ["buy-house-villa-tulum", "buy-property-tulum"],
  ["buy-condo-bacalar", "buy-property-bacalar"],
  ["market-conditions-regulation-riviera-maya", "invest-playa-del-carmen-riviera-maya"],
  ["safety-crime-riviera-maya", "hospitals-healthcare-cancun-riviera-maya"],
  ["visitor-activities-riviera-maya", "hospitals-healthcare-cancun-riviera-maya"],
  ["plan-playa-del-carmen-airport-transfer", "hospitals-healthcare-cancun-riviera-maya"],
  ["mexico-residency-retirees-investors", "hospitals-healthcare-cancun-riviera-maya"],
  ["move-from-us-mexico-or-canada", "hospitals-healthcare-cancun-riviera-maya"],
  ["maya-train-opening-access", "invest-playa-del-carmen-riviera-maya"],
  ["move-to-mexico-relocation", "hospitals-healthcare-cancun-riviera-maya"],
  ["where-to-live-playa-del-carmen-vs-tulum", "buy-property-playa-del-carmen"],
  ["retire-in-playa-del-carmen", "buy-property-playa-del-carmen"],
  ["best-neighborhoods-playa-del-carmen-retirement", "buy-property-playa-del-carmen"],
  ["move-europe-to-mexico-costs", "hospitals-healthcare-cancun-riviera-maya"],
  ["tulum-airport-opening", "invest-playa-del-carmen-riviera-maya"],
  ["buy-penthouse-riviera-maya", "buy-condo-riviera-maya"],
];

const HOSPITALS = "hospitals-healthcare-cancun-riviera-maya";

function job(slug: string): Job {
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
    page: null,
    segments: ["buyers"],
    reason: "Grounded in the supplied offer.",
  };
}

function mapWith(jobs: string[], retirements: JobMap["retirements"]): JobMap {
  return {
    version: 1,
    proposedBy: "ai",
    model: "test-model",
    generatedAt: "2026-12-24T10:00:00.000Z",
    jobs: jobs.map(job),
    verdicts: [],
    summary: null,
    pageTypeRules: [],
    excludePaths: [],
    pageJobs: [],
    retirements,
    newsQueries: [],
    counts: { queries: 0, sent: 0, assigned: 0, unassigned: 0, deferred: 0, judged: 0, carried: 0 },
  };
}

describe("job-map retirement history", () => {
  it("keeps Susi's 27 retirements and resolves all seven hospital merges to one job", () => {
    const history = mergeJobRetirementHistory(
      undefined,
      SUSI_V15_RETIREMENTS.map(([slug, successor]) => ({ slug, successor, reason: null })),
      "2026-12-24T10:28:05.980Z"
    );
    expect(history).toHaveLength(27);
    expect(history.every((entry) => entry.retiredAt === "2026-12-24T10:28:05.980Z")).toBe(true);
    const hospitals = history.filter((entry) => entry.successor === HOSPITALS);
    expect(hospitals.map((entry) => entry.slug).sort()).toEqual([
      "mexico-residency-retirees-investors",
      "move-europe-to-mexico-costs",
      "move-from-us-mexico-or-canada",
      "move-to-mexico-relocation",
      "plan-playa-del-carmen-airport-transfer",
      "safety-crime-riviera-maya",
      "visitor-activities-riviera-maya",
    ]);
    const jobMap = mapWith([
      HOSPITALS,
      "buy-property-puerto-morelos",
      "invest-playa-del-carmen-riviera-maya",
      "buy-condo-riviera-maya",
    ], history);
    for (const entry of hospitals) {
      expect(resolveCurrentJobSlug(jobMap, entry.slug)).toBe(HOSPITALS);
    }
    expect(resolveCurrentJobSlug(jobMap, "safety-crime-riviera-maya")).toBe(HOSPITALS);
    expect(resolveCurrentJobSlug(jobMap, "buy-condo-puerto-morelos")).toBe("buy-property-puerto-morelos");
    expect(resolveCurrentJobSlug(jobMap, "buy-penthouse-riviera-maya")).toBe("buy-condo-riviera-maya");
  });

  it("keeps each retirement's time and resolves a chain A into B then B into C to C", () => {
    const previous = [{
      slug: "job-a",
      successor: "job-b",
      retiredAt: "2026-11-01T08:00:00.000Z",
      reason: "Merged into B.",
    }];
    const history = mergeJobRetirementHistory(
      previous,
      [{ slug: "job-b", successor: "job-c", reason: "Merged into C." }],
      "2026-12-24T10:00:00.000Z"
    );
    expect(history).toEqual([
      { slug: "job-a", successor: "job-b", retiredAt: "2026-11-01T08:00:00.000Z", reason: "Merged into B." },
      { slug: "job-b", successor: "job-c", retiredAt: "2026-12-24T10:00:00.000Z", reason: "Merged into C." },
    ]);
    // Repeating the same retirement later keeps the first time.
    expect(mergeJobRetirementHistory(
      history,
      [{ slug: "job-b", successor: "job-c", reason: "Merged into C." }],
      "2026-12-25T10:00:00.000Z"
    )).toEqual(history);
    const jobMap = mapWith(["job-c"], history);
    expect(resolveCurrentJobSlug(jobMap, "job-a")).toBe("job-c");
    expect(resolveCurrentJobSlug(jobMap, "job-b")).toBe("job-c");
    expect(resolveCurrentJobSlug(jobMap, "job-c")).toBe("job-c");
  });

  it("loads old maps without retirements as empty and round-trips saved retirements", async () => {
    const state: { constraints: Record<string, unknown> | null } = { constraints: null };
    const db = {
      siteProfile: {
        findUnique: vi.fn(async () => (state.constraints ? { constraints: state.constraints } : null)),
        update: vi.fn(async ({ data }: { data: { constraints: Record<string, unknown> } }) => {
          state.constraints = data.constraints;
          return {};
        }),
        create: vi.fn(async ({ data }: { data: { constraints: Record<string, unknown> } }) => {
          state.constraints = data.constraints;
          return {};
        }),
      },
    };
    const legacy = mapWith(["job-c"], []);
    delete (legacy as Partial<JobMap>).retirements;
    state.constraints = { jobMap: legacy };
    const loadedLegacy = await loadJobMap(db as never, "site-1");
    expect(loadedLegacy?.retirements).toEqual([]);

    const history = mergeJobRetirementHistory(
      loadedLegacy?.retirements,
      [
        { slug: "job-a", successor: "job-b", reason: "First." },
        { slug: "job-b", successor: "job-c", reason: "Second." },
      ],
      "2026-12-24T10:00:00.000Z"
    );
    const saved = mapWith(["job-c"], history);
    await saveJobMap(db as never, "site-1", saved);
    const loaded = await loadJobMap(db as never, "site-1");
    expect(loaded?.retirements).toEqual(history);
    expect(resolveCurrentJobSlug(loaded, "job-a")).toBe("job-c");
  });
});
