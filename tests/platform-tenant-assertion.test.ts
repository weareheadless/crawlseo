import { generateKeyPairSync, sign as nodeSign, type KeyObject } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  project: { findUnique: vi.fn(), findMany: vi.fn() },
  site: { findFirst: vi.fn(), findMany: vi.fn() },
  opportunity: { findMany: vi.fn() },
  board: vi.fn(),
  analytics: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: { project: mocks.project, site: mocks.site, opportunity: mocks.opportunity },
}));
vi.mock("@/lib/opportunities/board", () => ({ readOpportunityBoard: mocks.board }));
vi.mock("@/lib/connectors/analytics", () => ({ getPlatformAnalytics: mocks.analytics }));
vi.mock("@/lib/connectors/service", () => ({
  ConnectorError: class ConnectorError extends Error {
    constructor(message: string, readonly status = 400) {
      super(message);
    }
  },
}));

import { GET as opportunities } from "@/app/api/internal/platform/projects/[projectId]/opportunities/route";
import { GET as analytics } from "@/app/api/internal/platform/projects/[projectId]/analytics/route";
import { clearTenantAssertionJwksCache } from "@/lib/platform/internal-auth";

const PLATFORM_TOKEN = "platform-token";
const GATEWAY_TOKEN = "workspace-gateway-token";
const JWKS_URL = "https://platform.test/.well-known/tenant-assertions/jwks.json";
const PROJECT = "project-1";
const SITE = "site-oldest";

type KeyPair = {
  privateKey: KeyObject;
  publicJwk: Record<string, unknown>;
};

function newKey(kid: string): KeyPair {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const publicJwk = pair.publicKey.export({ format: "jwk" }) as Record<string, unknown>;
  return { privateKey: pair.privateKey, publicJwk: { ...publicJwk, kid } };
}

function b64url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

function signAssertion(
  key: KeyPair,
  claims: Record<string, unknown>,
  kid = "key-1",
  alg = "ES256",
): string {
  const header = b64url(JSON.stringify({ alg, kid }));
  const payload = b64url(JSON.stringify(claims));
  const signingInput = `${header}.${payload}`;
  const signature = nodeSign("sha256", Buffer.from(signingInput), {
    key: key.privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${b64url(signature)}`;
}

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: "https://app.weareheadless.com",
    sub: "cust-1",
    aud: "crawlseo",
    scope: "read write",
    iat: now,
    exp: now + 300,
    jti: "jti-1",
    editorial_tenant: "cust-1",
    crawlseo_projects: [PROJECT],
    crawlseo_sites: [SITE],
    ...overrides,
  };
}

const params = { params: Promise.resolve({ projectId: PROJECT }) };

function request(path: "opportunities" | "analytics", headers: Record<string, string>): Request {
  return new Request(`https://crawlseo.test/api/internal/platform/projects/${PROJECT}/${path}`, {
    method: "GET",
    headers,
  });
}

function gatewayHeaders(assertion: string | null, token = GATEWAY_TOKEN): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    ...(assertion === null ? {} : { "x-tenant-assertion": assertion }),
  };
}

let key: KeyPair;
let publishedKeys: Record<string, unknown>[];
let fetchCalls: number;

beforeEach(() => {
  vi.clearAllMocks();
  clearTenantAssertionJwksCache();
  process.env.PLATFORM_INTERNAL_TOKEN = PLATFORM_TOKEN;
  process.env.WORKSPACE_GATEWAY_TOKEN = GATEWAY_TOKEN;
  process.env.TENANT_ASSERTION_JWKS_URL = JWKS_URL;
  key = newKey("key-1");
  publishedKeys = [key.publicJwk];
  fetchCalls = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      expect(String(url)).toBe(JWKS_URL);
      fetchCalls += 1;
      return new Response(JSON.stringify({ keys: publishedKeys }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  mocks.project.findUnique.mockResolvedValue({ id: PROJECT });
  // By default the subject owns nothing under platform:<sub>, so membership is the claims' alone.
  mocks.project.findMany.mockResolvedValue([]);
  mocks.site.findFirst.mockResolvedValue({ id: SITE });
  mocks.opportunity.findMany.mockResolvedValue([]);
  mocks.board.mockResolvedValue({ opportunities: [], matched: 0, counts: {}, nextCursor: null });
  mocks.analytics.mockResolvedValue({ requestedPeriod: {} });
});

afterEach(() => {
  vi.unstubAllGlobals();
  clearTenantAssertionJwksCache();
});

describe("platform routes keep accepting the platform token", () => {
  it("answers both routes for PLATFORM_INTERNAL_TOKEN without an assertion", async () => {
    const headers = { authorization: `Bearer ${PLATFORM_TOKEN}` };
    expect((await opportunities(request("opportunities", headers), params)).status).toBe(200);
    expect((await analytics(request("analytics", headers), params)).status).toBe(200);
    expect(fetchCalls).toBe(0);
  });
});

describe("tenant gateway caller", () => {
  it("accepts a valid assertion for its own project and site on both routes", async () => {
    const headers = gatewayHeaders(signAssertion(key, claims()));
    const opp = await opportunities(request("opportunities", headers), params);
    expect(opp.status).toBe(200);
    expect(opp.headers.get("cache-control")).toBe("no-store");
    const ana = await analytics(request("analytics", headers), params);
    expect(ana.status).toBe(200);
  });

  it("refuses a missing, malformed or wrongly signed assertion", async () => {
    const valid = signAssertion(key, claims());
    const cases: (string | null)[] = [
      null,
      "not-a-jwt",
      `${valid}tampered`,
      signAssertion(key, claims({ aud: "editorial" })),
      signAssertion(key, claims({ iss: "https://elsewhere.test" })),
      signAssertion(key, claims({ exp: Math.floor(Date.now() / 1000) - 120 })),
      signAssertion(key, claims(), "unknown-kid"),
      signAssertion(key, claims(), "key-1", "RS256"),
    ];
    for (const assertion of cases) {
      const headers = gatewayHeaders(assertion);
      expect((await opportunities(request("opportunities", headers), params)).status).toBe(401);
      expect((await analytics(request("analytics", headers), params)).status).toBe(401);
    }
  });

  it("refuses a wrong gateway token and a wrong bearer", async () => {
    const assertion = signAssertion(key, claims());
    expect((await opportunities(request("opportunities", gatewayHeaders(assertion, "nope")), params)).status).toBe(401);
    expect((await analytics(request("analytics", { authorization: "Bearer nope", "x-tenant-assertion": assertion }), params)).status).toBe(401);
  });

  it("refuses a write-only assertion on these read routes", async () => {
    const headers = gatewayHeaders(signAssertion(key, claims({ scope: "write" })));
    expect((await opportunities(request("opportunities", headers), params)).status).toBe(403);
    expect((await analytics(request("analytics", headers), params)).status).toBe(403);
  });

  it("refuses a project that is not in the assertion's crawlseo_projects", async () => {
    const headers = gatewayHeaders(signAssertion(key, claims({ crawlseo_projects: ["other-project"] })));
    expect((await opportunities(request("opportunities", headers), params)).status).toBe(403);
    expect(mocks.project.findUnique).not.toHaveBeenCalled();
    expect((await analytics(request("analytics", headers), params)).status).toBe(403);
    expect(mocks.analytics).not.toHaveBeenCalled();
  });

  it("refuses a site that is not in the assertion's crawlseo_sites", async () => {
    const headers = gatewayHeaders(signAssertion(key, claims({ crawlseo_sites: ["other-site"] })));
    expect((await opportunities(request("opportunities", headers), params)).status).toBe(403);
    expect(mocks.board).not.toHaveBeenCalled();
    expect((await analytics(request("analytics", headers), params)).status).toBe(403);
    expect(mocks.analytics).not.toHaveBeenCalled();
  });

  it("checks gateway membership against the exact native project and site, not the oldest site", async () => {
    const externalProject = "platform:cust-1";
    const exactParams = { params: Promise.resolve({ projectId: externalProject }) };
    const selected = "site-selected";
    mocks.project.findMany.mockImplementation(async ({ where }) =>
      where.retiredAt === null ? [{ id: PROJECT }] : []);
    mocks.site.findMany.mockResolvedValue([{ id: selected }]);
    const read = (overrides: Record<string, unknown>) => analytics(
      new Request(`https://crawlseo.test/api/internal/platform/projects/${externalProject}/analytics?siteId=${externalProject}:selected`, {
        headers: gatewayHeaders(signAssertion(key, claims(overrides))),
      }),
      exactParams,
    );
    expect((await read({})).status).toBe(403); // The original assertion grants only the oldest site.
    expect((await read({ crawlseo_projects: [], crawlseo_sites: [selected] })).status).toBe(403);
    expect(mocks.analytics).not.toHaveBeenCalled();
    expect((await read({ crawlseo_sites: [selected] })).status).toBe(200);
    expect(mocks.analytics).toHaveBeenCalledWith(PROJECT, { startDate: undefined, endDate: undefined }, selected);
    expect(mocks.site.findFirst).not.toHaveBeenCalled();
  });

  it("accepts the subject's own project and site without CrawlSEO ids in the assertion", async () => {
    mocks.project.findMany.mockResolvedValue([{ id: PROJECT, sites: [{ id: SITE, siteRef: "site-ref-1" }] }]);
    const headers = gatewayHeaders(signAssertion(key, claims({ crawlseo_projects: [], crawlseo_sites: [] })));
    expect((await opportunities(request("opportunities", headers), params)).status).toBe(200);
    expect((await analytics(request("analytics", headers), params)).status).toBe(200);
    expect(mocks.project.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { externalProjectId: "platform:cust-1" } }),
    );
  });

  it("does not let a subject reach another customer's project", async () => {
    mocks.project.findMany.mockResolvedValue([{ id: "someone-elses", sites: [] }]);
    const headers = gatewayHeaders(signAssertion(key, claims({ crawlseo_projects: [], crawlseo_sites: [] })));
    expect((await opportunities(request("opportunities", headers), params)).status).toBe(403);
  });

  it("allows sixty seconds of expiry skew", async () => {
    const now = Math.floor(Date.now() / 1000);
    const inside = gatewayHeaders(signAssertion(key, claims({ exp: now - 30 })));
    expect((await opportunities(request("opportunities", inside), params)).status).toBe(200);
    const outside = gatewayHeaders(signAssertion(key, claims({ exp: now - 120 })));
    expect((await opportunities(request("opportunities", outside), params)).status).toBe(401);
  });

  it("caches the JWKS and refetches once on an unknown kid", async () => {
    const first = gatewayHeaders(signAssertion(key, claims()));
    expect((await opportunities(request("opportunities", first), params)).status).toBe(200);
    expect((await opportunities(request("opportunities", first), params)).status).toBe(200);
    expect(fetchCalls).toBe(1);

    const rotated = newKey("key-2");
    publishedKeys = [key.publicJwk, rotated.publicJwk];
    const second = gatewayHeaders(signAssertion(rotated, claims(), "key-2"));
    expect((await opportunities(request("opportunities", second), params)).status).toBe(200);
    expect(fetchCalls).toBe(2);

    const unknown = gatewayHeaders(signAssertion(rotated, claims(), "key-9"));
    expect((await opportunities(request("opportunities", unknown), params)).status).toBe(401);
    expect(fetchCalls).toBe(3);
  });
});
