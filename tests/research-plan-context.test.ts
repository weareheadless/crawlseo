import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import type { getTopKeywords } from "@/lib/seo-metrics";

const mocks = vi.hoisted(() => ({
  readDemandTrends: vi.fn(async () => ({
    rising: [], flat: [], falling: [], measured: 0, withoutHistory: 0,
    omitted: 0, evidenceRowsOmitted: 0, notes: [],
  })),
  readFirstPartyVoice: vi.fn(async () => ({
    passages: [], pagesScanned: 0, pagesOmitted: 0, passagesOmitted: 0, notes: [],
  })),
  readPlanSearchObservations: vi.fn(async () => ({
    items: [],
    coverage: { rows: 0, excludedRows: 0, invalidItems: 0, omitted: { people_also_ask: 0, google_ai_overview: 0 }, unavailable: false },
  })),
  getTopKeywords: vi.fn<(...args: Parameters<typeof getTopKeywords>) => Promise<Array<{
    query: string; clicks: number; impressions: number; position: number | null;
  }>>>(),
  getTopPages: vi.fn(async () => [] as Array<{ url: string; clicks: number; impressions: number }>),
  keywordGroupBy: vi.fn(async () => [] as Array<{ query: string }>),
  pageGroupBy: vi.fn(async () => [] as Array<{ url: string }>),
  findingMany: vi.fn<(args: Prisma.ResearchFindingFindManyArgs) => Promise<Array<{
    type: string; theme: string; summary: string; createdAt: Date;
  }>>>(),
  findingCount: vi.fn(async () => 0),
}));

vi.mock("@/lib/db", () => ({
  db: {
    site: { findFirst: vi.fn(async () => ({ id: "site-1", projectId: "project-1" })) },
    researchPolicy: { findUnique: vi.fn(async () => null) },
    siteProfile: { findUnique: vi.fn(async () => null) },
    crawl: { findFirst: vi.fn(async () => null) },
    researchFinding: { findMany: mocks.findingMany, count: mocks.findingCount },
    keyword: { groupBy: mocks.keywordGroupBy },
    page: { groupBy: mocks.pageGroupBy },
    evidenceRecord: { findMany: vi.fn(async () => []) },
  },
}));
vi.mock("@/lib/site/context", () => ({
  resolveSiteContext: vi.fn(async () => ({ location: null, audienceCountries: [], audienceLanguages: [] })),
}));
vi.mock("@/lib/seo-metrics", () => ({
  getTopKeywords: mocks.getTopKeywords,
  getTopPages: mocks.getTopPages,
}));
vi.mock("@/lib/research/first-party-voice", () => ({ readFirstPartyVoice: mocks.readFirstPartyVoice }));
vi.mock("@/lib/research/trend-delta", () => ({ readDemandTrends: mocks.readDemandTrends }));
vi.mock("@/lib/research/search-observations", () => ({ readPlanSearchObservations: mocks.readPlanSearchObservations }));

import { loadResearchPlanInput } from "@/lib/research/plan-context";
import type { SiteBrief } from "@/lib/site/brief";

const brief: SiteBrief = {
  siteId: "site-1", projectId: "project-1", domain: "example.test", language: "en",
  country: null, market: null, audienceMarket: null, audienceCountry: null, audience: null,
  topics: [], goals: [], facts: [], unconfirmedFacts: [], withheldFields: [],
};

describe("loadResearchPlanInput", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.readDemandTrends.mockResolvedValue({
      rising: [], flat: [], falling: [], measured: 0, withoutHistory: 0,
      omitted: 0, evidenceRowsOmitted: 0, notes: [],
    });
    mocks.readFirstPartyVoice.mockResolvedValue({
      passages: [], pagesScanned: 0, pagesOmitted: 0, passagesOmitted: 0, notes: [],
    });
    mocks.readPlanSearchObservations.mockResolvedValue({
      items: [],
      coverage: { rows: 0, excludedRows: 0, invalidItems: 0, omitted: { people_also_ask: 0, google_ai_overview: 0 }, unavailable: false },
    });
    mocks.getTopKeywords.mockResolvedValue([]);
    mocks.getTopPages.mockResolvedValue([]);
    mocks.keywordGroupBy.mockResolvedValue([]);
    mocks.pageGroupBy.mockResolvedValue([]);
    mocks.findingMany.mockResolvedValue([]);
    mocks.findingCount.mockResolvedValue(0);
  });

  it("requests the 28-day totals and bounded ranked query/page lists", async () => {
    mocks.getTopKeywords.mockResolvedValue([
      { query: "highest clicks", clicks: 20, impressions: 200, position: 2 },
      { query: "second", clicks: 10, impressions: 500, position: 3 },
    ]);
    mocks.getTopPages.mockResolvedValue([{ url: "/top", clicks: 30, impressions: 600 }]);
    mocks.keywordGroupBy.mockResolvedValue(Array.from({ length: 23 }, (_, i) => ({ query: `q${i}` })));
    mocks.pageGroupBy.mockResolvedValue(Array.from({ length: 12 }, (_, i) => ({ url: `/p${i}` })));

    const result = await loadResearchPlanInput("site-1", { brief });

    expect(mocks.getTopKeywords).toHaveBeenCalledWith("site-1", 28, 20, {
      start: expect.any(Date), end: expect.any(Date),
    });
    expect(mocks.getTopPages).toHaveBeenCalledWith("site-1", 28, 10, {
      start: expect.any(Date), end: expect.any(Date),
    });
    const keywordRange = mocks.getTopKeywords.mock.calls[0][3]!;
    expect(keywordRange.start.getTime()).toBeLessThanOrEqual(keywordRange.end.getTime());
    expect(keywordRange.end.getTime() - keywordRange.start.getTime()).toBeGreaterThan(27 * 24 * 60 * 60 * 1000);
    expect(result.signals.topQueries).toEqual([
      { query: "highest clicks", clicks: 20, impressions: 200, position: 2 },
      { query: "second", clicks: 10, impressions: 500, position: 3 },
    ]);
    expect(result.signals.topQueryCount).toBe(23);
    expect(result.signals.topPages).toEqual([{ url: "/top", clicks: 30, impressions: 600 }]);
    expect(result.signals.topPageCount).toBe(12);
  });

  it("scopes prior findings to site and project, counts all, and applies the current cutoff", async () => {
    const createdAt = new Date("2026-12-01T00:00:00.000Z");
    mocks.findingMany.mockResolvedValue([{ type: "OBJECTION", theme: "price", summary: "Concern", createdAt }]);
    mocks.findingCount.mockResolvedValue(14);

    const result = await loadResearchPlanInput("site-1", { brief });

    const args = mocks.findingMany.mock.calls[0][0];
    expect(args.where).toMatchObject({
      run: { siteId: "site-1", projectId: "project-1", site: { projectId: "project-1", retiredAt: null }, project: { retiredAt: null } },
      createdAt: { lte: expect.any(Date) },
    });
    expect(args).toMatchObject({ take: 10, orderBy: [{ createdAt: "desc" }, { id: "asc" }] });
    expect(mocks.findingCount).toHaveBeenCalledWith({ where: args.where });
    expect(result.signals.priorFindingCount).toBe(14);
    expect(result.signals.priorFindings[0]).toMatchObject({ theme: "price", createdAt: createdAt.toISOString() });
    expect(mocks.readDemandTrends).toHaveBeenCalledWith(expect.anything(), {
      siteId: "site-1", projectId: "project-1", cutoff: expect.any(Date), includeAll: true,
    });
    expect(mocks.readPlanSearchObservations).toHaveBeenCalledWith(expect.anything(), {
      siteId: "site-1", projectId: "project-1", cutoff: expect.any(Date),
    });
  });

  it("keeps no-project scope explicit and does not query prior findings", async () => {
    await loadResearchPlanInput("site-1", { brief: { ...brief, projectId: null } });

    expect(mocks.findingMany).not.toHaveBeenCalled();
    expect(mocks.findingCount).not.toHaveBeenCalled();
    expect(mocks.readDemandTrends).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      siteId: "site-1", projectId: null, includeAll: true,
    }));
    expect(mocks.readPlanSearchObservations).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      siteId: "site-1", projectId: null,
    }));
  });

  it("rejects a brief belonging to another site before reading signals", async () => {
    await expect(loadResearchPlanInput("site-2", { brief })).rejects.toThrow("RESEARCH_PLAN_SITE_MISMATCH");
    expect(mocks.getTopKeywords).not.toHaveBeenCalled();
  });
});
