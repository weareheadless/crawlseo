import { describe, expect, it } from "vitest";
import { parseCompetitiveResponse } from "@/lib/dataforseo/competitive-response";
import type { CompetitiveRequest } from "@/lib/dataforseo/competitive-requests";

const mapsRequest: CompetitiveRequest = {
  kind: "maps",
  keyword: "coffee shops",
  device: "mobile",
  languageCode: "en",
  latitude: 40,
  longitude: -70,
  zoom: 12,
  depth: 10,
};
const rankedRequest: CompetitiveRequest = {
  kind: "ranked_keywords",
  target: "example.test",
  languageCode: "en",
  locationCode: 2840,
  limit: 2,
  offset: 4,
};
const pagesRequest: CompetitiveRequest = {
  kind: "relevant_pages",
  target: "example.test",
  languageCode: "fr",
  locationCode: 2250,
  limit: 3,
  offset: 0,
};

function envelope(result: unknown, data?: unknown): unknown {
  return {
    status_code: 20000,
    tasks: [{
      status_code: 20000,
      ...(data === undefined ? {} : { data }),
      result: [result],
    }],
  };
}

const mapsResult = {
  keyword: "coffee shops",
  language_code: "en",
  location_coordinate: "40,-70,12z",
  device: "mobile",
  items: [{ title: "Cafe", latitude: 40.1, longitude: -70.1 }],
};
const rankedResult = {
  target: "example.test",
  language_code: "en",
  location_code: 2840,
  items: [{
    keyword_data: { keyword: "coffee", keyword_info: { search_volume: 120 } },
  }],
};
const pagesResult = {
  target: "example.test",
  language_code: "fr",
  location_code: 2250,
  items: [{
    page_address: "/coffee",
    metrics: { organic: { etv: 12, count: 4 } },
  }],
};

describe("parseCompetitiveResponse", () => {
  it.each([
    ["Maps", mapsRequest, mapsResult, "keyword", "coffee shops"],
    ["ranked keywords", rankedRequest, rankedResult, "target", "example.test"],
    ["relevant pages", pagesRequest, pagesResult, "target", "example.test"],
  ] as const)("parses one successful %s result", (_label, request, result, field, expected) => {
    const parsed = parseCompetitiveResponse(request, envelope(result));
    expect(parsed.status).toBe("ok");
    expect(parsed.reason).toBeNull();
    expect(parsed.parsed).not.toBeNull();
    expect(parsed.parsed).toHaveProperty(field, expected);
  });

  it.each([
    ["Maps", mapsRequest, { ...mapsResult, items: [] }],
    ["ranked keywords", rankedRequest, { ...rankedResult, items: [] }],
    ["relevant pages", pagesRequest, { ...pagesResult, items: [] }],
  ] as const)("returns empty for a successful empty %s result", (_label, request, result) => {
    const parsed = parseCompetitiveResponse(request, envelope(result));
    expect(parsed.status).toBe("empty");
    expect(parsed.reason).toBeNull();
    expect(parsed.parsed).toMatchObject({ status: "empty", items: [], unparseableEntries: 0 });
  });

  it.each([
    [
      mapsRequest,
      { ...mapsResult, items: [null, { title: "Cafe" }] },
    ],
    [
      rankedRequest,
      { ...rankedResult, items: [null, { keyword_data: { keyword: "coffee" } }] },
    ],
    [
      pagesRequest,
      { ...pagesResult, items: [null, { page_address: "/coffee" }] },
    ],
  ] as const)("keeps parsed coverage and unparseable entry counts", (request, result) => {
    const parsed = parseCompetitiveResponse(request, envelope(result));
    expect(parsed.status).toBe("ok");
    expect(parsed.parsed).toMatchObject({ unparseableEntries: 1, items: [{ }] });
  });

  it.each([
    [mapsRequest, mapsResult, { keyword: "different query" }],
    [mapsRequest, mapsResult, { location_coordinate: "41,-70,12z" }],
    [mapsRequest, mapsResult, { device: "desktop" }],
    [mapsRequest, mapsResult, { language_code: "fr" }],
    [rankedRequest, rankedResult, { target: "other.test" }],
    [rankedRequest, rankedResult, { location_code: 2250 }],
    [rankedRequest, rankedResult, { language_code: "fr" }],
    [rankedRequest, rankedResult, { limit: 1 }],
    [rankedRequest, rankedResult, { offset: 5 }],
    [pagesRequest, pagesResult, { target: "other.test" }],
    [pagesRequest, pagesResult, { location_code: 2840 }],
    [pagesRequest, pagesResult, { language_code: "en" }],
    [pagesRequest, pagesResult, { limit: 2 }],
    [pagesRequest, pagesResult, { offset: 9 }],
  ] as const)("rejects contradictory provider task.data context", (request, result, contradiction) => {
    const parsed = parseCompetitiveResponse(request, envelope(result, contradiction));
    expect(parsed).toMatchObject({
      status: "malformed",
      parsed: null,
      reason: expect.stringContaining("contradicts"),
    });
  });

  it.each([
    [mapsRequest, { ...mapsResult, keyword: "different query" }],
    [mapsRequest, { ...mapsResult, location_coordinate: "41,-70,12z" }],
    [mapsRequest, { ...mapsResult, device: "desktop" }],
    [rankedRequest, { ...rankedResult, target: "other.test" }],
    [rankedRequest, { ...rankedResult, location_code: 2250 }],
    [pagesRequest, { ...pagesResult, language_code: "en" }],
  ] as const)("rejects contradictory echoed result context", (request, result) => {
    const parsed = parseCompetitiveResponse(request, envelope(result));
    expect(parsed.status).toBe("malformed");
    expect(parsed.parsed).toBeNull();
    expect(parsed.reason).toContain("contradicts");
  });

  it.each([
    null,
    {},
    { status_code: 20000 },
    { status_code: 40000, tasks: [] },
    { status_code: 20000, tasks: [{ status_code: 20000, result: [] }] },
    { status_code: 20000, tasks: [{ status_code: 20000, result: [mapsResult, mapsResult] }] },
    { status_code: 20000, tasks: [{ status_code: 40000, result: [mapsResult] }] },
  ])("returns malformed for missing, unsuccessful, or malformed envelope/result %#", (data) => {
    const parsed = parseCompetitiveResponse(mapsRequest, data);
    expect(parsed.status).toBe("malformed");
    expect(parsed.parsed).toBeNull();
    expect(parsed.reason).toEqual(expect.any(String));
  });

  it("marks an unparseable provider result malformed while retaining parser coverage", () => {
    const parsed = parseCompetitiveResponse(mapsRequest, envelope({
      keyword: "coffee shops",
      items: [null],
    }));
    expect(parsed.status).toBe("malformed");
    expect(parsed.parsed).toMatchObject({ status: "malformed", unparseableEntries: 1, items: [] });
    expect(parsed.reason).toBe("Provider result is malformed");
  });
});
