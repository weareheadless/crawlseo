import { describe, expect, it, vi } from "vitest";
import {
  investigateCompetition, measurementSources, observationBatches, validateMeasurement,
} from "@/lib/research/competitive-investigation";
import { chatJson } from "@/lib/ai/chat";

vi.mock("@/lib/ai/chat", () => ({ chatJson: vi.fn() }));

const query = "taller de cerámica";
const page = "https://example.org/a?x=1";
const point = { id: "p", label: "Area", siteId: "s", latitude: 4, longitude: -8, zoom: 10 };
const geography = { points: [point], revision: 5, acceptanceId: "approved", unavailable: null };
const observations = measurementSources({
  organic: [
    { evidenceId: "o", query, attribution: "exact_url", url: page, domain: "example.org" },
    { evidenceId: "b", query, attribution: "breadcrumb_path", url: page, domain: "example.org" },
    { evidenceId: "t", query, attribution: "exact_url", url: "https://example.org/…", domain: "example.org" },
  ],
  localPack: [{ evidenceId: "l", query, url: "https://google.com/goto?url=...", domain: "google.com" }],
  aiAnswers: [{ evidenceId: "a", query: "other", citedLinks: ["https://source.test/news", "https://example.org/..."] }],
  competitiveSnapshots: [
    { evidenceId: "r", request: { kind: "ranked_keywords", target: "example.org" },
      mapsItems: [], relevantPageItems: [], rankedKeywordItems: [{ item: { keyword: "new", url: page } }] },
    { evidenceId: "m", request: { kind: "maps", keyword: "empty" }, status: "empty",
      mapsItems: [], relevantPageItems: [], rankedKeywordItems: [] },
  ],
} as never);
const context = {
  domain: "site.test", business: {}, languageCode: "es", locationCode: 2484,
  remainingMicros: 90_000, observations, points: [{ id: "p", label: "Area" }],
};
const maps = { kind: "maps", sourceEvidenceIds: ["o"], keyword: query, pointId: "p", device: "mobile", depth: 30 };
const labs = { kind: "ranked_keywords", sourceEvidenceIds: ["o"], target: page, limit: 50, offset: 3 };

describe("evidence-backed competitive measurements", () => {
  it("projects exact destinations, preserves reverse discovery and retains empty results", () => {
    expect(observations.map(({ evidenceId, queries, targets }) => [evidenceId, queries, targets])).toEqual([
      ["o", [query], ["example.org", page]], ["b", [query], ["example.org"]], ["t", [query], ["example.org"]],
      ["l", [query], []], ["a", ["other"], ["source.test", "https://source.test/news"]],
      ["r", ["new"], ["example.org", page]], ["m", ["empty"], []],
    ]);
  });

  it("takes coordinates and market from authority and keeps exact query and URL", () => {
    expect(validateMeasurement({ ...maps, sourceEvidenceIds: ["o", "o"] }, context, geography)).toEqual({
      request: { kind: "maps", keyword: query, depth: 30, device: "mobile", languageCode: "es",
        latitude: 4, longitude: -8, zoom: 10 }, pointId: "p", sourceEvidenceIds: ["o"],
      knowledgeRevision: 5, acceptanceId: "approved",
    });
    expect(validateMeasurement(labs, context, geography).request).toEqual({
      kind: "ranked_keywords", target: page, limit: 50, offset: 3, languageCode: "es", locationCode: 2484,
    });
  });

  it.each([
    { ...maps, sourceEvidenceIds: [] }, { ...maps, sourceEvidenceIds: ["o", "unknown"] },
    { ...maps, sourceEvidenceIds: ["a"] }, { ...maps, latitude: 5 }, { ...maps, depth: 101 },
    { ...maps, pointId: "sibling" }, { ...maps, keyword: "invented" }, { ...labs, target: page.split("?")[0] },
    { ...labs, sourceEvidenceIds: ["b"] }, { ...labs, sourceEvidenceIds: ["t"] },
    { ...labs, kind: "relevant_pages" }, { ...labs, limit: 1001 }, { ...labs, locationCode: 1000 },
  ])("rejects unsupported or unattributed choices %#", (request) => {
    expect(() => validateMeasurement(request, context, geography)).toThrow();
  });

  it("requires accepted geography for Maps and an explicit market for Labs", () => {
    expect(() => validateMeasurement(maps, context, { ...geography, acceptanceId: null })).toThrow(/approved/);
    expect(() => validateMeasurement(labs, { ...context, locationCode: null }, geography)).toThrow(/market/);
  });

  it("sends every row, including oversized observations, and accepts an empty decision", async () => {
    const rows = [observations[0], { ...observations[1], observation: "x".repeat(120_001) }, ...observations.slice(2)];
    const batches = [...observationBatches(rows)];
    expect(batches).toHaveLength(3);
    expect(batches.flat()).toEqual(rows);
    vi.mocked(chatJson).mockResolvedValue({ requests: [] });
    expect(await investigateCompetition(context)).toEqual({ requests: [] });
    expect(JSON.parse(vi.mocked(chatJson).mock.calls[0][0].user)).toEqual(context);
  });
});
