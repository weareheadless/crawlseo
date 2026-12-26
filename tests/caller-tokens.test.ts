import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { authorizedPlatformRequest, authorizePlatformCaller } from "@/lib/platform/internal-auth";
import { GET as brandRoute } from "@/app/api/internal/sites/[siteId]/brand/route";

const db = vi.hoisted(() => ({
  site: { findUnique: vi.fn(async () => ({ domain: "example.test", retiredAt: null })) },
}));
vi.mock("@/lib/db", () => ({ db }));
vi.mock("@/lib/site/brand", () => ({
  readSiteBrand: vi.fn(async () => ({
    revision: "sha256:brand",
    configured: true,
    brand: { name: "Example" },
    representation: {},
    updatedAt: new Date("2026-12-01T00:00:00Z"),
  })),
}));

const ENV_NAMES = [
  "CICERO_BRAND_TOKEN",
  "INTERNAL_SERVICE_TOKEN",
  "SITE_INTEL_INTERNAL_TOKEN",
  "PLATFORM_INTERNAL_TOKEN",
  "COLLECTOR_CRAWLSEO_TOKEN",
  "EVIDENCE_CRAWLSEO_TOKEN",
  "WORKSPACE_GATEWAY_TOKEN",
] as const;

const original = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]));

beforeEach(() => {
  for (const name of ENV_NAMES) delete process.env[name];
  vi.restoreAllMocks();
});

afterEach(() => {
  for (const name of ENV_NAMES) {
    if (original[name] === undefined) delete process.env[name];
    else process.env[name] = original[name];
  }
});

function req(path: string, token: string | null, method = "GET"): Request {
  return new Request(`https://crawlseo.test${path}`, {
    method,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

describe("brand route caller tokens", () => {
  const brandReq = (token: string) => req("/api/internal/sites/site_1/brand", token);

  it("accepts CICERO_BRAND_TOKEN as caller cicero and logs the caller", async () => {
    process.env.CICERO_BRAND_TOKEN = "brand-token-fake";
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const response = await brandRoute(brandReq("brand-token-fake"), {
      params: Promise.resolve({ siteId: "site_1" }),
    });
    expect(response.status).toBe(200);
    expect(info).toHaveBeenCalledWith(expect.stringContaining("caller=cicero"));
  });

  it("accepts INTERNAL_SERVICE_TOKEN only while it is set", async () => {
    process.env.INTERNAL_SERVICE_TOKEN = "legacy-token-fake";
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const response = await brandRoute(brandReq("legacy-token-fake"), {
      params: Promise.resolve({ siteId: "site_1" }),
    });
    expect(response.status).toBe(200);
    expect(info).toHaveBeenCalledWith(expect.stringContaining("caller=legacy-internal-service"));
  });

  it("accepts SITE_INTEL_INTERNAL_TOKEN only while it is set", async () => {
    process.env.SITE_INTEL_INTERNAL_TOKEN = "site-intel-fake";
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const response = await brandRoute(brandReq("site-intel-fake"), {
      params: Promise.resolve({ siteId: "site_1" }),
    });
    expect(response.status).toBe(200);
    expect(info).toHaveBeenCalledWith(expect.stringContaining("caller=legacy-site-intel"));
  });

  it("rejects a legacy token once its env name is unset", async () => {
    process.env.CICERO_BRAND_TOKEN = "brand-token-fake";
    const response = await brandRoute(brandReq("legacy-token-fake"), {
      params: Promise.resolve({ siteId: "site_1" }),
    });
    expect(response.status).toBe(401);
  });

  it("never allows an anonymous read", async () => {
    const response = await brandRoute(req("/api/internal/sites/site_1/brand", null), {
      params: Promise.resolve({ siteId: "site_1" }),
    });
    expect(response.status).toBe(401);
  });
});

describe("platform caller tokens", () => {
  beforeEach(() => {
    process.env.PLATFORM_INTERNAL_TOKEN = "dashboard-fake";
    process.env.COLLECTOR_CRAWLSEO_TOKEN = "collector-fake";
    process.env.EVIDENCE_CRAWLSEO_TOKEN = "evidence-fake";
    process.env.WORKSPACE_GATEWAY_TOKEN = "gateway-fake";
  });

  it("lets each caller read the routes it uses and logs the matched caller", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);

    expect(authorizedPlatformRequest(req("/api/internal/platform/jobs", "collector-fake"))).toBe(true);
    expect(authorizedPlatformRequest(req("/crawlseo/api/internal/platform/jobs", "collector-fake"))).toBe(true);
    expect(info).toHaveBeenCalledWith(expect.stringContaining("caller=collector"));

    expect(authorizedPlatformRequest(req("/api/internal/platform/projects", "evidence-fake"))).toBe(true);
    expect(authorizedPlatformRequest(req("/api/internal/platform/sites/site_1/context", "evidence-fake"))).toBe(true);
    expect(authorizedPlatformRequest(req("/api/internal/platform/sites/site_1/pages", "evidence-fake"))).toBe(true);
    expect(authorizedPlatformRequest(req("/api/internal/platform/projects/project_1/opportunities", "evidence-fake"))).toBe(true);
    expect(info).toHaveBeenCalledWith(expect.stringContaining("caller=evidence"));

    expect(authorizedPlatformRequest(req("/api/internal/platform/projects/p1/opportunities", "dashboard-fake"))).toBe(true);
    expect(info).toHaveBeenCalledWith(expect.stringContaining("caller=dashboard"));
  });

  it("restricts collector and evidence tokens to their own routes", async () => {
    expect(authorizedPlatformRequest(req("/api/internal/platform/projects", "collector-fake"))).toBe(false);
    expect(authorizedPlatformRequest(req("/api/internal/platform/jobs", "collector-fake", "POST"))).toBe(false);
    expect(authorizedPlatformRequest(req("/api/internal/portfolio", "collector-fake"))).toBe(false);

    expect(authorizedPlatformRequest(req("/api/internal/platform/jobs", "evidence-fake"))).toBe(false);
    expect(authorizedPlatformRequest(req("/api/internal/platform/projects", "evidence-fake", "POST"))).toBe(false);
    expect(authorizedPlatformRequest(req("/api/internal/platform/sites/site_1/research/findings", "evidence-fake"))).toBe(false);
    expect(authorizedPlatformRequest(req("/api/internal/platform/sites/site_1/context/extra", "evidence-fake"))).toBe(false);
    expect(authorizedPlatformRequest(req("/api/internal/platform/projects/project_1/opportunities", "evidence-fake", "POST"))).toBe(false);
    expect(authorizedPlatformRequest(req("/api/internal/platform/projects/project_1/keyword-research", "evidence-fake"))).toBe(false);
  });

  it("keeps the old shared PLATFORM_INTERNAL_TOKEN working for every route during rollout", () => {
    expect(authorizedPlatformRequest(req("/api/internal/platform/jobs", "dashboard-fake"))).toBe(true);
    expect(authorizedPlatformRequest(req("/api/internal/platform/sites/site_1/pages", "dashboard-fake"))).toBe(true);
    expect(authorizedPlatformRequest(req("/api/internal/platform/projects", "dashboard-fake"))).toBe(true);
  });

  it("returns the matched caller from authorizePlatformCaller", async () => {
    const dashboard = await authorizePlatformCaller(
      req("/api/internal/platform/projects/p1/opportunities", "dashboard-fake"),
    );
    expect(dashboard).toMatchObject({ actor: "platform", caller: "dashboard" });

    const collector = await authorizePlatformCaller(
      req("/api/internal/platform/projects/p1/opportunities", "collector-fake"),
    );
    expect(collector).toBeInstanceOf(Response);
    expect((collector as Response).status).toBe(401);
  });
});
