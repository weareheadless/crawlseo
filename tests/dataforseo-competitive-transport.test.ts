import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findFirst: vi.fn(),
  update: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    projectApiKeyGrant: {
      findFirst: mocks.findFirst,
      update: mocks.update,
    },
  },
}));
vi.mock("@/lib/encryption", () => ({
  decrypt: (value: string) => value,
  decryptCredential: (value: string) => value,
}));

import { executeDataForSeoCompetitiveRequest } from "@/lib/dataforseo/client";

const grant = {
  id: "grant-1",
  apiKey: { encryptedLogin: "login", encryptedPassword: "password" },
  providerCredential: null,
};

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("raw DataForSEO competitive transport", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findFirst.mockResolvedValue(grant);
    vi.stubGlobal("fetch", vi.fn());
  });

  it.each([
    [
      "Maps",
      {
        kind: "maps" as const, keyword: "coffee", device: "mobile" as const,
        languageCode: "en", latitude: 40, longitude: -70, zoom: 12, depth: 10,
      },
      "/v3/serp/google/maps/live/advanced",
      { keyword: "coffee", device: "mobile", language_code: "en", location_coordinate: "40,-70,12z", depth: 10 },
    ],
    [
      "ranked keywords",
      { kind: "ranked_keywords" as const, target: "example.test", languageCode: "en", locationCode: 2840, limit: 4, offset: 2 },
      "/v3/dataforseo_labs/google/ranked_keywords/live",
      { target: "example.test", language_code: "en", location_code: 2840, limit: 4, offset: 2 },
    ],
    [
      "relevant pages",
      { kind: "relevant_pages" as const, target: "example.test", languageCode: "fr", locationCode: 2250, limit: 3, offset: 0 },
      "/v3/dataforseo_labs/google/relevant_pages/live",
      { target: "example.test", language_code: "fr", location_code: 2250, limit: 3, offset: 0 },
    ],
  ])("sends exactly one validated %s task and preserves raw result, task id and cost", async (_label, request, endpoint, taskBody) => {
    const raw = {
      status_code: 20000,
      tasks: [{ id: "task-123", status_code: 20000, cost: 0.012345, result: [{ raw: "provider row" }] }],
    };
    vi.mocked(fetch).mockResolvedValueOnce(response(raw));

    const result = await executeDataForSeoCompetitiveRequest("project-1", request);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetch).mock.calls[0][0]).toBe(`https://api.dataforseo.com${endpoint}`);
    const init = vi.mocked(fetch).mock.calls[0][1];
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual([taskBody]);
    expect(result).toEqual({
      kind: "response",
      rawResponse: raw,
      taskResult: raw.tasks[0].result,
      providerTaskId: "task-123",
      costMicros: 12_345,
    });
  });

  it("returns refused distinctly when the provider rejects the HTTP request", async () => {
    const raw = { message: "unauthorized" };
    vi.mocked(fetch).mockResolvedValueOnce(response(raw, 401));
    const result = await executeDataForSeoCompetitiveRequest("project-1", {
      kind: "ranked_keywords", target: "example.test", languageCode: "en", locationCode: 2840, limit: 1, offset: 0,
    });
    expect(result).toEqual({
      kind: "refused", rawResponse: raw, taskResult: null, providerTaskId: null, costMicros: null,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([429, 503])("does not retry a competitive request after HTTP %s", async (status) => {
    vi.mocked(fetch).mockResolvedValueOnce(response({ message: "temporarily refused" }, status));
    const result = await executeDataForSeoCompetitiveRequest("project-1", {
      kind: "maps", keyword: "coffee", device: "desktop", languageCode: "en",
      latitude: 40, longitude: -70, zoom: 12, depth: 5,
    });
    expect(result.kind).toBe("refused");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("preserves a billable response even when task/result fields are missing", async () => {
    const raw = { status_code: 20000, cost: 0.002, tasks: [{ status_code: 20000 }] };
    vi.mocked(fetch).mockResolvedValueOnce(response(raw));
    const result = await executeDataForSeoCompetitiveRequest("project-1", {
      kind: "relevant_pages", target: "example.test", languageCode: "en", locationCode: 2840, limit: 1, offset: 0,
    });
    expect(result).toEqual({
      kind: "response", rawResponse: raw, taskResult: null, providerTaskId: null, costMicros: 2_000,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("preserves malformed task status and result instead of dropping billable data", async () => {
    const raw = {
      status_code: 20000,
      tasks: [{ id: "task-malformed", status_code: "invalid", cost: "0.004", result: "not-an-array" }],
    };
    vi.mocked(fetch).mockResolvedValueOnce(response(raw));
    const result = await executeDataForSeoCompetitiveRequest("project-1", {
      kind: "ranked_keywords", target: "example.test", languageCode: "en", locationCode: 2840, limit: 1, offset: 0,
    });
    expect(result).toEqual({
      kind: "response",
      rawResponse: raw,
      taskResult: "not-an-array",
      providerTaskId: "task-malformed",
      costMicros: 4_000,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("distinguishes an HTTP-success malformed body from a refused request", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response("{invalid-json", { status: 200 }));
    const result = await executeDataForSeoCompetitiveRequest("project-1", {
      kind: "maps", keyword: "coffee", device: "desktop", languageCode: "en",
      latitude: 40, longitude: -70, zoom: 12, depth: 5,
    });
    expect(result).toEqual({
      kind: "response", rawResponse: "{invalid-json", taskResult: null, providerTaskId: null, costMicros: null,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([null, {}])("preserves successful HTTP with missing root status: %j", async (raw) => {
    vi.mocked(fetch).mockResolvedValueOnce(response(raw));
    const result = await executeDataForSeoCompetitiveRequest("project-1", {
      kind: "ranked_keywords", target: "example.test", languageCode: "en", locationCode: 2840, limit: 1, offset: 0,
    });
    expect(result).toEqual({
      kind: "response", rawResponse: raw, taskResult: null, providerTaskId: null, costMicros: null,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("preserves provider task metadata and cost when the top-level response refuses", async () => {
    const raw = {
      status_code: 40000,
      cost: 0.006,
      tasks: [{ id: "task-top-refusal", result: [{ detail: "raw provider detail" }] }],
    };
    vi.mocked(fetch).mockResolvedValueOnce(response(raw));
    const result = await executeDataForSeoCompetitiveRequest("project-1", {
      kind: "relevant_pages", target: "example.test", languageCode: "en", locationCode: 2840, limit: 1, offset: 0,
    });
    expect(result).toEqual({
      kind: "refused",
      rawResponse: raw,
      taskResult: raw.tasks[0].result,
      providerTaskId: "task-top-refusal",
      costMicros: 6_000,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("distinguishes explicit task-level refusal while retaining task cost and payload", async () => {
    const raw = {
      status_code: 20000,
      tasks: [{
        id: "task-refused",
        status_code: 40501,
        cost: 0.003,
        result: [{ detail: "task refused" }],
      }],
    };
    vi.mocked(fetch).mockResolvedValueOnce(response(raw));
    const result = await executeDataForSeoCompetitiveRequest("project-1", {
      kind: "ranked_keywords", target: "example.test", languageCode: "en", locationCode: 2840, limit: 1, offset: 0,
    });
    expect(result).toEqual({
      kind: "refused",
      rawResponse: raw,
      taskResult: raw.tasks[0].result,
      providerTaskId: "task-refused",
      costMicros: 3_000,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
