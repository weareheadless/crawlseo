import { beforeEach, describe, expect, it, vi } from "vitest";

const { db, tx } = vi.hoisted(() => {
  const tx = {
    researchPolicy: { findUnique: vi.fn(), update: vi.fn(), create: vi.fn() },
    siteProfile: { findUnique: vi.fn(), upsert: vi.fn() },
    site: { findUnique: vi.fn() },
  };
  return {
    db: {
      $transaction: vi.fn((fn: (client: typeof tx) => unknown, options?: unknown) => {
        void options;
        return fn(tx);
      }),
      site: { findUnique: vi.fn() },
    },
    tx,
  };
});
vi.mock("@/lib/db", () => ({ db }));

import { GET, POST } from "@/app/api/internal/platform/sites/[siteId]/context/route";

const TOKEN = "test-platform-token";
const request = (body: unknown, token: string | null = TOKEN) =>
  new Request("https://crawlseo.test/api/internal/platform/sites/site-1/context", {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
const params = { params: Promise.resolve({ siteId: "site-1" }) };

describe("platform context write", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.PLATFORM_INTERNAL_TOKEN = TOKEN;
    db.$transaction.mockImplementation((fn: (client: typeof tx) => unknown) => fn(tx));
    tx.site.findUnique.mockResolvedValue({ id: "site-1", projectId: "project-1" });
    tx.researchPolicy.findUnique.mockResolvedValue({ revision: 4, goals: ["old goal"] });
    tx.siteProfile.findUnique.mockResolvedValue({ updatedAt: new Date("2026-01-01"), constraints: { hidden: "keep", goals: ["old goal"], market: "old" } });
    tx.researchPolicy.update.mockResolvedValue({});
    tx.siteProfile.upsert.mockResolvedValue({ updatedAt: new Date("2026-02-02") });
  });

  it("refuses a request without the platform token", async () => {
    const response = await POST(request({ audience: "locals" }, null), params);
    expect(response.status).toBe(401);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("refuses a field it does not own", async () => {
    const response = await POST(request({ audience: "locals", constraints: { hidden: "overwritten" } }), params);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Unsupported field(s): constraints" });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("refuses an empty body", async () => {
    const response = await POST(request({}), params);
    expect(response.status).toBe(400);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("writes the business facts, keeps hidden constraints, and moves goals with the policy", async () => {
    const response = await POST(
      request({
        language: "en",
        audience: "  people in Ghent who live in flats  ",
        market: "Ghent",
        brandVoice: "Warm and plain",
        services: ["houseplants", " repotting "],
        topics: ["plant care"],
        goals: ["be found for plant shop Ghent"],
        competitors: [],
      }),
      params,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      siteId: "site-1",
      profileUpdatedAt: "2026-02-02T00:00:00.000Z",
      policyRevision: 5,
    });

    const [{ update }] = tx.siteProfile.upsert.mock.calls[0] as [{ update: Record<string, unknown> }];
    expect(update).toMatchObject({
      language: "en",
      audience: "people in Ghent who live in flats",
      brandVoice: "Warm and plain",
      services: ["houseplants", "repotting"],
      topics: ["plant care"],
      competitors: [],
    });
    expect(update.constraints).toEqual({ hidden: "keep", goals: ["be found for plant shop Ghent"], market: "Ghent" });

    expect(tx.researchPolicy.update).toHaveBeenCalledWith({
      where: { siteId: "site-1" },
      data: { goals: ["be found for plant shop Ghent"], revision: { increment: 1 } },
    });
  });

  it("does not touch the research policy when no goals are sent", async () => {
    const response = await POST(request({ audience: "locals" }), params);
    expect(response.status).toBe(200);
    expect(tx.researchPolicy.update).not.toHaveBeenCalled();
    expect(tx.researchPolicy.create).not.toHaveBeenCalled();
  });

  it("creates the profile and the policy when the site has neither yet", async () => {
    tx.siteProfile.findUnique.mockResolvedValue(null);
    tx.researchPolicy.findUnique.mockResolvedValue(null);
    const response = await POST(request({ audience: "locals", goals: ["get enquiries"] }), params);
    expect(response.status).toBe(200);
    expect(tx.siteProfile.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: expect.objectContaining({ siteId: "site-1", projectId: "project-1", audience: "locals" }) }),
    );
    expect(tx.researchPolicy.create).toHaveBeenCalledWith({
      data: { siteId: "site-1", goals: ["get enquiries"], revision: 1 },
    });
  });

  it("rejects a field over its limit instead of storing a half-answer", async () => {
    const response = await POST(request({ audience: "x".repeat(301) }), params);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid audience" });
    expect(tx.siteProfile.upsert).not.toHaveBeenCalled();
  });

  it("still reads the context back", async () => {
    db.site.findUnique.mockResolvedValue({
      id: "site-1",
      domain: "example.com",
      retiredAt: null,
      siteProfile: { language: "en", country: null, audience: "locals", topics: ["care"], services: [], competitors: [], brandVoice: null, updatedAt: new Date("2026-02-02") },
    });
    const response = await GET(new Request("https://crawlseo.test/x", { headers: { authorization: `Bearer ${TOKEN}` } }), params);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ siteId: "site-1", audience: "locals", updatedAt: "2026-02-02T00:00:00.000Z" });
  });
});
