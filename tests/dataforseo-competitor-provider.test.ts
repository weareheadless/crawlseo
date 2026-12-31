import { beforeEach, describe, expect, it, vi } from "vitest";

const budgetSettlements = vi.hoisted(() => ({ statuses: [] as string[] }));

vi.mock("@/lib/dataforseo/collection", () => ({
  withResearchBudget: async (_projectId: string, input: {
    run: () => Promise<unknown>;
    costOf: (r: never) => number;
    costKnown?: (r: never) => boolean;
    beforeDispatch?: () => Promise<void>;
  }) => {
    await input.beforeDispatch?.();
    const result = await input.run();
    const cost = input.costOf(result as never);
    const known = input.costKnown?.(result as never) ?? true;
    budgetSettlements.statuses.push(known ? "settled" : "uncertain");
    return { result, spentMicros: known ? cost : 5000, actualMicros: known ? cost : null, skippedSettle: false };
  },
}));

vi.mock("@/lib/dataforseo/client", () => ({
  executeDataForSeoOrganicSerp: vi.fn(async () => ({
    result: {
      organic: [
        { rank: 1, domain: "rival.fr", url: "https://rival.fr/abat-jour", title: "Rival abat-jour", description: "sur mesure" },
        { rank: 2, domain: "atelier-harmonie.com", url: "https://www.atelier-harmonie.com/lampes", title: "Us", description: "" },
        { rank: 3, domain: "autre.fr", url: "https://autre.fr/", title: "Autre", description: "" },
      ],
    },
    providerTaskId: "serp-1",
    costMicros: 2000,
  })),
  executeDataForSeoLabsSerpCompetitors: vi.fn(async () => ({
    result: [
      { domain: "rival.fr", keywordsCount: 14, avgPosition: 4.2, etv: 900 },
      { domain: "atelier-harmonie.com", keywordsCount: 9, avgPosition: 7, etv: 200 },
    ],
    providerTaskId: "labs-1",
    costMicros: 120,
  })),
}));

import { fetchDataForSeoCompetitorSources } from "@/lib/research/providers/dataforseo-competitor";
import { executeDataForSeoOrganicSerp, executeDataForSeoLabsSerpCompetitors } from "@/lib/dataforseo/client";

const input = {
  projectId: "p1",
  queries: ["abat-jour sur mesure", "tapisserie de siège", "restauration de meubles anciens"],
  domain: "atelier-harmonie.com",
  languageCode: "fr",
  locationCode: 2250,
};

type StoreRawResponse = (args: { data: { costMicros: bigint | null } }) => Promise<{ id: string }>;

describe("DataForSEO competitor research provider", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    budgetSettlements.statuses.length = 0;
    vi.mocked(executeDataForSeoOrganicSerp).mockResolvedValue({
      result: {
        organic: [
          { rank: 1, rankAbsolute: 3, domain: "rival.fr", url: "https://rival.fr/abat-jour", title: "Rival abat-jour", description: "sur mesure" },
          { rank: 2, domain: "atelier-harmonie.com", url: "https://www.atelier-harmonie.com/lampes", title: "Us", description: "" },
          { rank: 3, domain: "autre.fr", url: "https://autre.fr/", title: "Autre", description: "" },
        ],
      },
      providerTaskId: "serp-1",
      costMicros: 2000,
    } as never);
    vi.mocked(executeDataForSeoLabsSerpCompetitors).mockResolvedValue({
      result: [
        { domain: "rival.fr", keywordsCount: 14, avgPosition: 4.2, etv: 900 },
        { domain: "atelier-harmonie.com", keywordsCount: 9, avgPosition: 7, etv: 200 },
      ],
      providerTaskId: "labs-1",
      costMicros: 120,
    } as never);
  });

  it("returns the competitors that rank, excluding our own domain", async () => {
    const sources = await fetchDataForSeoCompetitorSources(input);
    const serp = sources.filter((source) => source.provider === "dataforseo_serp");
    expect(serp.map((source) => source.url)).toEqual([
      "https://rival.fr/abat-jour", "https://autre.fr/",
      "https://rival.fr/abat-jour", "https://autre.fr/",
      "https://rival.fr/abat-jour", "https://autre.fr/",
    ]);
    expect(serp[0].metadata).toMatchObject({
      query: input.queries[0], rank: 1, organic_rank: 1, rank_absolute: 3, domain: "rival.fr",
    });
  });

  it("returns Labs coverage for competitor domains, not for us", async () => {
    const sources = await fetchDataForSeoCompetitorSources(input);
    const labs = sources.filter((source) => source.provider === "dataforseo_labs");
    expect(labs).toHaveLength(1);
    expect(labs[0].metadata).toMatchObject({ domain: "rival.fr", keywords_count: 14, avg_position: 4.2 });
    expect(labs[0].excerpt).toContain("14 keywords");
  });

  it("dates an observation with its retrieval time so recency filtering keeps it", async () => {
    const sources = await fetchDataForSeoCompetitorSources(input);
    expect(sources.every((source) => typeof source.publishedAt === "string")).toBe(true);
    expect(sources.every((source) => !Number.isNaN(Date.parse(source.publishedAt!)))).toBe(true);
  });

  it("hashes each source so re-running the same query dedupes", async () => {
    const first = await fetchDataForSeoCompetitorSources(input);
    const second = await fetchDataForSeoCompetitorSources(input);
    expect(first.map((s) => s.contentHash).sort()).toEqual(second.map((s) => s.contentHash).sort());
  });

  it("checks the dispatch lease before every provider operation and aborts after a failed check", async () => {
    const beforeDispatch = vi.fn().mockRejectedValueOnce(new Error("lease lost"));
    await expect(fetchDataForSeoCompetitorSources({ ...input, beforeDispatch })).rejects.toThrow("lease lost");
    expect(beforeDispatch).toHaveBeenCalledOnce();
  });

  it("reports queries and results omitted by the provider's existing limits", async () => {
    const onTruncation = vi.fn();
    vi.mocked(executeDataForSeoOrganicSerp).mockResolvedValue({
      result: { organic: [
        { rank: 1, domain: "one.fr", url: "https://one.fr/" },
        { rank: 2, domain: "two.fr", url: "https://two.fr/" },
        { rank: 3, domain: "three.fr", url: "https://three.fr/" },
      ] },
      providerTaskId: "serp-large",
      costMicros: 10,
    } as never);
    vi.mocked(executeDataForSeoLabsSerpCompetitors).mockResolvedValue({
      result: Array.from({ length: 3 }, (_, index) => ({ domain: `lab-${index}.fr` })),
      providerTaskId: "labs-large",
      costMicros: 10,
    } as never);
    await fetchDataForSeoCompetitorSources({
      ...input,
      queries: [...input.queries, "fourth", "fifth", "sixth"],
      limit: 1,
      onTruncation,
    });
    expect(onTruncation).toHaveBeenCalledWith("competitorQueriesOmitted", 1);
    expect(onTruncation).toHaveBeenCalledTimes(7);
    expect(onTruncation).toHaveBeenCalledWith("competitorResultsOmitted", 2);
  });

  it("preserves unknown SERP and Labs charges as uncertain with null raw costs", async () => {
    vi.mocked(executeDataForSeoOrganicSerp).mockResolvedValue({
      result: { organic: [{ rank: 1, domain: "rival.fr", url: "https://rival.fr/" }] },
      providerTaskId: "serp-unknown",
      costMicros: null,
    } as never);
    vi.mocked(executeDataForSeoLabsSerpCompetitors).mockResolvedValue({
      result: [{ domain: "rival.fr" }],
      providerTaskId: "labs-unknown",
      costMicros: undefined,
    } as never);
    const create = vi.fn<StoreRawResponse>().mockResolvedValue({ id: "raw" });
    const sources = await fetchDataForSeoCompetitorSources({ ...input, db: { rawProviderResponse: { create } } as never });
    expect(create).toHaveBeenCalledTimes(4);
    expect(create.mock.calls.map(([args]) => args.data.costMicros)).toEqual([null, null, null, null]);
    expect(budgetSettlements.statuses).toEqual(Array(4).fill("uncertain"));
    const source = sources.find((row) => row.provider === "dataforseo_serp");
    expect(source?.metadata).toMatchObject({
      raw_response_id: "raw",
      locale: "fr:2250",
      provider_task_id: "serp-unknown",
    });
  });

  it("keeps an actual zero charge known and stores zero", async () => {
    vi.mocked(executeDataForSeoOrganicSerp).mockResolvedValue({
      result: { organic: [{ rank: 1, domain: "rival.fr", url: "https://rival.fr/" }] },
      providerTaskId: "serp-free",
      costMicros: 0,
    } as never);
    vi.mocked(executeDataForSeoLabsSerpCompetitors).mockResolvedValue({
      result: [{ domain: "rival.fr" }],
      providerTaskId: "labs-free",
      costMicros: 0,
    } as never);
    const create = vi.fn<StoreRawResponse>().mockResolvedValue({ id: "raw" });
    await fetchDataForSeoCompetitorSources({ ...input, db: { rawProviderResponse: { create } } as never });
    expect(create.mock.calls.map(([args]) => args.data.costMicros)).toEqual(Array(4).fill(BigInt(0)));
    expect(budgetSettlements.statuses).toEqual(Array(4).fill("settled"));
  });

  it("reports an individual SERP failure without discarding successful SERP and Labs sources", async () => {
    vi.mocked(executeDataForSeoOrganicSerp)
      .mockRejectedValueOnce(new Error("sensitive provider response"))
      .mockResolvedValue({
        result: { organic: [{ rank: 1, domain: "rival.fr", url: "https://rival.fr/" }] },
        providerTaskId: "serp-ok",
        costMicros: 0,
      } as never);
    const onFailure = vi.fn();

    const sources = await fetchDataForSeoCompetitorSources({ ...input, onFailure });

    expect(sources.some((source) => source.provider === "dataforseo_serp")).toBe(true);
    expect(sources.some((source) => source.provider === "dataforseo_labs")).toBe(true);
    expect(onFailure).toHaveBeenCalledOnce();
    expect(onFailure).toHaveBeenCalledWith("DataForSEO SERP lookup failed for query 1.");
    expect(onFailure.mock.calls.flat().join(" ")).not.toContain("sensitive provider response");
  });

  it("reports Labs failure while retaining successful SERP sources", async () => {
    vi.mocked(executeDataForSeoLabsSerpCompetitors).mockRejectedValueOnce(new Error("private Labs payload"));
    const onFailure = vi.fn();

    const sources = await fetchDataForSeoCompetitorSources({ ...input, onFailure });

    expect(sources.length).toBeGreaterThan(0);
    expect(sources.every((source) => source.provider === "dataforseo_serp")).toBe(true);
    expect(onFailure).toHaveBeenCalledOnce();
    expect(onFailure).toHaveBeenCalledWith("DataForSEO Labs competitor lookup failed.");
    expect(onFailure.mock.calls.flat().join(" ")).not.toContain("private Labs payload");
  });

  it("reports failed raw storage once per operation and retains provider results", async () => {
    const create = vi.fn<StoreRawResponse>()
      .mockRejectedValueOnce(new Error("storage secret"))
      .mockResolvedValue({ id: "stored-later" });
    const onFailure = vi.fn();

    const sources = await fetchDataForSeoCompetitorSources({
      ...input,
      db: { rawProviderResponse: { create } } as never,
      onFailure,
    });

    expect(sources.length).toBeGreaterThan(0);
    expect(onFailure).toHaveBeenCalledOnce();
    expect(onFailure).toHaveBeenCalledWith("DataForSEO SERP raw-response storage failed for query 1.");
    expect(onFailure.mock.calls.flat().join(" ")).not.toContain("storage secret");
    expect(sources.some((source) => source.provider === "dataforseo_serp")).toBe(true);
  });

  it("reports each failure once and still throws when every provider operation fails", async () => {
    vi.mocked(executeDataForSeoOrganicSerp).mockRejectedValue(new Error("serp private"));
    vi.mocked(executeDataForSeoLabsSerpCompetitors).mockRejectedValueOnce(new Error("Labs private"));
    const onFailure = vi.fn();

    await expect(fetchDataForSeoCompetitorSources({ ...input, onFailure })).rejects.toThrow(
      "DataForSEO competitor research failed: all provider operations failed.",
    );

    expect(onFailure).toHaveBeenCalledTimes(input.queries.length + 1);
    expect(onFailure).toHaveBeenCalledWith("DataForSEO SERP lookup failed for query 1.");
    expect(onFailure).toHaveBeenCalledWith("DataForSEO Labs competitor lookup failed.");
  });

  it("throws a safe generic error when every SERP-only lookup fails", async () => {
    vi.mocked(executeDataForSeoOrganicSerp).mockRejectedValue(new Error("private query and payload"));
    const onFailure = vi.fn();

    await expect(fetchDataForSeoCompetitorSources({
      ...input,
      queries: ["distinctive private query", "second query"],
      onFailure,
    })).rejects.toThrow("DataForSEO competitor research failed: all provider operations failed.");

    expect(onFailure).toHaveBeenCalledTimes(2);
    expect(onFailure).toHaveBeenNthCalledWith(1, "DataForSEO SERP lookup failed for query 1.");
    expect(onFailure).toHaveBeenNthCalledWith(2, "DataForSEO SERP lookup failed for query 2.");
  });

  it("keeps a rival's distinct query ranks and raw lineage while deduplicating within each query", async () => {
    vi.mocked(executeDataForSeoOrganicSerp)
      .mockResolvedValueOnce({
        result: { organic: [
          { rank: 1, domain: "rival.fr", url: "https://rival.fr/shared" },
          { rank: 2, domain: "rival.fr", url: "https://rival.fr/shared" },
        ] },
        providerTaskId: "task-first",
        costMicros: 0,
      } as never)
      .mockResolvedValueOnce({
        result: { organic: [{ rank: 4, domain: "rival.fr", url: "https://rival.fr/shared" }] },
        providerTaskId: "task-second",
        costMicros: 0,
      } as never);
    const create = vi.fn<StoreRawResponse>()
      .mockResolvedValueOnce({ id: "raw-first" })
      .mockResolvedValueOnce({ id: "raw-second" });

    const sources = await fetchDataForSeoCompetitorSources({
      ...input,
      queries: ["first query", "second query"],
      db: { rawProviderResponse: { create } } as never,
    });
    const serpSources = sources.filter((source) => source.provider === "dataforseo_serp");

    expect(serpSources).toHaveLength(2);
    expect(serpSources.map((source) => source.metadata)).toEqual([
      expect.objectContaining({
        query: "first query", rank: 1, raw_response_id: "raw-first",
        locale: "fr:2250", provider_task_id: "task-first",
      }),
      expect.objectContaining({
        query: "second query", rank: 4, raw_response_id: "raw-second",
        locale: "fr:2250", provider_task_id: "task-second",
      }),
    ]);
  });

  it("rejects own subdomains, malformed/non-HTTP pages and wrappers, and trusts the actual URL host", async () => {
    vi.mocked(executeDataForSeoOrganicSerp).mockResolvedValue({
      result: { organic: [
        { rank: 1, domain: "attacker.test", url: "https://nested.atelier-harmonie.com/page" },
        { rank: 2, domain: "rival.fr", url: "not a URL" },
        { rank: 3, domain: "rival.fr", url: "ftp://rival.fr/file" },
        { rank: 4, domain: "rival.fr", url: "https://google.com/goto?url=opaque" },
        { rank: 5, domain: "atelier-harmonie.com", url: "https://rival.fr/real-page" },
      ] },
      providerTaskId: "serp-attribution",
      costMicros: 0,
    } as never);
    vi.mocked(executeDataForSeoLabsSerpCompetitors).mockResolvedValueOnce({
      result: [
        { domain: "nested.atelier-harmonie.com", keywordsCount: 4 },
        { domain: "rival.fr", keywordsCount: 3 },
        { domain: "google.com", keywordsCount: 2 },
      ],
      providerTaskId: "labs-attribution",
      costMicros: 0,
    } as never);

    const sources = await fetchDataForSeoCompetitorSources(input);
    const serp = sources.filter((source) => source.provider === "dataforseo_serp");
    const labs = sources.filter((source) => source.provider === "dataforseo_labs");

    expect(serp).toHaveLength(input.queries.length);
    expect(serp.every((source) => source.url === "https://rival.fr/real-page")).toBe(true);
    expect(serp.map((source) => source.metadata?.query)).toEqual(input.queries);
    expect(serp.every((source) => source.metadata?.domain === "rival.fr")).toBe(true);
    expect(labs.map((source) => source.url)).toEqual(["https://rival.fr/"]);
  });
});

