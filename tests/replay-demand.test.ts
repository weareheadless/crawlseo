import { expect, it, vi } from "vitest";
import { linkDemand, linkKeywordSearch, replayDemand } from "@/lib/research/replay-demand";
import { compareCapture } from "@/lib/research/opportunity-changes";
import { excerpt, type Snapshot } from "@/lib/research/opportunity-session";

it("separates absent, historical and missing queries without inventing changes in provider data", () => {
  const input = ["bleu ciel", "ciel bleu", "bleu", null].map((query, i) => ({ id: String(i), dimensions: { query } }));
  const linked = linkKeywordSearch(input, [{ query: " Bleu  Ciel" }, { query: "bleu ciel" }], [{ query: "bleu" }]);
  expect(linked.map(row => row.searchRows)).toEqual([
    { recent: 2, earlier: 0 }, { recent: 0, earlier: 0 }, { recent: 0, earlier: 1 }, null,
  ]);
  expect(compareCapture("keywords", linked, input).changes).toEqual([]);
});

it("links proposed forms literally across observations without treating changed links as new research", () => {
  const input = [{ id: "a", primaryQuery: "  Bleu  ciel", demandQueries: ["bleu ciel", "blanc"] }];
  const linked = linkDemand(input, [
    { id: "x", dimensions: { query: "BLEU CIEL" } },
    { id: "y", dimensions: { query: "ciel bleu" } },
  ], [{ id: "r", query: "bleu ciel" }, { id: "s", query: "blancs" }]);
  expect(linked[0].queryMatches).toEqual([
    { query: "bleu ciel", references: ["keywords:x", "competition:r"] },
    { query: "blanc", references: [] },
  ]);
  expect(compareCapture("findings", linked, input).changes).toEqual([]);
});

it("keeps missing and zero separate, excludes partial months and isolates shared batches", async () => {
  const cutoff = new Date("2026-04-01T00:00:00Z");
  const scope = { siteId: "s", projectId: "p", cutoff };
  const row = { id: "k", observedAt: new Date("2026-03-25"), rawResponseId: "r",
    dimensions: { query: "blue", locale: "en" }, rawResponse: { locale: "en" },
    metrics: { "provider:volume": { value: 0 } } };
  const db = {
    researchFinding: { findMany: vi.fn().mockResolvedValue([]) },
    evidenceRecord: { findMany: vi.fn().mockResolvedValue([row,
      { ...row, id: "conflict", rawResponse: { locale: "fr" } },
      { ...row, id: "missing", metrics: {}, rawResponseId: null, rawResponse: null }]) },
    rawProviderResponse: { findMany: vi.fn().mockResolvedValue([{ id: "r", payload: [
      { keyword: "other", trendMonths: [{ year: 2026, month: 1, volume: 555 }] },
      { keyword: "blue", trendMonths: [2, 3, 4].map(month => ({ year: 2026, month, volume: 0 })) },
    ] }]) },
  };
  const result = await replayDemand(db as unknown as Parameters<typeof replayDemand>[0], scope);
  expect(db.evidenceRecord.findMany.mock.calls[0][0].where).toMatchObject({
    siteId: "s", projectId: "p", observedAt: { lte: cutoff }, createdAt: { lte: cutoff },
    OR: [{ supersededById: null }, { supersededBy: { createdAt: { gt: cutoff } } }],
  });
  expect(db.researchFinding.findMany.mock.calls[0][0].where).toMatchObject({
    run: { siteId: "s", projectId: "p" }, createdAt: { lte: cutoff },
  });
  expect(db.rawProviderResponse.findMany.mock.calls[0][0].where).toEqual({
    id: { in: ["r"] }, deliveredAt: { lte: cutoff }, createdAt: { lte: cutoff },
  });
  expect(result.keywords.map(k => k.trendMonths)).toEqual([[{ year: 2026, month: 2, volume: 0 }], [], []]);
  expect(result.keywords[0].incompleteOrLaterMonths).toBe(2);
  expect(result.keywords[1].localeConflict).toBe(true);
  const field = "metrics.provider:volume.value";
  const read = excerpt(result as unknown as Snapshot, { collection: "keywords", fields: [field], offset: 0,
    ids: ["k", "missing", "unknown"] });
  expect(read.missingIds).toEqual(["unknown"]);
  expect(read.content.split("\n").map(line => JSON.parse(line))).toEqual([{ id: "k", [field]: 0 }, { id: "missing" }]);
});
