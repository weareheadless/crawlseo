import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GET as portfolio } from "@/app/api/internal/portfolio/route";

const originalPlatform = process.env.PLATFORM_INTERNAL_TOKEN;
const originalLegacy = process.env.HELLOADA_PROVISIONING_TOKEN;

const mockDb = vi.hoisted(() => ({ site: { findFirst: vi.fn() } }));
vi.mock("@/lib/db", () => ({ db: mockDb }));

beforeEach(() => {
  mockDb.site.findFirst.mockReset();
  mockDb.site.findFirst.mockResolvedValue(null);
  process.env.PLATFORM_INTERNAL_TOKEN = "platform-secret";
  process.env.HELLOADA_PROVISIONING_TOKEN = "legacy-secret";
});

afterEach(() => {
  if (originalPlatform === undefined) delete process.env.PLATFORM_INTERNAL_TOKEN;
  else process.env.PLATFORM_INTERNAL_TOKEN = originalPlatform;
  if (originalLegacy === undefined) delete process.env.HELLOADA_PROVISIONING_TOKEN;
  else process.env.HELLOADA_PROVISIONING_TOKEN = originalLegacy;
});

function request(auth?: string): Request {
  const headers: Record<string, string> = {};
  if (auth !== undefined) headers.authorization = auth;
  return new Request("https://crawlseo.test/api/internal/portfolio?domains=costa.test", { headers });
}

describe("portfolio endpoint auth", () => {
  it("accepts the platform internal token", async () => {
    const response = await portfolio(request("Bearer platform-secret"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, max-age=60");
    expect(mockDb.site.findFirst).toHaveBeenCalled();
  });

  it("refuses the legacy provisioning token", async () => {
    const response = await portfolio(request("Bearer legacy-secret"));
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mockDb.site.findFirst).not.toHaveBeenCalled();
  });

  it("refuses a wrong token", async () => {
    const response = await portfolio(request("Bearer nope"));
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mockDb.site.findFirst).not.toHaveBeenCalled();
  });

  it("refuses a request without an authorization header", async () => {
    const response = await portfolio(request());
    expect(response.status).toBe(401);
    expect(mockDb.site.findFirst).not.toHaveBeenCalled();
  });

  it("refuses an empty bearer when both env tokens are unset", async () => {
    delete process.env.PLATFORM_INTERNAL_TOKEN;
    delete process.env.HELLOADA_PROVISIONING_TOKEN;
    for (const auth of ["Bearer ", "Bearer", "Bearer    "]) {
      const response = await portfolio(request(auth));
      expect(response.status).toBe(401);
    }
    expect(mockDb.site.findFirst).not.toHaveBeenCalled();
  });
});
