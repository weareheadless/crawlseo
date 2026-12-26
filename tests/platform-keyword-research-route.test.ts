import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const research = vi.hoisted(() => ({
  requestArticleKeywordResearch: vi.fn(),
  listArticleKeywordResearch: vi.fn(),
  getArticleKeywordResearch: vi.fn(),
}));
vi.mock("@/lib/dataforseo/article-research", async (orig) => ({
  ...(await orig<typeof import("@/lib/dataforseo/article-research")>()),
  ...research,
}));
vi.mock("@/lib/platform/platform-ref", () => ({
  resolveProjectId: vi.fn(async (raw: string) => (raw === "platform:acme" ? "project-1" : null)),
}));

import { GET, POST } from "@/app/api/internal/platform/projects/[projectId]/keyword-research/route";
import { GET as GET_RUN } from "@/app/api/internal/platform/projects/[projectId]/keyword-research/[runId]/route";
import { ArticleResearchValidationError } from "@/lib/dataforseo/article-research";

const original = process.env.PLATFORM_INTERNAL_TOKEN;
beforeEach(() => {
  process.env.PLATFORM_INTERNAL_TOKEN = "platform-secret";
  vi.clearAllMocks();
});
afterAll(() => {
  if (original === undefined) delete process.env.PLATFORM_INTERNAL_TOKEN;
  else process.env.PLATFORM_INTERNAL_TOKEN = original;
});

const URL_ = "https://crawlseo.test/api/internal/platform/projects/platform:acme/keyword-research";
const queries = ["a b", "c d", "e f", "g h", "i j"];
function post(body: unknown, token: string | null = "platform-secret", project = "platform:acme") {
  return POST(
    new Request(URL_, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId: project }) },
  );
}

describe("platform keyword research", () => {
  it("rejects a caller without the platform token", async () => {
    expect((await post({ queries, language: "en", country: "us" }, null)).status).toBe(401);
    expect(research.requestArticleKeywordResearch).not.toHaveBeenCalled();
  });

  it("404s an unknown tenant", async () => {
    expect((await post({ queries, language: "en", country: "US" }, "platform-secret", "platform:nobody")).status).toBe(404);
  });

  it("400s a bounded-input violation without reserving a task", async () => {
    expect((await post({ queries: queries.slice(0, 4), language: "en", country: "US" })).status).toBe(400);
    expect(research.requestArticleKeywordResearch).not.toHaveBeenCalled();
  });

  it("reserves the project's task with a deterministic idempotency key", async () => {
    research.requestArticleKeywordResearch.mockResolvedValue({ run_id: "r1", site_id: "s1", status: "requested", existing: false });
    const res = await post({ queries, language: "en", country: "us" });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ run_id: "r1" });
    const input = research.requestArticleKeywordResearch.mock.calls[0][0];
    expect(input).toMatchObject({ projectId: "project-1", country: "US", language: "en", queries });
    expect(input.idempotencyKey).toBe(`platform:en-US:${[...queries].sort().join("|")}`);
  });

  it("answers 200 for a replay and 422 when the policy refuses", async () => {
    research.requestArticleKeywordResearch.mockResolvedValueOnce({ run_id: "r1", site_id: "s1", status: "completed", existing: true });
    expect((await post({ queries, language: "en", country: "US" })).status).toBe(200);
    research.requestArticleKeywordResearch.mockRejectedValueOnce(new ArticleResearchValidationError("Monthly article keyword research allowance is exhausted"));
    const refused = await post({ queries, language: "en", country: "US" });
    expect(refused.status).toBe(422);
    expect((await refused.json()).error).toMatch(/allowance/);
  });

  it("lists runs and reads one run", async () => {
    research.listArticleKeywordResearch.mockResolvedValue({ runs: [] });
    const list = await GET(new Request(URL_, { headers: { authorization: "Bearer platform-secret" } }), {
      params: Promise.resolve({ projectId: "platform:acme" }),
    });
    expect(list.status).toBe(200);
    research.getArticleKeywordResearch.mockResolvedValue({ run_id: "r1", keywords: [] });
    const one = await GET_RUN(new Request(`${URL_}/r1`, { headers: { authorization: "Bearer platform-secret" } }), {
      params: Promise.resolve({ projectId: "platform:acme", runId: "r1" }),
    });
    expect(one.status).toBe(200);
    expect(research.getArticleKeywordResearch).toHaveBeenCalledWith("project-1", "r1");
  });
});
