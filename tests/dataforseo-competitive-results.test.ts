import { describe, expect, it } from "vitest";
import {
  parseMapsLiveResult,
  parseRankedKeywordsResult,
  parseRelevantPagesResult,
} from "@/lib/dataforseo/competitive-results";

describe("DataForSEO competitive result parsers", () => {
  it("retains Maps identity, rank, review data, exact URL and provider observation time", () => {
    const parsed = parseMapsLiveResult({
      keyword: "sample local query",
      type: "maps",
      se_domain: "google.com",
      location_code: 2840,
      language_code: "en",
      check_url: "https://google.example/maps?q=sample",
      datetime: "2026-12-29 12:00:00 +00:00",
      se_results_count: 219,
      items_count: 1,
      items: [{
        type: "maps_search",
        rank_group: 2,
        rank_absolute: 4,
        domain: "example.test",
        title: "Example listing",
        url: "https://example.test/exact/path?ref=maps",
        place_id: "place-1",
        cid: "cid-1",
        phone: "+1 555 0100",
        address: "1 Example Road",
        rating: { rating_type: "Max5", value: 4.7, votes_count: 83, rating_max: 5 },
        rating_distribution: { "1": 2, "5": 70 },
      }],
    });

    expect(parsed).toMatchObject({
      status: "ok",
      location_code: 2840,
      datetime: "2026-12-29 12:00:00 +00:00",
      se_results_count: 219,
      items_count: 1,
      items: [{
        rank_group: 2,
        rank_absolute: 4,
        domain: "example.test",
        url: "https://example.test/exact/path?ref=maps",
        place_id: "place-1",
        rating: { value: 4.7, votes_count: 83 },
      }],
      unparseableEntries: 0,
    });
    expect(parsed).not.toHaveProperty("device");
    expect(parsed).not.toHaveProperty("fetchTime");
  });

  it("keeps ranked-keyword page URL and database freshness distinct from fetch time", () => {
    const parsed = parseRankedKeywordsResult({
      target: "https://example.test/exact/page",
      location_code: 2840,
      language_code: "en",
      total_count: 132,
      items_count: 1,
      items: [{
        keyword_data: {
          keyword: "sample keyword",
          keyword_info: { search_volume: 70, cpc: 1.25, competition: 0.4 },
          keyword_properties: { keyword_difficulty: 23 },
        },
        ranked_serp_element: {
          serp_item: {
            type: "organic",
            rank_group: 3,
            rank_absolute: 5,
            url: "https://example.test/exact/page?source=serp",
            relative_url: "/exact/page?source=serp",
            domain: "example.test",
            title: "Example",
            etv: 8.4,
          },
        },
        last_updated_time: "2026-12-22 08:00:00 +00:00",
        previous_updated_time: "2026-12-15 08:00:00 +00:00",
      }],
    });

    expect(parsed).toMatchObject({
      status: "ok",
      target: "https://example.test/exact/page",
      total_count: 132,
      items: [{
        keyword: "sample keyword",
        search_volume: 70,
        url: "https://example.test/exact/page?source=serp",
        relative_url: "/exact/page?source=serp",
        rank_group: 3,
        rank_absolute: 5,
        etv: 8.4,
        last_updated_time: "2026-12-22 08:00:00 +00:00",
        previous_updated_time: "2026-12-15 08:00:00 +00:00",
      }],
    });
    expect(parsed).not.toHaveProperty("device");
    expect(parsed).not.toHaveProperty("fetchTime");
  });

  it("retains relevant-page URLs and organic traffic/coverage metrics without classifying pages", () => {
    const parsed = parseRelevantPagesResult({
      target: "example.test",
      location_code: 2840,
      language_code: "en",
      total_count: 73,
      items_count: 1,
      items: [{
        page_address: "https://example.test/a/precise-page",
        metrics: {
          organic: {
            etv: 340.5,
            count: 28,
            estimated_paid_traffic_cost: 91.2,
            pos_1: 1,
            pos_2_3: 4,
            pos_4_10: 7,
            pos_11_20: 8,
            pos_21_30: 2,
            pos_31_40: 1,
            pos_41_50: 1,
            pos_51_60: 1,
            pos_61_70: 1,
            pos_71_80: 1,
            pos_81_90: 0,
            pos_91_100: 0,
            is_new: 2,
            is_up: 3,
            is_down: 1,
          },
        },
      }],
    });

    expect(parsed).toMatchObject({
      status: "ok",
      total_count: 73,
      items: [{
        page_address: "https://example.test/a/precise-page",
        etv: 340.5,
        count: 28,
        estimated_paid_traffic_cost: 91.2,
        pos_1: 1,
        pos_2_3: 4,
        pos_4_10: 7,
      }],
      unparseableEntries: 0,
    });
    expect(parsed).not.toHaveProperty("pageType");
    expect(parsed).not.toHaveProperty("device");
  });

  it("reports empty coverage separately from malformed result objects", () => {
    expect(parseMapsLiveResult({ items: [], items_count: 0 })).toMatchObject({
      status: "empty",
      items: [],
      items_count: 0,
      unparseableEntries: 0,
    });
    expect(parseRankedKeywordsResult({ items: [null, {}, "bad"], total_count: 3 })).toMatchObject({
      status: "malformed",
      total_count: 3,
      items: [],
      unparseableEntries: 3,
    });
    expect(parseRelevantPagesResult({ result: [] })).toMatchObject({
      status: "malformed",
      total_count: null,
      items: [],
      unparseableEntries: 0,
    });
    expect(parseMapsLiveResult(null)).toMatchObject({
      status: "malformed",
      items: [],
    });
  });

  it("keeps unavailable optional fields unknown rather than inferred", () => {
    expect(parseRelevantPagesResult({
      target: "example.test",
      items: [{ page_address: "https://example.test/" }],
    })).toMatchObject({
      status: "ok",
      location_code: null,
      language_code: null,
      total_count: null,
      items: [{
        page_address: "https://example.test/",
        etv: null,
        count: null,
        pos_1: null,
      }],
    });
  });
});
