import { IntegrationProvider, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { ConnectorError, requireConnectorSite } from "@/lib/connectors/service";
import type { ServicePrincipalContext } from "@/lib/auth/service-credentials";
import { z } from "zod";

/**
 * How many terms a list carries. The list is a ranking, never the source of a total: totals and
 * the daily series are aggregated over every row in the window (see `windowTotals`).
 */
const TOP_LIMIT = 100;
const MAX_RANGE_DAYS = 366;
type DateRange = { startDate: string; endDate: string };

function validDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00.000Z`))
    && new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value;
}

function dateRange(input?: Partial<DateRange>): DateRange {
  if (Boolean(input?.startDate) !== Boolean(input?.endDate)) throw new ConnectorError("startDate and endDate must be provided together");
  if (input?.startDate && input.endDate) {
    if (!validDate(input.startDate) || !validDate(input.endDate) || input.startDate > input.endDate) throw new ConnectorError("Analytics date range is invalid");
    const days = (Date.parse(`${input.endDate}T00:00:00.000Z`) - Date.parse(`${input.startDate}T00:00:00.000Z`)) / 86_400_000 + 1;
    if (days > MAX_RANGE_DAYS) throw new ConnectorError(`Analytics date range cannot exceed ${MAX_RANGE_DAYS} days`);
    return { startDate: input.startDate, endDate: input.endDate };
  }
  const end = new Date();
  end.setUTCDate(end.getUTCDate() - 1);
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - 89);
  return { startDate: start.toISOString().slice(0, 10), endDate: end.toISOString().slice(0, 10) };
}

type WindowTotals = { clicks: number; impressions: number; position: number | null };
type WindowDay = { date: Date; clicks: number; impressions: number };
type TermRow = { label: string; clicks: number; impressions: number; position: number | null };
type DimensionRow = { label: string; clicks: number; impressions: number };

const EMPTY_TOTALS: WindowTotals = { clicks: 0, impressions: 0, position: null };

/**
 * Sums over the whole window, never over a bounded list.
 *
 * The read used to take the newest 500 rows and let the caller add them up. A 28-day window then
 * reported the last two days of clicks as the month's total — a site with 216 clicks in 28 days
 * showed 32 — and the "top queries" table was the newest day's rows in alphabetical order, not a
 * ranking. A list may be bounded; a total may not.
 *
 * Clicks and impressions are summed over the page dimension, which Google reports completely.
 * The query dimension omits queries Google withholds, so a query total is always smaller than the
 * page total for the same window and is never used as the site's number.
 *
 * `position` is the impression-weighted average, which is the number Google reports as average
 * position; an unweighted mean over page-days would let a page with two impressions move it.
 */
async function windowTotals(siteId: string, start: Date, end: Date, source: "Page" | "Keyword") {
  const table = Prisma.raw(`"${source}"`);
  const [row] = await db.$queryRaw<WindowTotals[]>`
    SELECT COALESCE(SUM("clicks"), 0)::int AS "clicks",
           COALESCE(SUM("impressions"), 0)::int AS "impressions",
           CASE WHEN SUM("impressions") > 0
             THEN SUM("position" * "impressions") / SUM("impressions")
             ELSE NULL END AS "position"
    FROM ${table}
    WHERE "siteId" = ${siteId} AND "date" >= ${start} AND "date" <= ${end}`;
  return row ?? EMPTY_TOTALS;
}

async function windowDaily(siteId: string, start: Date, end: Date, source: "Page" | "Keyword") {
  const table = Prisma.raw(`"${source}"`);
  return db.$queryRaw<WindowDay[]>`
    SELECT "date",
           SUM("clicks")::int AS "clicks",
           SUM("impressions")::int AS "impressions"
    FROM ${table}
    WHERE "siteId" = ${siteId} AND "date" >= ${start} AND "date" <= ${end}
    GROUP BY "date"
    ORDER BY "date" ASC`;
}

/** The ranking, aggregated over the window: one row per term, ordered by the clicks it earned. */
async function topTerms(siteId: string, start: Date, end: Date, source: "Page" | "Keyword") {
  const table = Prisma.raw(`"${source}"`);
  const column = Prisma.raw(source === "Page" ? '"url"' : '"query"');
  return db.$queryRaw<TermRow[]>`
    SELECT ${column} AS "label",
           SUM("clicks")::int AS "clicks",
           COALESCE(SUM("impressions"), 0)::int AS "impressions",
           CASE WHEN SUM("impressions") > 0
             THEN SUM("position" * "impressions") / SUM("impressions")
             ELSE NULL END AS "position"
    FROM ${table}
    WHERE "siteId" = ${siteId} AND "date" >= ${start} AND "date" <= ${end}
    GROUP BY ${column}
    ORDER BY "clicks" DESC, "impressions" DESC, "label" ASC
    LIMIT ${TOP_LIMIT}`;
}

/** Clicks per device or country over the window; the query dimension carries both. */
async function dimensionClicks(siteId: string, start: Date, end: Date, column: "device" | "country") {
  const field = Prisma.raw(`"${column}"`);
  return db.$queryRaw<DimensionRow[]>`
    SELECT ${field} AS "label",
           SUM("clicks")::int AS "clicks",
           COALESCE(SUM("impressions"), 0)::int AS "impressions"
    FROM "Keyword"
    WHERE "siteId" = ${siteId} AND "date" >= ${start} AND "date" <= ${end}
    GROUP BY ${field}
    ORDER BY "clicks" DESC, "label" ASC`;
}

/** How many distinct terms the window holds, so a bounded list can say what it left out. */
async function termCount(siteId: string, start: Date, end: Date, source: "Page" | "Keyword") {
  const table = Prisma.raw(`"${source}"`);
  const column = Prisma.raw(source === "Page" ? '"url"' : '"query"');
  const [row] = await db.$queryRaw<{ count: number }[]>`
    SELECT COUNT(DISTINCT ${column})::int AS "count"
    FROM ${table}
    WHERE "siteId" = ${siteId} AND "date" >= ${start} AND "date" <= ${end}`;
  return row?.count ?? 0;
}

type SyncRun = { status: string; finishedAt: Date | null; createdAt: Date; errorCode: string | null; metadata: unknown };
function syncHealth(run: SyncRun | null) {
  return { status: run ? run.status.toLowerCase() : "none", observedAt: run?.finishedAt?.toISOString() ?? run?.createdAt.toISOString() ?? null,
    errorCode: run?.status === "FAILED" ? run.errorCode : null };
}

function runCoverage(run: SyncRun | null) {
  const metadata = run?.metadata && typeof run.metadata === "object" && !Array.isArray(run.metadata)
    ? run.metadata as Record<string, unknown> : {};
  const value = metadata.coverage;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const coverage = value as Record<string, unknown>;
  return typeof coverage.startDate === "string" && validDate(coverage.startDate)
    && typeof coverage.endDate === "string" && validDate(coverage.endDate) && coverage.startDate <= coverage.endDate
    ? { startDate: coverage.startDate, endDate: coverage.endDate } : null;
}

function snapshotCoverage(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const coverage = value as Record<string, unknown>;
  return typeof coverage.startDate === "string" && validDate(coverage.startDate)
    && typeof coverage.endDate === "string" && validDate(coverage.endDate) && coverage.startDate <= coverage.endDate
    ? { startDate: coverage.startDate, endDate: coverage.endDate } : null;
}

function connectionState(grant: Grant | undefined, ambiguous = false) {
  if (ambiguous) return { status: "ambiguous", lastSuccessfulAt: null, errorCode: "MULTIPLE_GOOGLE_GRANTS" };
  if (!grant) return { status: "unconnected", lastSuccessfulAt: null, errorCode: null };
  const connectionStatus = grant.connection.status;
  const revoked = grant.status === "REVOKED" || connectionStatus === "REVOKED";
  const status = revoked ? "revoked"
    : connectionStatus === "NEEDS_REAUTH" ? "needs_reauth"
      : connectionStatus === "ERROR" || grant.status === "ERROR" ? "error"
        : grant.status === "UNVERIFIED" ? "unverified"
          : grant.status === "ACTIVE" && connectionStatus === "ACTIVE" ? "connected" : "unavailable";
  return { status, lastSuccessfulAt: grant.lastSuccessfulAt?.toISOString() ?? null,
    errorCode: status === "error" || status === "needs_reauth" ? grant.safeErrorCode : null };
}

type Grant = {
  id: string; provider: IntegrationProvider; status: string; externalResourceId: string; safeErrorCode: string | null;
  lastSuccessfulAt: Date | null; updatedAt: Date; connection: { status: string };
};

function selectGrant(grants: Grant[], provider: IntegrationProvider): { grant: Grant | undefined; ambiguous: boolean } {
  const candidates = grants.filter((grant) => grant.provider === provider);
  const current = candidates.filter((grant) => grant.status !== "REVOKED" && grant.connection.status !== "REVOKED");
  if (current.length > 1) return { grant: undefined, ambiguous: true };
  // No preference for a healthy credential over a broken one: ambiguity is not
  // permission to select another property. Revoked history is informational only.
  return { grant: current[0] ?? candidates.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime() || a.id.localeCompare(b.id))[0], ambiguous: false };
}

const metrics = z.object({ activeUsers: z.number().finite().optional(), newUsers: z.number().finite().optional(),
  totalUsers: z.number().finite().optional(), sessions: z.number().finite().optional(),
  engagedSessions: z.number().finite().optional(), engagementRate: z.number().finite().optional(),
  screenPageViews: z.number().finite().optional(), eventCount: z.number().finite().optional(),
  averageSessionDuration: z.number().finite().optional() });
const delta = z.object({ activeUsers: z.number().finite().nullable().optional(), newUsers: z.number().finite().nullable().optional(),
  totalUsers: z.number().finite().nullable().optional(), sessions: z.number().finite().nullable().optional(),
  engagedSessions: z.number().finite().nullable().optional(), engagementRate: z.number().finite().nullable().optional(),
  screenPageViews: z.number().finite().nullable().optional(), eventCount: z.number().finite().nullable().optional(),
  averageSessionDuration: z.number().finite().nullable().optional() });
const historyDay = z.object({ date: z.string(), sessions: z.number().finite(), activeUsers: z.number().finite(),
  screenPageViews: z.number().finite(), eventCount: z.number().finite(),
  engagedSessions: z.number().finite().nullable().optional() });
const analyticsHistory = z.object({
  coverage: z.object({ startDate: z.string(), endDate: z.string(), days: z.number().int().positive() }),
  daily: z.array(historyDay).optional(),
  pages: z.array(z.object({ path: z.string(), views: z.number().finite(), sessions: z.number().finite() })).optional(),
  channels: z.array(z.object({ channel: z.string(), sessions: z.number().finite(), users: z.number().finite(), engagementRate: z.number().finite() })).optional(),
  devices: z.array(z.object({ device: z.string(), sessions: z.number().finite(), users: z.number().finite() })).optional(),
  countries: z.array(z.object({ country: z.string(), sessions: z.number().finite(), users: z.number().finite() })).optional(),
  events: z.array(z.object({ event: z.string(), count: z.number().finite() })).optional(),
});
const analyticsSummary = z.object({
  current_week: metrics.refine((value) => Object.keys(value).length > 0),
  previous_week: metrics.optional(), delta_pct: delta.optional(),
  top_pages: z.array(z.object({ path: z.string(), views: z.number().finite() })).optional(),
  sources: z.array(z.object({ source: z.string(), sessions: z.number().finite(), users: z.number().finite() })).optional(),
  organic_queries: z.array(z.object({ query: z.string(), sessions: z.number().finite(), users: z.number().finite(), views: z.number().finite() })).optional(),
  history: analyticsHistory.optional(),
});

function analyticsPayload(value: unknown): Record<string, unknown> | null {
  const parsed = analyticsSummary.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * The same read for the platform's single app-to-app credential.
 *
 * The platform is one connection for every tenant: it names the project, and the project's
 * oldest site is the one the board and briefs already use. Building the principal here keeps
 * every ownership and binding rule in `getConnectorAnalytics` instead of copying them.
 */
export async function getPlatformAnalytics(projectId: string, requestedRange?: Partial<DateRange>) {
  const project = await db.project.findUnique({ where: { id: projectId }, select: { id: true, workspaceId: true } });
  if (!project) throw new ConnectorError("Project not found", 404);
  const site = await db.site.findFirst({
    where: { projectId },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  if (!site) throw new ConnectorError("Project has no site", 404);
  return getConnectorAnalytics({
    credentialId: "platform",
    servicePrincipalId: "platform",
    workspaceId: project.workspaceId,
    projectId,
    scopes: ["connector:read"],
  }, site.id, requestedRange);
}

/** Read-only projection of persisted first-party Google observations. Never calls Google or starts a sync. */
export async function getConnectorAnalytics(principal: ServicePrincipalContext, siteId: string, requestedRange?: Partial<DateRange>) {
  const site = await requireConnectorSite(principal, siteId);
  const range = dateRange(requestedRange);
  const start = new Date(`${range.startDate}T00:00:00.000Z`);
  const end = new Date(`${range.endDate}T23:59:59.999Z`);
  const [grants, ga4, queryCount, pageCount, latestGscSync, latestGa4Sync, latestCompletedGscSync] = await Promise.all([
    db.integrationGrant.findMany({ where: { projectId: principal.projectId, siteId: site.id,
      provider: { in: [IntegrationProvider.GOOGLE_ANALYTICS, IntegrationProvider.GOOGLE_SEARCH_CONSOLE] } },
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      select: { id: true, provider: true, status: true, externalResourceId: true, safeErrorCode: true, lastSuccessfulAt: true, updatedAt: true,
        connection: { select: { status: true } } } }),
    db.analyticsSnapshot.findFirst({ where: { siteId: site.id, source: "GA4", periodStart: { lte: end }, periodEnd: { gte: start } },
      orderBy: { capturedAt: "desc" }, select: { id: true, data: true, capturedAt: true, periodStart: true, periodEnd: true } }),
    termCount(site.id, start, end, "Keyword"),
    termCount(site.id, start, end, "Page"),
    db.syncRun.findFirst({ where: { siteId: site.id, source: "GSC", status: { in: ["COMPLETED", "FAILED"] } },
      orderBy: [{ finishedAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
      select: { status: true, finishedAt: true, createdAt: true, errorCode: true, metadata: true } }),
    db.syncRun.findFirst({ where: { siteId: site.id, source: "GA4", status: { in: ["COMPLETED", "FAILED"] } },
      orderBy: [{ finishedAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
      select: { status: true, finishedAt: true, createdAt: true, errorCode: true, metadata: true } }),
    db.syncRun.findFirst({ where: { siteId: site.id, source: "GSC", status: "COMPLETED" },
      orderBy: [{ finishedAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
      select: { status: true, finishedAt: true, createdAt: true, errorCode: true, metadata: true } }),
  ]);
  // The page dimension is the complete one; a property that only ever stored query rows still
  // gets a total, from the rows it has.
  const totalsSource = pageCount > 0 ? "Page" : "Keyword";
  const [totals, daily, topQueries, topPages, devices, countries] = await Promise.all([
    windowTotals(site.id, start, end, totalsSource),
    windowDaily(site.id, start, end, totalsSource),
    topTerms(site.id, start, end, "Keyword"),
    topTerms(site.id, start, end, "Page"),
    dimensionClicks(site.id, start, end, "device"),
    dimensionClicks(site.id, start, end, "country"),
  ]);
  const gscSelection = selectGrant(grants, IntegrationProvider.GOOGLE_SEARCH_CONSOLE);
  const ga4Selection = selectGrant(grants, IntegrationProvider.GOOGLE_ANALYTICS);
  const gscGrant = gscSelection.grant;
  const ga4Grant = ga4Selection.grant;
  const ga4Metrics = analyticsPayload(ga4?.data);
  const snapshotData = ga4?.data && typeof ga4.data === "object" && !Array.isArray(ga4.data) ? ga4.data as Record<string, unknown> : null;
  const ga4History = ga4Metrics?.history ?? null;
  const actualSnapshotCoverage = snapshotCoverage(snapshotData?.coverage);
  const coverage = actualSnapshotCoverage
    ?? (ga4 ? { startDate: ga4.periodStart.toISOString().slice(0, 10), endDate: ga4.periodEnd.toISOString().slice(0, 10) } : null);
  const gscHasRows = queryCount > 0 || pageCount > 0;
  const gscCoverage = runCoverage(latestCompletedGscSync);
  const gscConnection = connectionState(gscGrant, gscSelection.ambiguous);
  const ga4Connection = connectionState(ga4Grant, ga4Selection.ambiguous);
  const rate = (clicks: number, impressions: number) => (impressions > 0 ? clicks / impressions : 0);
  return {
    schemaVersion: "1.1", projectId: principal.projectId, siteId: site.id, requestedPeriod: range,
    ga4: { status: ga4Metrics ? "available" : ga4 ? "invalid" : "missing", propertyId: ga4Grant?.externalResourceId ?? null,
      observedAt: ga4?.capturedAt.toISOString() ?? null, coverage, data: ga4Metrics, history: ga4History,
      snapshotId: ga4?.id ?? null, connection: ga4Connection, latestSync: syncHealth(latestGa4Sync) },
    gsc: { status: gscHasRows ? "available" : "missing", propertyId: gscGrant?.externalResourceId ?? null,
      observedAt: gscHasRows ? latestCompletedGscSync?.finishedAt?.toISOString() ?? gscGrant?.lastSuccessfulAt?.toISOString() ?? null : null,
      coverage: gscCoverage,
      // The window's own numbers, over every row it holds, beside the bounded ranking.
      totals: { clicks: totals.clicks, impressions: totals.impressions, position: totals.position },
      daily: daily.map((row) => ({ date: row.date.toISOString().slice(0, 10), clicks: row.clicks, impressions: row.impressions })),
      queries: topQueries.map((row) => ({ query: row.label, clicks: row.clicks, impressions: row.impressions,
        ctr: rate(row.clicks, row.impressions), position: row.position })),
      pages: topPages.map((row) => ({ url: row.label, clicks: row.clicks, impressions: row.impressions,
        ctr: rate(row.clicks, row.impressions), position: row.position })),
      devices: devices.map((row) => ({ device: row.label, clicks: row.clicks, impressions: row.impressions })),
      countries: countries.map((row) => ({ country: row.label, clicks: row.clicks, impressions: row.impressions })),
      terms: { queries: { shown: topQueries.length, total: queryCount }, pages: { shown: topPages.length, total: pageCount } },
      connection: gscConnection, latestSync: syncHealth(latestGscSync) },
  };
}
