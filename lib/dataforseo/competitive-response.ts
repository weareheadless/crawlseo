import {
  buildCompetitiveRequest,
  type CompetitiveRequest,
} from "@/lib/dataforseo/competitive-requests";
import {
  parseMapsLiveResult,
  parseRankedKeywordsResult,
  parseRelevantPagesResult,
  type MapsLiveResult,
  type RankedKeywordsResult,
  type RelevantPagesResult,
} from "@/lib/dataforseo/competitive-results";

export type CompetitiveParsedResult =
  | MapsLiveResult
  | RankedKeywordsResult
  | RelevantPagesResult;

export type CompetitiveResponse = {
  status: "ok" | "empty" | "malformed";
  parsed: CompetitiveParsedResult | null;
  reason: string | null;
};

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject
    : null;
}

function hasOwn(value: JsonObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function successfulCode(value: unknown): boolean {
  return (typeof value === "number" || typeof value === "string")
    && Number.isFinite(Number(value))
    && Number(value) === 20000;
}

function providerContextContradiction(
  request: CompetitiveRequest,
  expected: JsonObject,
  provider: JsonObject,
): string | null {
  const fields = request.kind === "maps"
    ? ["keyword", "language_code", "location_coordinate", "device", "depth"]
    : ["target", "language_code", "location_code", "limit", "offset"];

  for (const field of fields) {
    if (hasOwn(provider, field) && hasOwn(expected, field)
      && provider[field] !== expected[field]) {
      return `Provider ${field} contradicts the request`;
    }
  }
  return null;
}

/**
 * Validate and parse one raw DataForSEO response envelope for one competitive
 * request. The request is rebuilt locally so provider task data and any echoed
 * result context can only be compared with the exact validated request fields.
 */
export function parseCompetitiveResponse(
  request: CompetitiveRequest,
  data: unknown,
): CompetitiveResponse {
  const built = buildCompetitiveRequest(request);
  const root = object(data);
  if (!root) return { status: "malformed", parsed: null, reason: "Response envelope is not an object" };
  if (!successfulCode(root.status_code)) {
    return { status: "malformed", parsed: null, reason: "Top-level provider status is not successful" };
  }
  if (!Array.isArray(root.tasks) || root.tasks.length !== 1) {
    return { status: "malformed", parsed: null, reason: "Response must contain exactly one task" };
  }

  const task = object(root.tasks[0]);
  if (!task) return { status: "malformed", parsed: null, reason: "Task is not an object" };
  if (!successfulCode(task.status_code)) {
    return { status: "malformed", parsed: null, reason: "Task provider status is not successful" };
  }

  if (hasOwn(task, "data")) {
    const taskData = object(task.data);
    if (!taskData) {
      return { status: "malformed", parsed: null, reason: "Task request data is not an object" };
    }
    const contradiction = providerContextContradiction(request, built.task, taskData);
    if (contradiction) return { status: "malformed", parsed: null, reason: contradiction };
  }

  if (!Array.isArray(task.result) || task.result.length !== 1) {
    return { status: "malformed", parsed: null, reason: "Task must contain exactly one result" };
  }
  const rawResult = object(task.result[0]);
  if (!rawResult) return { status: "malformed", parsed: null, reason: "Task result is not an object" };

  const contradiction = providerContextContradiction(request, built.task, rawResult);
  if (contradiction) return { status: "malformed", parsed: null, reason: contradiction };

  const parsed = request.kind === "maps"
    ? parseMapsLiveResult(rawResult)
    : request.kind === "ranked_keywords"
      ? parseRankedKeywordsResult(rawResult)
      : parseRelevantPagesResult(rawResult);

  if (parsed.status === "malformed") {
    return { status: "malformed", parsed, reason: "Provider result is malformed" };
  }
  if (parsed.status === "empty") {
    return { status: "empty", parsed, reason: null };
  }
  return { status: "ok", parsed, reason: null };
}
