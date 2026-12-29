import { describe, expect, it, vi } from "vitest";
import { lookupCompetitiveObservations } from "@/lib/research/competitive-observations";

const cutoff = new Date("2026-12-01T00:00:00.000Z");
const date = (value: string) => new Date(value);
const site = { id: "site-1", projectId: "project-1" };

function evidence(input: {
  id: string; kind?: string; query?: string; observedAt?: string; createdAt?: string;
  deliveredAt?: string; rawCreatedAt?: string; status?: string; provider?: string; product?: string;
  supersededById?: string | null; payload?: unknown; dimensions?: Record<string, unknown>;
  siteId?: string; projectId?: string;
}) {
  const kind = input.kind ?? "serp_snapshot";
  const rawResponse = input.payload === undefined ? null : {
    id: `raw-${input.id}`, provider: input.provider ?? "dataforseo",
    product: input.product ?? (kind === "serp_snapshot" ? "serp" : "ai_visibility"),
    endpoint: "fixture", locale: "en:2840",
    requestedAt: date(input.deliveredAt ?? "2026-11-20T00:00:00.000Z"),
    deliveredAt: date(input.deliveredAt ?? "2026-11-20T00:00:00.000Z"),
    createdAt: date(input.rawCreatedAt ?? "2026-11-20T00:00:00.000Z"),
    status: input.status ?? "succeeded", payload: input.payload,
  };
  return {
    id: input.id, projectId: input.projectId ?? "project-1", siteId: input.siteId ?? "site-1", kind,
    observedAt: date(input.observedAt ?? "2026-11-19T00:00:00.000Z"),
    createdAt: date(input.createdAt ?? "2026-11-20T00:00:00.000Z"),
    rawResponseId: rawResponse?.id ?? null,
    dimensions: { query: input.query ?? "query one", locale: "en:2840", device: "desktop", ...(input.dimensions ?? {}) },
    metrics: {}, supersededById: input.supersededById ?? null, rawResponse,
  };
}

function dbWith(rows: ReturnType<typeof evidence>[], validSite = true) {
  const db = {
    site: { findFirst: vi.fn(async () => validSite ? site : null) },
    evidenceRecord: {
      findMany: vi.fn(async (args: { skip?: number; take?: number; where?: { id?: { in?: string[] } } }) => {
        if (args.where?.id?.in) return rows
          .filter((row) => args.where?.id?.in?.includes(row.id))
          .filter((row) => row.projectId === "project-1" && row.siteId === "site-1")
          .filter((row) => row.observedAt <= cutoff && row.createdAt <= cutoff)
          .filter((row) => !row.rawResponse || (
            row.rawResponse.deliveredAt <= cutoff && row.rawResponse.createdAt <= cutoff
          ))
          .map(({ id }) => ({ id }));
        return rows.slice(args.skip ?? 0, (args.skip ?? 0) + (args.take ?? rows.length));
      }),
    },
  };
  return db;
}

describe("read-only competitive observations", () => {
  it("requires project and site and validates the project/site relationship before reading", async () => {
    const db = dbWith([], false);
    await expect(lookupCompetitiveObservations(db as never, {
      projectId: "project-1", siteId: "site-1", cutoff,
    })).rejects.toThrow("does not belong");
    expect(db.evidenceRecord.findMany).not.toHaveBeenCalled();
    await expect(lookupCompetitiveObservations(db as never, {
      projectId: "", siteId: "site-1", cutoff,
    })).rejects.toThrow("required");
  });

  it("paginates through sparse domain matches, includes below-site ranks, and safely retains truncated-breadcrumb domains", async () => {
    const rows = [
      evidence({ id: "sparse-a", payload: { query: "query one", organic: [] } }),
      evidence({ id: "sparse-b", payload: { query: "query one", organic: [] } }),
      evidence({ id: "match", supersededById: "replacement", payload: { query: "query one", organic: [
        { rank: 1, rankAbsolute: 1, domain: "example.com", url: "https://example.com/", title: "Site" },
        { rank: 9, rankAbsolute: 12, domain: "competitor.example", url: "https://competitor.example/page?x=1", title: "Below us" },
        { rank: 9, rankAbsolute: 13, domain: "domain-only.example", title: "No page URL" },
        { rank: 10, rankAbsolute: 14, domain: "google.com", url: "https://google.com/goto", breadcrumb: "https://safe.example › ..." },
        { rank: 11, rankAbsolute: 15, domain: "google.com", url: "https://google.com/goto", breadcrumb: "https://safe.example › exact › page" },
      ] } }),
      evidence({ id: "late-observation", observedAt: "2026-12-02T00:00:00.000Z", payload: { organic: [
        { rank: 2, rankAbsolute: 2, domain: "competitor.example", url: "https://competitor.example/late" },
      ] } }),
      evidence({ id: "late-availability", createdAt: "2026-12-02T00:00:00.000Z", payload: { organic: [
        { rank: 3, rankAbsolute: 3, domain: "competitor.example", url: "https://competitor.example/not-yet-available" },
      ] } }),
    ];
    const db = dbWith(rows);
    const result = await lookupCompetitiveObservations(db as never, {
      projectId: "project-1", siteId: "site-1", cutoff, domain: "competitor.example", pageSize: 2,
    });
    expect(result.organic).toEqual([expect.objectContaining({
      evidenceId: "match", rawResponseId: "raw-match", query: "query one",
      locale: "en:2840", device: "desktop", domain: "competitor.example",
      url: "https://competitor.example/page?x=1", rank: 9, rankAbsolute: 12,
    })]);
    expect(db.evidenceRecord.findMany).toHaveBeenCalledTimes(4);
    expect(db.evidenceRecord.findMany).toHaveBeenNthCalledWith(1, expect.objectContaining({
      where: expect.objectContaining({
        projectId: "project-1", siteId: "site-1",
        observedAt: { lte: cutoff }, createdAt: { lte: cutoff },
        OR: [
          { rawResponseId: null },
          { rawResponse: { is: { deliveredAt: { lte: cutoff }, createdAt: { lte: cutoff } } } },
        ],
      }),
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }));

    const safe = await lookupCompetitiveObservations(db as never, {
      projectId: "project-1", siteId: "site-1", cutoff, domain: "safe.example", pageSize: 20,
    });
    expect(safe.organic).toEqual([
      expect.objectContaining({ url: null, attribution: "truncated_breadcrumb", rank: 10, rankAbsolute: 14 }),
      expect.objectContaining({ url: "https://safe.example/exact/page", attribution: "breadcrumb_path", rank: 11, rankAbsolute: 15 }),
    ]);
    const domainOnly = await lookupCompetitiveObservations(db as never, {
      projectId: "project-1", siteId: "site-1", cutoff, domain: "domain-only.example", pageSize: 20,
    });
    expect(domainOnly.organic).toEqual([
      expect.objectContaining({ url: null, attribution: "domain_only", rank: 9, rankAbsolute: 13 }),
    ]);
  });

  it("filters by normalized query and exact page without flattening conflicts or guessing URL mentions", async () => {
    const rows = [
      evidence({ id: "older", supersededById: "future", payload: { query: "Query One", organic: [
        { rank: 3, rankAbsolute: 5, domain: "other.example", url: "https://other.example/p" },
      ] } }),
      evidence({ id: "newer", payload: { query: "query one", organic: [
        { rank: 4, rankAbsolute: 6, domain: "other.example", url: "https://other.example/p" },
      ] } }),
      evidence({ id: "future", createdAt: "2026-12-02T00:00:00.000Z", payload: { query: "Query One", organic: [
        { rank: 2, rankAbsolute: 2, domain: "other.example", url: "https://other.example/p" },
      ] } }),
      evidence({ id: "answer", kind: "ai_visibility_observation", dimensions: { question: "Query One" }, payload: {
        answerText: "A mention of OtherCo, with https://cited.example/only-a-citation",
        citations: ["https://cited.example/only-a-citation"], mentionedBrands: ["OtherCo"], brandPresent: true,
      } }),
    ];
    const db = dbWith(rows);
    const page = await lookupCompetitiveObservations(db as never, {
      projectId: "project-1", siteId: "site-1", cutoff, query: " QUERY  ONE ",
      url: "https://other.example/p", pageSize: 1,
    });
    expect(page.organic.map(({ evidenceId, rank, rankAbsolute }) => ({ evidenceId, rank, rankAbsolute }))).toEqual([
      { evidenceId: "older", rank: 3, rankAbsolute: 5 },
      { evidenceId: "newer", rank: 4, rankAbsolute: 6 },
    ]);
    expect(page.aiAnswers).toEqual([]);
    const answer = await lookupCompetitiveObservations(db as never, {
      projectId: "project-1", siteId: "site-1", cutoff, query: " QUERY  ONE ", pageSize: 1,
    });
    expect(answer.aiAnswers).toEqual([expect.objectContaining({
      evidenceId: "answer",
      text: "A mention of OtherCo, with https://cited.example/only-a-citation",
      citedLinks: ["https://cited.example/only-a-citation"],
      mentions: ["OtherCo"], brandPresent: true,
    })]);
    expect(answer.aiAnswers[0].mentions).not.toContain("cited.example");
  });

  it("keeps local-pack rows separate and reports unknown coverage and unavailable dedicated Maps", async () => {
    const db = dbWith([evidence({ id: "pack", payload: { query: "query one", organic: [], localPack: [
      { title: "A place", url: "https://place.example/", rating: 4.8, rank: 2, rankAbsolute: 4, reviewCount: 20, placeId: "place-1" },
      { title: "URL omitted listing", url: "", rating: 4.2, rank: 3, rankAbsolute: 6, reviewCount: 8, placeId: "place-2" },
    ] } })]);
    const result = await lookupCompetitiveObservations(db as never, {
      projectId: "project-1", siteId: "site-1", cutoff,
    });
    expect(result.organic).toEqual([]);
    expect(result.localPack).toEqual([expect.objectContaining({
      evidenceId: "pack", title: "A place", rating: 4.8, rank: 2, rankAbsolute: 4,
      reviewCount: 20, placeId: "place-1", url: "https://place.example/", domain: "place.example",
    }), expect.objectContaining({
      evidenceId: "pack", title: "URL omitted listing", rating: 4.2, rank: 3, rankAbsolute: 6,
      reviewCount: 8, placeId: "place-2", url: null, domain: null,
    })]);
    expect(result.coverage).toMatchObject({
      organic: "observed", localPack: "observed", aiAnswers: "unknown", dedicatedMaps: "unavailable",
    });
  });

  it("reports unknown coverage when no eligible stored observation exists", async () => {
    const result = await lookupCompetitiveObservations(dbWith([]) as never, {
      projectId: "project-1", siteId: "site-1", cutoff,
    });
    expect(result.coverage).toMatchObject({
      organic: "unknown", localPack: "unknown", aiAnswers: "unknown", dedicatedMaps: "unavailable",
    });
  });

  it("reads both AI storage sources, deduplicates repeated observations, and applies conjunctive citation filters", async () => {
    const serp = evidence({
      id: "serp-ai",
      payload: {
        query: "query one",
        organic: [],
        localPack: [],
        aiOverviews: [
          { text: "SERP overview", citations: ["https://match.example/page", "https://other.example/page"] },
          { text: "SERP overview", citations: ["https://match.example/page", "https://other.example/page"] },
        ],
      },
      rawCreatedAt: "2026-11-25T00:00:00.000Z",
      deliveredAt: "2026-11-23T00:00:00.000Z",
      createdAt: "2026-11-21T00:00:00.000Z",
    });
    const storedAnswer = evidence({
      id: "stored-ai", kind: "ai_visibility_observation",
      dimensions: { question: "query one", surface: "google_ai_overview", searchedKeyword: "searched phrase" },
      payload: {
        question: "query one", answerText: "Stored overview",
        citations: ["https://match.example/page", "https://other.example/page"], searchedKeyword: "searched phrase",
      },
    });
    const duplicate = { ...storedAnswer, id: "duplicate-ai" };
    const db = dbWith([serp, storedAnswer, duplicate]);

    const exactAndDomain = await lookupCompetitiveObservations(db as never, {
      projectId: "project-1", siteId: "site-1", cutoff,
      domain: "match.example", url: "https://match.example/page",
    });
    expect(exactAndDomain.aiAnswers).toHaveLength(2);
    expect(exactAndDomain.aiAnswers).toEqual(expect.arrayContaining([
      expect.objectContaining({
        evidenceId: "serp-ai", source: "dataforseo:serp", surface: "google_ai_overview",
        searchedKeyword: "query one", text: "SERP overview", citedLinks: ["https://match.example/page", "https://other.example/page"],
      }),
      expect.objectContaining({
        evidenceId: "stored-ai", source: "dataforseo:ai_visibility", surface: "google_ai_overview",
        searchedKeyword: "searched phrase", text: "Stored overview",
      }),
    ]));
    expect(exactAndDomain.aiAnswers[0].availableAt).toBe("2026-11-25T00:00:00.000Z");
    const impossiblePair = await lookupCompetitiveObservations(db as never, {
      projectId: "project-1", siteId: "site-1", cutoff,
      domain: "match.example", url: "https://other.example/page",
    });
    expect(impossiblePair.aiAnswers).toEqual([]);
  });

  it("excludes unsuccessful provider data and contradictory query/locale facts with counts", async () => {
    const rows = [
      evidence({ id: "failed", status: "failed", payload: { query: "query one", organic: [] } }),
      evidence({ id: "query-conflict", payload: { query: "different query", organic: [] } }),
      evidence({ id: "locale-conflict", dimensions: { locale: "fr:2250" }, payload: { query: "query one", organic: [] } }),
      evidence({ id: "valid", payload: { query: "query one", organic: [] } }),
    ];
    const result = await lookupCompetitiveObservations(dbWith(rows) as never, {
      projectId: "project-1", siteId: "site-1", cutoff,
    });
    expect(result.coverage.excluded).toEqual({
      unsuccessfulProvider: 1, queryConflict: 1, localeConflict: 1,
    });
    expect(result.coverage.organic).toBe("observed");
  });

  it("does not expose supersession IDs for future or foreign rows and bounds availability by raw creation", async () => {
    const older = evidence({
      id: "older-cutoff", supersededById: "future-successor",
      rawCreatedAt: "2026-12-02T00:00:00.000Z",
      payload: { query: "query one", organic: [] },
    });
    const inScope = evidence({
      id: "in-scope", supersededById: "foreign-successor",
      payload: { query: "query one", organic: [
        { domain: "keep.example", url: "https://keep.example/", rank: 1, rankAbsolute: 1 },
      ] },
    });
    const foreign = evidence({
      id: "foreign-successor", projectId: "other-project",
      payload: { query: "query one", organic: [] },
    });
    const future = evidence({
      id: "future-successor", createdAt: "2026-12-02T00:00:00.000Z",
      payload: { query: "query one", organic: [] },
    });
    const result = await lookupCompetitiveObservations(dbWith([older, inScope, foreign, future]) as never, {
      projectId: "project-1", siteId: "site-1", cutoff,
    });
    expect(result.organic).toEqual([expect.objectContaining({
      evidenceId: "in-scope", supersededById: null, availableAt: "2026-11-20T00:00:00.000Z",
    })]);
    expect(result.coverage.excluded).toEqual({
      unsuccessfulProvider: 0, queryConflict: 0, localeConflict: 0,
    });
  });
});
