import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  user: vi.fn(),
  owns: vi.fn(),
  findTask: vi.fn(),
  article: vi.fn(),
  page: vi.fn(),
}));

vi.mock("@/lib/session-helper", () => ({ getUserIdFromCookies: mocks.user }));
vi.mock("@/lib/auth/research-action-access", () => ({ userOwnsAgentTask: mocks.owns }));
vi.mock("@/lib/db", () => ({ db: { agentTask: { findUnique: mocks.findTask } } }));
vi.mock("@/lib/agent-tasks/wix-article", () => ({ approveAndPublishWixArticle: mocks.article }));
vi.mock("@/lib/agent-tasks/wix-page", () => ({ approveAndDeliverWixPage: mocks.page }));
vi.mock("@/lib/research/service", () => ({
  ResearchServiceError: class ResearchServiceError extends Error {
    status = 409;
  },
}));

import { POST } from "@/app/api/agent-tasks/[taskId]/deliver/route";

const context = { params: Promise.resolve({ taskId: "task-1" }) };
const send = (body: unknown) => POST(
  new Request("http://localhost/api/agent-tasks/task-1/deliver", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }),
  context,
);

describe("agent task delivery review versions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.user.mockResolvedValue("owner-1");
    mocks.owns.mockResolvedValue(true);
    mocks.findTask.mockResolvedValue({ kind: "wix_article" });
    mocks.article.mockResolvedValue({ id: "task-1", status: "PUBLISHED" });
    mocks.page.mockResolvedValue({ status: "published", task: { id: "task-1", status: "PUBLISHED" } });
  });

  it.each([undefined, {}, { taskUpdatedAt: "not-a-date", draftUpdatedAt: "2026-12-29T00:00:00Z" }])(
    "rejects an absent or malformed article review version (%j)",
    async (reviewVersion) => {
      const response = await send(reviewVersion === undefined ? {} : { reviewVersion });
      expect(response.status).toBe(400);
      expect(mocks.article).not.toHaveBeenCalled();
    },
  );

  it("rejects parseable timestamps that are not canonical ISO strings", async () => {
    const response = await send({
      reviewVersion: {
        taskUpdatedAt: "2026-12-29",
        draftUpdatedAt: "2026-12-28T23:00:00.000Z",
      },
    });
    expect(response.status).toBe(400);
    expect(mocks.article).not.toHaveBeenCalled();
  });

  it("requires both article timestamps and passes the exact reviewed version", async () => {
    const reviewVersion = {
      taskUpdatedAt: "2026-12-29T00:00:00.000Z",
      draftUpdatedAt: "2026-12-28T23:00:00.000Z",
    };
    const response = await send({ reviewVersion });
    expect(response.status).toBe(200);
    expect(mocks.article).toHaveBeenCalledWith("task-1", "owner-1", reviewVersion);
  });

  it("requires the page digest and forwards page review versions", async () => {
    mocks.findTask.mockResolvedValue({ kind: "wix_page" });
    const reviewVersion = { taskUpdatedAt: "2026-12-29T00:00:00.000Z", pageDigest: "a".repeat(64) };
    const response = await send({ reviewVersion });
    expect(response.status).toBe(200);
    expect(mocks.page).toHaveBeenCalledWith("task-1", "owner-1", reviewVersion);
  });

  it("returns the actual awaiting-target result instead of reporting publication", async () => {
    mocks.findTask.mockResolvedValue({ kind: "wix_page" });
    mocks.page.mockResolvedValue({ status: "awaiting_target", route: "/new-page" });
    const response = await send({
      reviewVersion: { taskUpdatedAt: "2026-12-29T00:00:00.000Z", pageDigest: "a".repeat(64) },
    });
    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({ status: "awaiting_target", route: "/new-page" });
  });

  it("preserves the task's actual failed status", async () => {
    mocks.article.mockResolvedValue({ id: "task-1", status: "FAILED" });
    const response = await send({
      reviewVersion: {
        taskUpdatedAt: "2026-12-29T00:00:00.000Z",
        draftUpdatedAt: "2026-12-28T23:00:00.000Z",
      },
    });
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({ status: "failed" });
  });

  it("returns page delivery failures as 502 with the reported reason", async () => {
    mocks.findTask.mockResolvedValue({ kind: "wix_page" });
    mocks.page.mockResolvedValue({ status: "failed", error: "Wix rejected the packet" });
    const response = await send({
      reviewVersion: { taskUpdatedAt: "2026-12-29T00:00:00.000Z", pageDigest: "b".repeat(64) },
    });
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({
      status: "failed",
      error: "Wix rejected the packet",
    });
  });

  it.each(["sha256:abc", "z".repeat(64), "a".repeat(63)])(
    "rejects non-SHA256 page digests (%s)",
    async (pageDigest) => {
      mocks.findTask.mockResolvedValue({ kind: "wix_page" });
      const response = await send({
        reviewVersion: { taskUpdatedAt: "2026-12-29T00:00:00.000Z", pageDigest },
      });
      expect(response.status).toBe(400);
      expect(mocks.page).not.toHaveBeenCalled();
    },
  );
});
