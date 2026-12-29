/**
 * Pure parsers for the one `tasks[0].result[0]` object returned by DataForSEO
 * competitive research endpoints. These parsers deliberately do not supply
 * request context (including device, location, or fetch time) that is absent
 * from that result object.
 */

export type ParsedResultStatus = "ok" | "empty" | "malformed";

export type MapsRating = {
  rating_type: string | null;
  value: number | null;
  votes_count: number | null;
  rating_max: number | null;
};

export type MapsResultItem = {
  type: string | null;
  rank_group: number | null;
  rank_absolute: number | null;
  domain: string | null;
  title: string | null;
  url: string | null;
  place_id: string | null;
  cid: string | null;
  phone: string | null;
  address: string | null;
  latitude: number | null;
  longitude: number | null;
  rating: MapsRating | null;
  rating_distribution: Record<string, number | null> | null;
};

export type MapsLiveResult = {
  status: ParsedResultStatus;
  keyword: string | null;
  type: string | null;
  se_domain: string | null;
  location_code: number | null;
  language_code: string | null;
  check_url: string | null;
  /** Provider-supplied query coordinate string; not derived from listing coordinates. */
  location_coordinate: string | null;
  /** Provider's Maps-result observation time, not local fetch time. */
  datetime: string | null;
  se_results_count: number | null;
  items_count: number | null;
  items: MapsResultItem[];
  unparseableEntries: number;
};

export type RankedKeywordItem = {
  keyword: string | null;
  search_volume: number | null;
  cpc: number | null;
  competition: number | null;
  keyword_difficulty: number | null;
  /** Provider's original SERP URL and relative path; neither is rewritten. */
  url: string | null;
  relative_url: string | null;
  domain: string | null;
  title: string | null;
  type: string | null;
  rank_group: number | null;
  rank_absolute: number | null;
  etv: number | null;
  /** SERP snapshot freshness, from ranked_serp_element. */
  serp_last_updated_time: string | null;
  serp_previous_updated_time: string | null;
  /** Keyword metrics freshness, from keyword_data.keyword_info. */
  keyword_data_last_updated_time: string | null;
};

export type RankedKeywordsResult = {
  status: ParsedResultStatus;
  target: string | null;
  location_code: number | null;
  language_code: string | null;
  total_count: number | null;
  items_count: number | null;
  items: RankedKeywordItem[];
  unparseableEntries: number;
};

export type RelevantPageItem = {
  /** Provider-supplied page address, retained exactly (may be a path or URL). */
  page_address: string | null;
  /** Estimated monthly organic traffic; not search volume. */
  etv: number | null;
  /** Count of organic SERPs containing this page; not traffic or volume. */
  count: number | null;
  estimated_paid_traffic_cost: number | null;
  pos_1: number | null;
  pos_2_3: number | null;
  pos_4_10: number | null;
  pos_11_20: number | null;
  pos_21_30: number | null;
  pos_31_40: number | null;
  pos_41_50: number | null;
  pos_51_60: number | null;
  pos_61_70: number | null;
  pos_71_80: number | null;
  pos_81_90: number | null;
  pos_91_100: number | null;
  is_new: number | null;
  is_up: number | null;
  is_down: number | null;
  is_lost: number | null;
};

export type RelevantPagesResult = {
  status: ParsedResultStatus;
  target: string | null;
  location_code: number | null;
  language_code: string | null;
  total_count: number | null;
  items_count: number | null;
  items: RelevantPageItem[];
  unparseableEntries: number;
};

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject
    : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function number(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function statusFor(items: unknown[], parsedCount: number): ParsedResultStatus {
  if (items.length === 0) return "empty";
  return parsedCount === 0 ? "malformed" : "ok";
}

function resultItems(result: unknown): { value: JsonObject | null; items: unknown[] | null } {
  const value = object(result);
  return { value, items: value && Array.isArray(value.items) ? value.items : null };
}

function parseMapsItem(value: unknown): MapsResultItem | null {
  const item = object(value);
  if (!item) return null;
  const rating = object(item.rating);
  const distribution = object(item.rating_distribution);
  const fields = [
    number(item.rank_group), number(item.rank_absolute),
    text(item.domain), text(item.title), text(item.url), text(item.place_id),
    text(item.cid), text(item.phone), text(item.address), number(item.latitude),
    number(item.longitude), number(rating?.value), number(rating?.votes_count),
  ].filter((field) => field !== null && (typeof field !== "string" || field.trim() !== ""));
  if (fields.every((field) => field === null)) return null;
  return {
    type: text(item.type),
    rank_group: number(item.rank_group),
    rank_absolute: number(item.rank_absolute),
    domain: text(item.domain),
    title: text(item.title),
    url: text(item.url),
    place_id: text(item.place_id),
    cid: text(item.cid),
    phone: text(item.phone),
    address: text(item.address),
    latitude: number(item.latitude),
    longitude: number(item.longitude),
    rating: rating ? {
      rating_type: text(rating.rating_type),
      value: number(rating.value),
      votes_count: number(rating.votes_count),
      rating_max: number(rating.rating_max),
    } : null,
    rating_distribution: distribution
      ? Object.fromEntries(Object.entries(distribution).map(([key, count]) => [key, number(count)]))
      : null,
  };
}

/** Parse one Maps `tasks[0].result[0]` object. */
export function parseMapsLiveResult(result: unknown): MapsLiveResult {
  const { value, items } = resultItems(result);
  if (!value || !items) {
    return {
      status: "malformed", keyword: null, type: null, se_domain: null,
      location_code: null, language_code: null, check_url: null, datetime: null,
      location_coordinate: null, se_results_count: null, items_count: null,
      items: [], unparseableEntries: 0,
    };
  }
  const parsed = items.map(parseMapsItem);
  const validItems = parsed.filter((item): item is MapsResultItem => item !== null);
  return {
    status: statusFor(items, validItems.length),
    keyword: text(value.keyword),
    type: text(value.type),
    se_domain: text(value.se_domain),
    location_code: number(value.location_code),
    language_code: text(value.language_code),
    check_url: text(value.check_url),
    location_coordinate: text(value.location_coordinate),
    datetime: text(value.datetime),
    se_results_count: number(value.se_results_count),
    items_count: number(value.items_count),
    items: validItems,
    unparseableEntries: items.length - validItems.length,
  };
}

function parseRankedKeywordItem(value: unknown): RankedKeywordItem | null {
  const item = object(value);
  if (!item) return null;
  const keywordData = object(item.keyword_data);
  const keywordInfo = object(keywordData?.keyword_info);
  const properties = object(keywordData?.keyword_properties);
  const ranked = object(item.ranked_serp_element);
  const serp = object(ranked?.serp_item);
  const fields = [
    text(keywordData?.keyword), number(keywordInfo?.search_volume),
    number(keywordInfo?.cpc), number(keywordInfo?.competition),
    number(properties?.keyword_difficulty), text(serp?.url), text(serp?.relative_url),
    text(serp?.domain), text(serp?.title), text(serp?.type),
    number(serp?.rank_group), number(serp?.rank_absolute), number(serp?.etv),
  ];
  if (fields.every((field) => field === null || (typeof field === "string" && field.trim() === ""))) {
    return null;
  }
  return {
    keyword: text(keywordData?.keyword),
    search_volume: number(keywordInfo?.search_volume),
    cpc: number(keywordInfo?.cpc),
    competition: number(keywordInfo?.competition),
    keyword_difficulty: number(properties?.keyword_difficulty),
    url: text(serp?.url),
    relative_url: text(serp?.relative_url),
    domain: text(serp?.domain),
    title: text(serp?.title),
    type: text(serp?.type),
    rank_group: number(serp?.rank_group),
    rank_absolute: number(serp?.rank_absolute),
    etv: number(serp?.etv),
    serp_last_updated_time: text(ranked?.last_updated_time),
    serp_previous_updated_time: text(ranked?.previous_updated_time),
    keyword_data_last_updated_time: text(keywordInfo?.last_updated_time),
  };
}

/** Parse one Ranked Keywords `tasks[0].result[0]` object. */
export function parseRankedKeywordsResult(result: unknown): RankedKeywordsResult {
  const { value, items } = resultItems(result);
  if (!value || !items) {
    return {
      status: "malformed", target: null, location_code: null, language_code: null,
      total_count: null, items_count: null, items: [], unparseableEntries: 0,
    };
  }
  const parsed = items.map(parseRankedKeywordItem);
  const validItems = parsed.filter((item): item is RankedKeywordItem => item !== null);
  return {
    status: statusFor(items, validItems.length),
    target: text(value.target),
    location_code: number(value.location_code),
    language_code: text(value.language_code),
    total_count: number(value.total_count),
    items_count: number(value.items_count),
    items: validItems,
    unparseableEntries: items.length - validItems.length,
  };
}

function parseRelevantPageItem(value: unknown): RelevantPageItem | null {
  const item = object(value);
  if (!item) return null;
  const metrics = object(item.metrics);
  const organic = object(metrics?.organic);
  const observationKeys = [
    "etv", "count", "estimated_paid_traffic_cost", "pos_1", "pos_2_3", "pos_4_10",
    "pos_11_20", "pos_21_30", "pos_31_40", "pos_41_50", "pos_51_60", "pos_61_70",
    "pos_71_80", "pos_81_90", "pos_91_100", "is_new", "is_up", "is_down", "is_lost",
  ];
  const observationValues = organic
    ? observationKeys.map((key) => organic[key])
    : [];
  if (typeof item.page_address !== "string"
    && !observationValues.some((entry) => number(entry) !== null)) return null;
  return {
    page_address: text(item.page_address),
    etv: number(organic?.etv),
    count: number(organic?.count),
    estimated_paid_traffic_cost: number(organic?.estimated_paid_traffic_cost),
    pos_1: number(organic?.pos_1),
    pos_2_3: number(organic?.pos_2_3),
    pos_4_10: number(organic?.pos_4_10),
    pos_11_20: number(organic?.pos_11_20),
    pos_21_30: number(organic?.pos_21_30),
    pos_31_40: number(organic?.pos_31_40),
    pos_41_50: number(organic?.pos_41_50),
    pos_51_60: number(organic?.pos_51_60),
    pos_61_70: number(organic?.pos_61_70),
    pos_71_80: number(organic?.pos_71_80),
    pos_81_90: number(organic?.pos_81_90),
    pos_91_100: number(organic?.pos_91_100),
    is_new: number(organic?.is_new),
    is_up: number(organic?.is_up),
    is_down: number(organic?.is_down),
    is_lost: number(organic?.is_lost),
  };
}

/** Parse one Relevant Pages `tasks[0].result[0]` object. */
export function parseRelevantPagesResult(result: unknown): RelevantPagesResult {
  const { value, items } = resultItems(result);
  if (!value || !items) {
    return {
      status: "malformed", target: null, location_code: null, language_code: null,
      total_count: null, items_count: null, items: [], unparseableEntries: 0,
    };
  }
  const parsed = items.map(parseRelevantPageItem);
  const validItems = parsed.filter((item): item is RelevantPageItem => item !== null);
  return {
    status: statusFor(items, validItems.length),
    target: text(value.target),
    location_code: number(value.location_code),
    language_code: text(value.language_code),
    total_count: number(value.total_count),
    items_count: number(value.items_count),
    items: validItems,
    unparseableEntries: items.length - validItems.length,
  };
}
