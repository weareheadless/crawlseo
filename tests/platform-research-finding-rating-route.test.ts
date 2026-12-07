import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { POST as rate } from "@/app/api/internal/platform/sites/[siteId]/research/findings/[findingId]/rating/route";

const original = process.env.PLATFORM_INTERNAL_TOKEN;
beforeEach(() => {
  process.env.PLATFORM_INTERNAL_TOKEN = "platform-secret";
});

const mockDb = vi.hoisted(() => ({
  researchFinding: { findFirst: vi.fn() },
  researchFindingRating: { upsert: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ db: mockDb }));

function request(token: string | undefined, body: unknown, raw = false): Request {
  return new Request("https://crawlseo.test/api/internal/platform/sites/s1/research/findings/f1/rating", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: raw ? (body as string) : JSON.stringify(body),
  });
}

const params = Promise.resolve({ siteId: "s1", findingId: "f1" });

describe("platform research finding rating endpoint", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.researchFinding.findFirst.mockResolvedValue({ id: "f1" });
    mockDb.researchFindingRating.upsert.mockResolvedValue({ id: "r1" });
  });

  it("refuses a request without the platform token", async () => {
    const response = await rate(request(undefined, { rating: "relevant" }), { params });
    expect(response.status).toBe(401);
    expect(mockDb.researchFindingRating.upsert).not.toHaveBeenCalled();
  });

  it("refuses a rating outside the enum", async () => {
    const response = await rate(request("platform-secret", { rating: "maybe" }), { params });
    expect(response.status).toBe(400);
    expect(mockDb.researchFindingRating.upsert).not.toHaveBeenCalled();
  });

  it("refuses a reason longer than 500 characters", async () => {
    const response = await rate(request("platform-secret", { rating: "ignored", reason: "x".repeat(501) }), { params });
    expect(response.status).toBe(400);
    expect(mockDb.researchFindingRating.upsert).not.toHaveBeenCalled();
  });

  it("refuses a reason that is not a string or null", async () => {
    const response = await rate(request("platform-secret", { rating: "ignored", reason: 12 }), { params });
    expect(response.status).toBe(400);
  });

  it("refuses a body that is not JSON", async () => {
    const response = await rate(request("platform-secret", "not json", true), { params });
    expect(response.status).toBe(400);
  });

  it("404s a finding that does not belong to the site", async () => {
    mockDb.researchFinding.findFirst.mockResolvedValue(null);
    const response = await rate(request("platform-secret", { rating: "relevant" }), { params });
    expect(response.status).toBe(404);
    // The scope is checked against the site's runs, not taken from the body.
    expect(mockDb.researchFinding.findFirst).toHaveBeenCalledWith({
      where: { id: "f1", run: { siteId: "s1" } },
      select: { id: true },
    });
    expect(mockDb.researchFindingRating.upsert).not.toHaveBeenCalled();
  });

  it("stores the judgement and returns the stored rating", async () => {
    const response = await rate(
      request("platform-secret", { rating: "ignored", reason: "  pas notre marché  " }),
      { params },
    );
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body).toEqual({ ok: true, findingId: "f1", rating: "ignored" });
    expect(mockDb.researchFindingRating.upsert).toHaveBeenCalledWith({
      where: { findingId: "f1" },
      create: { findingId: "f1", siteId: "s1", rating: "ignored", reason: "pas notre marché" },
      update: { siteId: "s1", rating: "ignored", reason: "pas notre marché" },
    });
  });

  it("stores a null reason when none is given", async () => {
    await rate(request("platform-secret", { rating: "relevant" }), { params });
    expect(mockDb.researchFindingRating.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: expect.objectContaining({ rating: "relevant", reason: null }) }),
    );
  });

  it("treats an empty reason as no reason", async () => {
    await rate(request("platform-secret", { rating: "relevant", reason: "   " }), { params });
    expect(mockDb.researchFindingRating.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: expect.objectContaining({ reason: null }) }),
    );
  });
});

afterAll(() => {
  process.env.PLATFORM_INTERNAL_TOKEN = original;
});
