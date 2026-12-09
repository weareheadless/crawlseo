import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  project: { findUnique: vi.fn() },
  site: { findFirst: vi.fn() },
  requireConnectorSite: vi.fn(),
  integrationGrant: { findMany: vi.fn() },
  analyticsSnapshot: { findFirst: vi.fn() },
  keyword: { findMany: vi.fn(), count: vi.fn() },
  page: { findMany: vi.fn(), count: vi.fn() },
  $queryRaw: vi.fn(),
  syncRun: { findFirst: vi.fn() },
}));

vi.mock("@/lib/db", () => ({ db: mocks }));
vi.mock("@/lib/connectors/service", () => ({
  requireConnectorSite: mocks.requireConnectorSite,
  ConnectorError: class ConnectorError extends Error {
    constructor(message: string, readonly status = 400) { super(message); }
  },
}));

import { getPlatformAnalytics } from "@/lib/connectors/analytics";
import { GET } from "@/app/api/internal/platform/projects/[projectId]/analytics/route";

const TOKEN = "test-platform-token";
const params = { params: Promise.resolve({ projectId: "project-1" }) };
const request = (query = "", token: string | null = TOKEN) =>
  new Request(`https://crawlseo.test/api/internal/platform/projects/project-1/analytics${query}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

describe("platform analytics read", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.PLATFORM_INTERNAL_TOKEN = TOKEN;
    mocks.project.findUnique.mockResolvedValue({ id: "project-1", workspaceId: "workspace-1" });
    mocks.site.findFirst.mockResolvedValue({ id: "site-oldest" });
    mocks.requireConnectorSite.mockResolvedValue({ id: "site-oldest", connectorBinding: { status: "ACTIVE" } });
    mocks.integrationGrant.findMany.mockResolvedValue([]);
    mocks.analyticsSnapshot.findFirst.mockResolvedValue(null);
    mocks.keyword.findMany.mockResolvedValue([]);
    mocks.keyword.count.mockResolvedValue(0);
    mocks.page.findMany.mockResolvedValue([]);
    mocks.page.count.mockResolvedValue(0);
    // Every aggregate answers with an empty window unless a test says otherwise.
    mocks.$queryRaw.mockImplementation((strings: TemplateStringsArray) => {
      const sql = strings.join(" ");
      if (sql.includes("COUNT(DISTINCT")) return Promise.resolve([{ count: 0 }]);
      if (sql.includes("GROUP BY")) return Promise.resolve([]);
      return Promise.resolve([{ clicks: 0, impressions: 0, position: null }]);
    });
    mocks.syncRun.findFirst.mockResolvedValue(null);
  });

  it("refuses a request without the platform token before reading anything", async () => {
    const response = await GET(request("", null), params);
    expect(response.status).toBe(401);
    expect(mocks.project.findUnique).not.toHaveBeenCalled();
  });

  it("refuses a query field it does not support", async () => {
    const response = await GET(request("?days=28"), params);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Unsupported analytics query parameter" });
  });

  it("reads the project's oldest site with the same ownership rules as the board", async () => {
    const result = await getPlatformAnalytics("project-1", { startDate: "2026-11-01", endDate: "2026-11-28" });
    expect(mocks.site.findFirst).toHaveBeenCalledWith({ where: { projectId: "project-1" }, orderBy: { createdAt: "asc" }, select: { id: true } });
    expect(mocks.requireConnectorSite).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "project-1", workspaceId: "workspace-1", scopes: ["connector:read"] }),
      "site-oldest",
    );
    expect(result.requestedPeriod).toEqual({ startDate: "2026-11-01", endDate: "2026-11-28" });
    expect(result.gsc.status).toBe("missing");
    expect(result.ga4.status).toBe("missing");
  });

  it("reports an unknown project as not found", async () => {
    mocks.project.findUnique.mockResolvedValue(null);
    const response = await GET(request(), params);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Project not found" });
  });

  it("passes the requested range through to the saved observations", async () => {
    const response = await GET(request("?startDate=2026-11-01&endDate=2026-11-28"), params);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.requestedPeriod).toEqual({ startDate: "2026-11-01", endDate: "2026-11-28" });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});
