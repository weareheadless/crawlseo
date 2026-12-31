import { describe, expect, it } from "vitest";
import { buildCompetitiveRequest } from "@/lib/dataforseo/competitive-requests";

describe("buildCompetitiveRequest", () => {
  it("builds one Maps task with explicit coordinates and caps depth to one page", () => {
    const built = buildCompetitiveRequest({
      kind: "maps",
      keyword: "sample query",
      device: "mobile",
      languageCode: "en",
      latitude: 40.7128,
      longitude: -74.006,
      zoom: 12,
      depth: 700,
    });

    expect(built).toEqual({
      path: "/v3/serp/google/maps/live/advanced",
      task: {
        keyword: "sample query",
        device: "mobile",
        language_code: "en",
        location_coordinate: "40.7128,-74.006,12z",
        depth: 100,
      },
      estimateMicros: 2_000,
    });
    expect(built.task).not.toHaveProperty("location_code");
  });

  it("builds ranked keyword tasks for domain or exact HTTPS URL targets", () => {
    const domain = buildCompetitiveRequest({
      kind: "ranked_keywords",
      target: "example.test",
      languageCode: "en",
      locationCode: 2840,
      limit: 100,
      offset: 200,
    });
    const page = buildCompetitiveRequest({
      kind: "ranked_keywords",
      target: "https://example.test/a/page?x=1",
      languageCode: "fr",
      locationCode: 2250,
      limit: 1_000,
      offset: 0,
    });

    expect(domain).toEqual({
      path: "/v3/dataforseo_labs/google/ranked_keywords/live",
      task: {
        target: "example.test",
        language_code: "en",
        location_code: 2840,
        limit: 100,
        offset: 200,
      },
      estimateMicros: 24_000,
    });
    expect(page.task).toMatchObject({
      target: "https://example.test/a/page?x=1",
      limit: 1_000,
    });
    expect(page.estimateMicros).toBe(132_000);
  });

  it("builds relevant-pages tasks with domain-only target and Labs estimate", () => {
    expect(buildCompetitiveRequest({
      kind: "relevant_pages",
      target: "sub.example.test",
      languageCode: "es",
      locationCode: 2724,
      limit: 25,
      offset: 50,
    })).toEqual({
      path: "/v3/dataforseo_labs/google/relevant_pages/live",
      task: {
        target: "sub.example.test",
        language_code: "es",
        location_code: 2724,
        limit: 25,
        offset: 50,
      },
      estimateMicros: 15_000,
    });
  });

  it.each([
    { kind: "maps", keyword: " ", device: "desktop", languageCode: "en", latitude: 0, longitude: 0, zoom: 10, depth: 1 },
    { kind: "maps", keyword: "x", device: "desktop", languageCode: "en", latitude: 91, longitude: 0, zoom: 10, depth: 1 },
    { kind: "maps", keyword: "x", device: "desktop", languageCode: "en", latitude: 0, longitude: 181, zoom: 10, depth: 1 },
    { kind: "maps", keyword: "x", device: "desktop", languageCode: "en", latitude: 0, longitude: 0, zoom: 0, depth: 1 },
    { kind: "maps", keyword: "x", device: "desktop", languageCode: "en", latitude: 0, longitude: 0, zoom: 10, depth: 0 },
  ] as const)("rejects invalid Maps inputs", (request) => {
    expect(() => buildCompetitiveRequest(request)).toThrow();
  });

  it("rejects unsupported devices at runtime", () => {
    expect(() => buildCompetitiveRequest({
      kind: "maps", keyword: "x", languageCode: "en", latitude: 0, longitude: 0, zoom: 10, depth: 1,
      // @ts-expect-error Deliberately simulate an untyped caller.
      device: "tablet",
    })).toThrow();
  });

  it.each([
    { kind: "ranked_keywords", target: "http://example.test/page", languageCode: "en", locationCode: 1, limit: 10, offset: 0 },
    { kind: "relevant_pages", target: "https://example.test/page", languageCode: "en", locationCode: 1, limit: 10, offset: 0 },
    { kind: "relevant_pages", target: "example.test/path", languageCode: "en", locationCode: 1, limit: 10, offset: 0 },
    { kind: "relevant_pages", target: "example.test", languageCode: "en", locationCode: 0, limit: 10, offset: 0 },
    { kind: "relevant_pages", target: "example.test", languageCode: "en", locationCode: 1, limit: 1_001, offset: 0 },
    { kind: "relevant_pages", target: "example.test", languageCode: "en", locationCode: 1, limit: 10, offset: -1 },
  ] as const)("rejects invalid Labs inputs", (request) => {
    expect(() => buildCompetitiveRequest(request)).toThrow();
  });
});
