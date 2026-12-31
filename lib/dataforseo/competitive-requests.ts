import { createHash } from "node:crypto";

/**
 * Validated, transport-free request construction for the three competitive
 * DataForSEO endpoints. Callers remain responsible for geographic approval and
 * provenance; this module only validates and shapes one task.
 */

export type CompetitiveRequest =
  | {
      kind: "maps";
      keyword: string;
      device: "desktop" | "mobile";
      languageCode: string;
      latitude: number;
      longitude: number;
      zoom: number;
      depth: number;
    }
  | {
      kind: "ranked_keywords";
      target: string;
      languageCode: string;
      locationCode: number;
      limit: number;
      offset: number;
    }
  | {
      kind: "relevant_pages";
      target: string;
      languageCode: string;
      locationCode: number;
      limit: number;
      offset: number;
    };

export type BuiltCompetitiveRequest = {
  path: string;
  task: Record<string, string | number>;
  estimateMicros: number;
};

/** Identity follows the submitted task, independent of investigator or JSON key order. */
export function competitiveScope(request: CompetitiveRequest): string {
  const { task } = buildCompetitiveRequest(request);
  return `${request.kind}:${createHash("sha256").update(JSON.stringify(task)).digest("hex")}`;
}

export function competitiveLocale(request: CompetitiveRequest): string {
  return request.kind === "maps"
    ? `${request.languageCode}:${request.latitude},${request.longitude},${request.zoom}z`
    : `${request.languageCode}:${request.locationCode}`;
}

const MAPS_PATH = "/v3/serp/google/maps/live/advanced";
const RANKED_KEYWORDS_PATH = "/v3/dataforseo_labs/google/ranked_keywords/live";
const RELEVANT_PAGES_PATH = "/v3/dataforseo_labs/google/relevant_pages/live";
const MAPS_PAGE_DEPTH = 100;
const MAPS_PAGE_COST_MICROS = 2_000;
const LABS_TASK_COST_MICROS = 12_000;
const LABS_ROW_COST_MICROS = 120;
const LABS_MAX_LIMIT = 1_000;

function requiredText(value: string, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  return value;
}

function finite(value: number, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${name} must be a finite number`);
  }
  return value;
}

function integerInRange(value: number, name: string, min: number, max: number): number {
  finite(value, name);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function validateTarget(targetValue: string, allowPageUrl: boolean): string {
  const target = requiredText(targetValue, "target");
  if (target.includes("://")) {
    let parsed: URL;
    try {
      parsed = new URL(target);
    } catch {
      throw new TypeError("target must be a domain or valid HTTPS page URL");
    }
    if (!allowPageUrl || parsed.protocol !== "https:" || !parsed.hostname
      || parsed.username || parsed.password) {
      throw new TypeError("target must be a domain or valid HTTPS page URL");
    }
    return target;
  }
  if (target.includes("/") || target.includes("?") || target.includes("#")
    || target.includes("@") || target.includes(":")
    || !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(target)) {
    throw new TypeError("target domain must be a hostname without a scheme or path");
  }
  return target;
}

function labsFields(request: {
  target: string;
  languageCode: string;
  locationCode: number;
  limit: number;
  offset: number;
}, allowPageUrl: boolean): Record<string, string | number> {
  const target = validateTarget(request.target, allowPageUrl);
  const languageCode = requiredText(request.languageCode, "languageCode");
  const locationCode = integerInRange(request.locationCode, "locationCode", 1, Number.MAX_SAFE_INTEGER);
  const limit = integerInRange(request.limit, "limit", 1, LABS_MAX_LIMIT);
  const offset = integerInRange(request.offset, "offset", 0, Number.MAX_SAFE_INTEGER);
  return { target, language_code: languageCode, location_code: locationCode, limit, offset };
}

/** Build exactly one endpoint task and its public upper-bound estimate in micros. */
export function buildCompetitiveRequest(request: CompetitiveRequest): BuiltCompetitiveRequest {
  switch (request.kind) {
    case "maps": {
      const keyword = requiredText(request.keyword, "keyword");
      const languageCode = requiredText(request.languageCode, "languageCode");
      const latitude = finite(request.latitude, "latitude");
      const longitude = finite(request.longitude, "longitude");
      if (latitude < -90 || latitude > 90) throw new RangeError("latitude must be between -90 and 90");
      if (longitude < -180 || longitude > 180) throw new RangeError("longitude must be between -180 and 180");
      const zoom = finite(request.zoom, "zoom");
      if (zoom <= 0 || zoom > 21) throw new RangeError("zoom must be greater than 0 and at most 21");
      if (request.device !== "desktop" && request.device !== "mobile") {
        throw new TypeError("device must be desktop or mobile");
      }
      const depth = integerInRange(request.depth, "depth", 1, Number.MAX_SAFE_INTEGER);
      return {
        path: MAPS_PATH,
        task: {
          keyword,
          device: request.device,
          language_code: languageCode,
          location_coordinate: `${latitude},${longitude},${zoom}z`,
          depth: Math.min(depth, MAPS_PAGE_DEPTH),
        },
        estimateMicros: MAPS_PAGE_COST_MICROS,
      };
    }
    case "ranked_keywords":
      return {
        path: RANKED_KEYWORDS_PATH,
        task: labsFields(request, true),
        estimateMicros: LABS_TASK_COST_MICROS + request.limit * LABS_ROW_COST_MICROS,
      };
    case "relevant_pages":
      return {
        path: RELEVANT_PAGES_PATH,
        task: labsFields(request, false),
        estimateMicros: LABS_TASK_COST_MICROS + request.limit * LABS_ROW_COST_MICROS,
      };
    default: {
      const exhaustive: never = request;
      throw new TypeError(`Unsupported competitive request: ${String(exhaustive)}`);
    }
  }
}
