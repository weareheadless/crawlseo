import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  project: { findUnique: vi.fn(), findMany: vi.fn() },
  site: { findFirst: vi.fn(), findMany: vi.fn() },
  integrationGrant: { findMany: vi.fn() },
  analyticsSnapshot: { findFirst: vi.fn() },
  $queryRaw: vi.fn(),
  syncRun: { findFirst: vi.fn() },
}));

vi.mock("@/lib/db", () => ({ db: mocks }));

import { getPlatformAnalytics } from "@/lib/connectors/analytics";
import { GET } from "@/app/api/internal/platform/projects/[projectId]/analytics/route";

const TOKEN = "test-platform-token";
const params = { params: Promise.resolve({ projectId: "project-1" }) };
const exactParams = { params: Promise.resolve({ projectId: "platform:business-1" }) };
const request = (query = "", token: string | null = TOKEN) =>
  new Request(`https://crawlseo.test/api/internal/platform/projects/project-1/analytics${query}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
const selected = "platform:business-1:selected";
const exactRequest = (siteId = selected) =>
  request(`?${new URLSearchParams({ siteId, startDate: "2026-11-01", endDate: "2026-11-28" })}`);

const sites = [
  { id: "site-oldest", projectId: "project-1", siteRef: "oldest", retiredAt: null, clicks: 100 },
  { id: "site-selected", projectId: "project-1", siteRef: "selected", retiredAt: null, clicks: 2 },
  { id: "site-retired", projectId: "project-1", siteRef: "retired", retiredAt: new Date(), clicks: 300 },
  { id: "site-foreign", projectId: "project-2", siteRef: "foreign", retiredAt: null, clicks: 400 },
];

describe("platform analytics read", () => {
  afterEach(() => vi.unstubAllEnvs());

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("PLATFORM_INTERNAL_TOKEN", TOKEN);
    mocks.project.findUnique.mockResolvedValue({ id: "project-1", workspaceId: "workspace-1" });
    const projects = [
      { id: "project-1", externalProjectId: "platform:business-1", retiredAt: null },
      { id: "project-2", externalProjectId: "platform:business-2", retiredAt: null },
      { id: "project-retired", externalProjectId: "platform:retired", retiredAt: new Date() },
    ];
    mocks.project.findMany.mockImplementation(async ({ where }) =>
      projects.filter((project) => project.externalProjectId === where.externalProjectId && project.retiredAt === where.retiredAt));
    mocks.site.findMany.mockImplementation(async ({ where }) =>
      sites.filter((site) => site.projectId === where.projectId && site.siteRef === where.siteRef && site.retiredAt === where.retiredAt));
    mocks.site.findFirst.mockImplementation(async ({ where }) => {
      const site = sites.find((candidate) => candidate.projectId === where.projectId
        && (!where.id || candidate.id === where.id)
        && (where.retiredAt === undefined || candidate.retiredAt === where.retiredAt));
      return site ? { ...site, connectorBinding: { status: "ACTIVE" } } : null;
    });
    mocks.integrationGrant.findMany.mockResolvedValue([]);
    mocks.analyticsSnapshot.findFirst.mockResolvedValue(null);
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
    expect(result.siteId).toBe("site-oldest");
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

  it("uses only the selected site's saved evidence, even when an older sibling has evidence", async () => {
    const date = new Date("2026-11-09T00:00:00Z");
    const evidence = (id: string) => sites.find((site) => site.id === id)!;
    mocks.integrationGrant.findMany.mockImplementation(async ({ where }) => ["GOOGLE_ANALYTICS", "GOOGLE_SEARCH_CONSOLE"].map((provider) =>
      ({ id: provider, provider, status: "ACTIVE", connection: { status: "ACTIVE" },
        externalResourceId: `${provider}:${evidence(where.siteId).id}`, updatedAt: date })));
    mocks.analyticsSnapshot.findFirst.mockImplementation(async ({ where }) => ({
      id: `snapshot:${evidence(where.siteId).id}`, data: { current_week: { sessions: evidence(where.siteId).clicks } },
      capturedAt: date, periodStart: date, periodEnd: date,
    }));
    mocks.syncRun.findFirst.mockImplementation(async ({ where }) => ({
      status: "COMPLETED", finishedAt: date, createdAt: date, errorCode: null,
      metadata: { coverage: { startDate: "2026-11-09", endDate: where.siteId === "site-selected" ? "2026-11-10" : "2026-11-11" } },
    }));
    mocks.$queryRaw.mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join(" ");
      const { id, clicks } = evidence(values[strings.findIndex((part) => part.includes('WHERE "siteId" = '))] as string);
      if (sql.includes("COUNT(DISTINCT")) return [{ count: clicks }];
      return [{ date, label: id, clicks, impressions: 2 * clicks, position: 1 }];
    });
    const response = await GET(exactRequest(), exactParams);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json();
    expect(body).toMatchObject({
      schemaVersion: "1.1", projectId: "project-1", siteId: "site-selected",
      requestedPeriod: { startDate: "2026-11-01", endDate: "2026-11-28" },
      ga4: { snapshotId: "snapshot:site-selected", propertyId: "GOOGLE_ANALYTICS:site-selected",
        data: { current_week: { sessions: 2 } }, latestSync: { status: "completed" } },
      gsc: { propertyId: "GOOGLE_SEARCH_CONSOLE:site-selected", coverage: { endDate: "2026-11-10" },
        totals: { clicks: 2 }, terms: { queries: { total: 2 }, pages: { total: 2 } },
        daily: [{ clicks: 2 }], queries: [{ query: "site-selected" }], pages: [{ url: "site-selected" }],
        devices: [{ device: "site-selected" }], countries: [{ country: "site-selected" }], latestSync: { status: "completed" } },
    });
    expect(mocks.site.findFirst).toHaveBeenCalledTimes(1); // Connector ownership/binding check only.
    expect(mocks.syncRun.findFirst).toHaveBeenCalledTimes(3);
    for (const [args] of mocks.syncRun.findFirst.mock.calls) expect(args.where.siteId).toBe("site-selected");
    expect(JSON.stringify(body)).not.toContain("site-oldest");
    expect(await (await GET(request(), exactParams)).json()).toMatchObject({ siteId: "site-oldest", gsc: { totals: { clicks: 100 } } });
  });

  it.each(["", " ", "site-selected", "selected", "platform:business-1", "platform:business-2:foreign",
    "platform:business-1:selected:extra", "platform:business-1:selected "])("rejects malformed selector %j without a lookup", async (siteId) => {
    expect((await GET(exactRequest(siteId), exactParams)).status).toBe(409);
    expect(mocks.project.findMany).not.toHaveBeenCalled();
    expect(mocks.site.findFirst).not.toHaveBeenCalled();
  });

  it("rejects a repeated selector or a native project path with a selector", async () => {
    expect((await GET(request(`?siteId=${selected}&siteId=${selected}`), exactParams)).status).toBe(409);
    expect((await GET(exactRequest(), params)).status).toBe(409);
    expect(mocks.project.findMany).not.toHaveBeenCalled();
  });

  it("never substitutes a sibling for retired, unknown, foreign, or ambiguous mappings", async () => {
    for (const siteRef of ["retired", "unknown", "foreign"]) {
      expect((await GET(exactRequest(`platform:business-1:${siteRef}`), exactParams)).status).toBe(404);
    }
    expect((await GET(exactRequest("platform:retired:selected"),
      { params: Promise.resolve({ projectId: "platform:retired" }) })).status).toBe(404);
    mocks.site.findMany.mockResolvedValueOnce([{ id: "site-selected" }, { id: "duplicate" }]);
    expect((await GET(exactRequest(), exactParams)).status).toBe(409);
    mocks.project.findMany.mockResolvedValueOnce([{ id: "project-1" }, { id: "duplicate" }]);
    expect((await GET(exactRequest(), exactParams)).status).toBe(409);
    expect(mocks.site.findFirst).not.toHaveBeenCalled();
    expect(mocks.$queryRaw).not.toHaveBeenCalled();
  });

  it("keeps the connector binding check and fails if the site disappears after scope resolution", async () => {
    mocks.site.findFirst.mockResolvedValueOnce(null);
    expect((await GET(exactRequest(), exactParams)).status).toBe(404);
    mocks.site.findFirst.mockResolvedValueOnce({ id: "site-selected", connectorBinding: null });
    expect((await GET(exactRequest(), exactParams)).status).toBe(409);
    expect(mocks.$queryRaw).not.toHaveBeenCalled();
  });
});
