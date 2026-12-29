import { beforeEach, describe, expect, it, vi } from "vitest";

const { readDemandTrends } = vi.hoisted(() => ({
  readDemandTrends: vi.fn(async () => ({
    rising: [],
    flat: [],
    falling: [],
    measured: 0,
    withoutHistory: 0,
    omitted: 0,
    evidenceRowsOmitted: 0,
    notes: [],
  })),
}));

vi.mock("@/lib/db", () => ({
  db: {
    researchPolicy: { findUnique: vi.fn(async () => null) },
    siteProfile: { findUnique: vi.fn(async () => null) },
    crawl: { findFirst: vi.fn(async () => null) },
    researchFinding: { findMany: vi.fn(async () => []) },
    keyword: { groupBy: vi.fn(async () => []) },
    page: { groupBy: vi.fn(async () => []) },
  },
}));
vi.mock("@/lib/site/context", () => ({
  resolveSiteContext: vi.fn(async () => ({ location: null, audienceCountries: [], audienceLanguages: [] })),
}));
vi.mock("@/lib/seo-metrics", () => ({
  getTopKeywords: vi.fn(async () => []),
  getTopPages: vi.fn(async () => []),
}));
vi.mock("@/lib/research/first-party-voice", () => ({
  readFirstPartyVoice: vi.fn(async () => ({ passages: [], pagesScanned: 0, notes: [] })),
}));
vi.mock("@/lib/research/trend-delta", () => ({
  readDemandTrends,
}));

import { loadResearchPlanInput } from "@/lib/research/plan-context";
import type { SiteBrief } from "@/lib/site/brief";

describe("research plan context demand trends", () => {
  beforeEach(() => vi.clearAllMocks());

  it("requests every comparable form from the bounded evidence read for the planner", async () => {
    const brief: SiteBrief = {
      siteId: "site-1",
      projectId: "project-1",
      domain: "example.test",
      language: "en",
      country: null,
      market: null,
      audienceMarket: null,
      audienceCountry: null,
      audience: null,
      topics: [],
      goals: [],
      facts: [],
      unconfirmedFacts: [],
      withheldFields: [],
    };

    await loadResearchPlanInput("site-1", { brief });

    expect(readDemandTrends).toHaveBeenCalledWith(expect.anything(), {
      siteId: "site-1",
      projectId: "project-1",
      includeAll: true,
    });
  });
});
