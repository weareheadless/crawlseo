import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  user: vi.fn(),
  owns: vi.fn(),
  findTask: vi.fn(),
  update: vi.fn(),
  task: null as null | { kind: string; status: string; updatedAt: Date },
}));

vi.mock("@/lib/session-helper", () => ({ getUserIdFromCookies: mocks.user }));
vi.mock("@/lib/auth/research-action-access", () => ({ userOwnsAgentTask: mocks.owns }));
vi.mock("@/lib/db", () => ({ db: { agentTask: { findUnique: mocks.findTask } } }));
vi.mock("@/lib/agent-tasks/service", () => ({ updateAgentTask: mocks.update }));
vi.mock("@/lib/research/service", () => ({
  ResearchServiceError: class ResearchServiceError extends Error {
    constructor(message: string, public status: number) { super(message); }
  },
}));

import { GET, PATCH } from "@/app/api/agent-tasks/[taskId]/route";

const context = { params: Promise.resolve({ taskId: "task-1" }) };
const patch = (body: unknown) => PATCH(
  new Request("http://localhost/api/agent-tasks/task-1", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }),
  context,
);
const updatedAt = new Date("2026-12-29T00:00:00.000Z");

describe("agent task GET/PATCH ownership and Wix review fences", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.user.mockResolvedValue("owner-1");
    mocks.owns.mockResolvedValue(true);
    mocks.task = { kind: "wix_page", status: "AWAITING_REVIEW", updatedAt };
    mocks.findTask.mockImplementation(async () => mocks.task);
    mocks.update.mockResolvedValue({ id: "task-1", ...mocks.task });
  });

  it("rechecks ownership on GET", async () => {
    mocks.owns.mockResolvedValue(false);
    const response = await GET(new Request("http://localhost/api/agent-tasks/task-1"), context);
    expect(response.status).toBe(404);
    expect(mocks.findTask).not.toHaveBeenCalled();
  });

  it("allows only a pre-approval Wix page route edit and passes the exact update guard", async () => {
    const response = await patch({ route: "/new-page" });
    expect(response.status).toBe(200);
    expect(mocks.update).toHaveBeenCalledWith("task-1", { route: "/new-page" }, {
      kind: "wix_page",
      status: "AWAITING_REVIEW",
      updatedAt,
    });
  });

  it.each([
    { result: { delivery: { status: "PUBLISHED" } } },
    { publishedUrl: "https://example.test/live" },
    { commitSha: "forged-sha" },
    { bridgeReceiptId: "forged-receipt" },
    { status: "APPROVED" },
    { status: "PUBLISHED" },
    { status: "PUBLISHING" },
    { route: "/new-page", status: "CHANGES_REQUESTED" },
  ])("rejects forged evidence or unsupported Wix task updates: %j", async (body) => {
    const response = await patch(body);
    expect(response.status).toBe(409);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("does not permit route edits for articles or after review", async () => {
    mocks.task = { kind: "wix_article", status: "AWAITING_REVIEW", updatedAt };
    expect((await patch({ route: "/article" })).status).toBe(409);
    mocks.task = { kind: "wix_page", status: "APPROVED", updatedAt };
    expect((await patch({ route: "/page" })).status).toBe(409);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it.each([
    ["wix_page", "AWAITING_REVIEW", "CHANGES_REQUESTED"],
    ["wix_page", "FAILED", "AWAITING_REVIEW"],
    ["wix_article", "FAILED", "READY"],
    ["wix_article", "PUBLISHED", "CLOSED"],
    ["wix_article", "RUNNING", "CANCELLED"],
  ])("keeps the allowed human status action %s %s → %s", async (kind, current, next) => {
    mocks.task = { kind, status: current, updatedAt };
    const response = await patch({ status: next });
    expect(response.status).toBe(200);
    expect(mocks.update).toHaveBeenCalledWith("task-1", { status: next }, {
      kind,
      status: current,
      updatedAt,
    });
  });

  it("rejects all Wix PATCH operations while publishing", async () => {
    mocks.task = { kind: "wix_article", status: "PUBLISHING", updatedAt };
    expect((await patch({ status: "CANCELLED" })).status).toBe(409);
    expect((await patch({ route: "/changed" })).status).toBe(409);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("leaves generic task updates available for other task kinds, with a race guard", async () => {
    mocks.task = { kind: "code_sync", status: "AWAITING_REVIEW", updatedAt };
    const response = await patch({ result: { detail: "operator note" } });
    expect(response.status).toBe(200);
    expect(mocks.update).toHaveBeenCalledWith("task-1", { result: { detail: "operator note" } }, {
      kind: "code_sync",
      status: "AWAITING_REVIEW",
      updatedAt,
    });
  });
});
