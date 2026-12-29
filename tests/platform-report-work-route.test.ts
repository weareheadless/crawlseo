import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const mockDb = vi.hoisted(() => ({
  $transaction(fn: (tx: unknown) => unknown) { return fn(this); },
  project: { findUnique: vi.fn() },
  site: { findFirst: vi.fn(), findMany: vi.fn() },
  opportunity: { findFirst: vi.fn(), update: vi.fn() },
  opportunityExecution: { create: vi.fn(), findUnique: vi.fn() },
  monthlyInitiative: { findFirst: vi.fn(), update: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ db: mockDb }));

import { POST } from "@/app/api/internal/platform/projects/[projectId]/opportunities/[opportunityId]/work/route";

const original = process.env.PLATFORM_INTERNAL_TOKEN;
const TOKEN = "platform-secret";
const params = { params: Promise.resolve({ projectId: "project-1", opportunityId: "op-1" }) };

function request(body: unknown, token: string | null = TOKEN): Request {
  return new Request("https://crawlseo.test/api/internal/platform/projects/project-1/opportunities/op-1/work", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

const body = {
  siteId: "site-1",
  executorId: "weareheadless-platform",
  workKind: "content",
  status: "delivered",
  note: "Checked after it went live: the change is right.",
  deployedUrl: "https://example.test/pricing",
  idempotencyKey: "weareheadless:idea_run:run-1",
};

beforeEach(() => {
  vi.clearAllMocks();
  process.env.PLATFORM_INTERNAL_TOKEN = TOKEN;
  mockDb.project.findUnique.mockResolvedValue({ id: "project-1" });
  mockDb.site.findFirst.mockResolvedValue({ id: "site-1" });
  mockDb.site.findMany.mockResolvedValue([{ id: "site-1" }]);
  mockDb.opportunity.findFirst.mockResolvedValue({
    id: "op-1", status: "accepted", title: "t", summary: "s", dedupKey: "O3:x", scoreInputs: {}, recommendationDecision: {},
  });
  mockDb.opportunityExecution.findUnique.mockResolvedValue(null);
  mockDb.opportunityExecution.create.mockResolvedValue({ id: "weareheadless:idea_run:run-1" });
  mockDb.opportunity.update.mockResolvedValue({});
});

describe("platform report-work route", () => {
  it("refuses a request without the platform token", async () => {
    const response = await POST(request(body, null), params);
    expect(response.status).toBe(401);
    expect(mockDb.project.findUnique).not.toHaveBeenCalled();
  });

  it("refuses fields the intake does not own", async () => {
    const response = await POST(request({ ...body, statusNote: "x" }), params);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Unsupported field(s): statusNote" });
    expect(mockDb.opportunity.findFirst).not.toHaveBeenCalled();
  });

  it("reports work through the execution intake with the platform's locator and idempotency key", async () => {
    const response = await POST(request(body), params);
    expect(response.status).toBe(200);
    const result = (await response.json()) as { executionId: string; status: string; recorded: Record<string, unknown> };
    expect(result.executionId).toBe("weareheadless:idea_run:run-1");
    expect(result.status).toBe("delivered");
    expect(mockDb.opportunityExecution.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          id: "weareheadless:idea_run:run-1",
          opportunityId: "op-1",
          siteId: "site-1",
          executorKind: "external_agent",
          executorId: "weareheadless-platform",
          workKind: "content",
          resultingStatus: "delivered",
          note: body.note,
          deployedUrl: body.deployedUrl,
        }),
      }),
    );
  });

  it("passes an initiative id through the same route", async () => {
    mockDb.opportunity.findFirst.mockResolvedValue(null);
    mockDb.monthlyInitiative.findFirst.mockResolvedValue({
      id: "op-1",
      key: "recover-pages",
      decision: "pending",
      opportunities: [
        { id: "card-1", status: "accepted", title: "Card one", summary: "s", dedupKey: "O3:x", scoreInputs: {}, recommendationDecision: {} },
      ],
    });
    mockDb.monthlyInitiative.update.mockResolvedValue({});
    const response = await POST(
      request({ ...body, idempotencyKey: "weareheadless:idea_run:run-init" }),
      { params: Promise.resolve({ projectId: "project-1", opportunityId: "op-1" }) },
    );
    expect(response.status).toBe(200);
    const result = (await response.json()) as { initiativeId: string; cardsReported: number; status: string };
    expect(result).toMatchObject({ initiativeId: "op-1", cardsReported: 1, status: "delivered" });
    expect(mockDb.monthlyInitiative.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ decision: "accepted", decidedBy: "weareheadless-platform" }) }),
    );
  });

  it("never replays another site's execution or writes after a collision", async () => {
    mockDb.opportunityExecution.findUnique.mockResolvedValueOnce({
      id: body.idempotencyKey, projectId: "project-1", siteId: "other-site", opportunityId: "op-1",
    });
    const response = await POST(request(body), params);
    expect(response.status).toBe(409);
    expect(mockDb.opportunity.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "op-1", projectId: "project-1", siteId: "site-1", site: { projectId: "project-1", retiredAt: null } },
    }));
    expect(mockDb.opportunityExecution.create).not.toHaveBeenCalled();
    expect(mockDb.opportunity.update).not.toHaveBeenCalled();
  });

  it("maps an intake refusal (for example a detected row) to its status", async () => {
    mockDb.opportunity.findFirst.mockResolvedValue({
      id: "op-1", status: "detected", title: "t", summary: "s", dedupKey: "O3:x", scoreInputs: {}, recommendationDecision: {},
    });
    const response = await POST(request(body), params);
    expect(response.status).toBe(409);
    expect((await response.json()) as { error: string }).toMatchObject({ error: expect.stringMatching(/accept it before reporting/) });
  });

  it("requires an explicit live site on shared projects", async () => {
    mockDb.site.findMany.mockResolvedValueOnce([]);
    const outside = await POST(request(body), params);
    expect(outside.status).toBe(404);
    expect(mockDb.site.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "site-1", projectId: "project-1", retiredAt: null },
    }));

    mockDb.site.findMany.mockResolvedValueOnce([{ id: "site-1" }, { id: "site-2" }]);
    expect((await POST(request({ ...body, siteId: undefined }), params)).status).toBe(409);
    expect(mockDb.opportunity.findFirst).not.toHaveBeenCalled();
    const omitted = await POST(request({ ...body, siteId: undefined }), params);
    expect(omitted.status).toBe(200);
    expect(mockDb.site.findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { projectId: "project-1", retiredAt: null }, take: 2,
    }));
  });
});

afterAll(() => {
  if (original === undefined) delete process.env.PLATFORM_INTERNAL_TOKEN;
  else process.env.PLATFORM_INTERNAL_TOKEN = original;
});
