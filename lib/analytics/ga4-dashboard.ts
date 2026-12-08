import { IntegrationProvider } from "@prisma/client";
import { db } from "@/lib/db";

/**
 * Dashboard projection of the saved GA4 snapshots.
 *
 * The GA4 worker stores one snapshot per sync with two useful shapes:
 *
 * - `current_week` / `previous_week`: real GA4 period totals (unique users,
 *   engagement rate, average session duration) computed by Analytics for two
 *   adjacent 7-day windows;
 * - `history.daily`: 90 completed days of additive daily rows (sessions, page
 *   views, events, and — since this projection was added — engaged sessions).
 *
 * The dashboard timeframe selector offers 7/28/90/180 days and the GSC cards
 * already answer any of them. GA4 is presented the same way, but only with
 * facts it can actually produce:
 *
 * - sessions, page views, events and engaged sessions are additive across
 *   days, so summing daily rows is exact;
 * - unique users are NOT additive. `activeUsers` is therefore reported as an
 *   average of the recorded days, never as a period sum;
 * - engagement rate is engaged sessions divided by sessions, both additive;
 * - the previous window is only compared when the saved history fully covers
 *   it. Otherwise the delta is `null`, not a partial-window guess;
 * - a requested window longer than the saved history is clamped, and the
 *   clamp is reported (`requestedDays`, `complete`, `coverage`) so the UI can
 *   say what it actually measured.
 *
 * When a snapshot predates the daily history (older syncs), the projection
 * falls back to the snapshot's own weekly totals and says so (`mode: "weekly"`).
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const STALE_AFTER_DAYS = 8;

type UnknownRecord = Record<string, unknown>;

export type Ga4DailyPoint = {
  date: string;
  sessions: number;
  activeUsers: number;
  screenPageViews: number;
  eventCount: number;
  /** null when the snapshot predates engaged-session capture. */
  engagedSessions: number | null;
};

export type Ga4Period = {
  startDate: string;
  endDate: string;
  /** Days the period covers by date, not days with rows. */
  days: number;
  /** Days with at least one row; the rest of the window had no activity. */
  recordedDays: number;
  /** True when the whole window sits inside the saved coverage. */
  complete: boolean;
  sessions: number;
  pageViews: number;
  eventCount: number;
  engagedSessions: number | null;
  engagementRate: number | null;
  avgDailyUsers: number | null;
};

export type Ga4Delta = {
  sessions: number | null;
  pageViews: number | null;
  avgDailyUsers: number | null;
  /** Percentage points, not a percentage of a percentage. */
  engagementRate: number | null;
};

export type Ga4Window = {
  requestedDays: number;
  complete: boolean;
  clamped: boolean;
  current: Ga4Period;
  previous: Ga4Period | null;
  delta: Ga4Delta;
  series: Ga4DailyPoint[];
};

export type Ga4Weekly = {
  current: Record<string, number>;
  previous: Record<string, number> | null;
  deltaPct: Record<string, number | null>;
};

export type Ga4Breakdown = {
  /** The history window these rows cover, which is not the selected window. */
  coverage: { startDate: string; endDate: string };
  channels: Array<{ channel: string; sessions: number; users: number; engagementRate: number | null }>;
  pages: Array<{ path: string; views: number; sessions: number }>;
  devices: Array<{ device: string; sessions: number; users: number }>;
};

export type Ga4SiteMetrics = {
  siteId: string;
  status: "available" | "missing" | "invalid";
  /** "daily" uses the saved history; "weekly" is the snapshot's own 7-day totals. */
  mode: "daily" | "weekly" | null;
  capturedAt: string | null;
  coverage: { startDate: string; endDate: string } | null;
  stale: boolean;
  window: Ga4Window | null;
  weekly: Ga4Weekly | null;
  property: { id: string | null; status: string | null } | null;
  sync: { status: string; errorCode: string | null; at: string | null } | null;
  /** Dimension tables captured over the whole saved history, not the window. */
  breakdown: Ga4Breakdown | null;
};

function asRecord(value: unknown): UnknownRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as UnknownRecord) : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asDate(value: unknown): string | null {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

function shiftDate(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

function daysInclusive(start: string, end: string): number {
  return Math.round((Date.parse(`${end}T00:00:00.000Z`) - Date.parse(`${start}T00:00:00.000Z`)) / DAY_MS) + 1;
}

function percentChange(current: number, previous: number): number | null {
  if (!Number.isFinite(current) || !Number.isFinite(previous) || previous === 0) return null;
  return Math.round(((current - previous) / previous) * 1000) / 10;
}

function parseDailyPoints(data: UnknownRecord): Ga4DailyPoint[] | null {
  const history = asRecord(data.history);
  if (!history) return null;
  const daily = history.daily;
  if (!Array.isArray(daily) || daily.length === 0) return null;
  const points: Ga4DailyPoint[] = [];
  for (const row of daily) {
    const record = asRecord(row);
    const date = asDate(record?.date);
    if (!record || !date) continue;
    points.push({
      date,
      sessions: asNumber(record.sessions) ?? 0,
      activeUsers: asNumber(record.activeUsers) ?? 0,
      screenPageViews: asNumber(record.screenPageViews) ?? 0,
      eventCount: asNumber(record.eventCount) ?? 0,
      engagedSessions: asNumber(record.engagedSessions),
    });
  }
  points.sort((a, b) => a.date.localeCompare(b.date));
  return points.length > 0 ? points : null;
}

function dailyCoverage(data: UnknownRecord, points: Ga4DailyPoint[]): { startDate: string; endDate: string } {
  const history = asRecord(data.history);
  const declared = asRecord(history?.coverage);
  const start = asDate(declared?.startDate);
  const end = asDate(declared?.endDate);
  if (start && end && start <= end) return { startDate: start, endDate: end };
  return { startDate: points[0].date, endDate: points[points.length - 1].date };
}

function numericTotals(value: unknown): Record<string, number> | null {
  const record = asRecord(value);
  if (!record) return null;
  const totals: Record<string, number> = {};
  for (const [key, raw] of Object.entries(record)) {
    const parsed = asNumber(raw);
    if (parsed !== null) totals[key] = parsed;
  }
  return Object.keys(totals).length > 0 ? totals : null;
}

function numericDeltas(value: unknown): Record<string, number | null> {
  const record = asRecord(value);
  if (!record) return {};
  const deltas: Record<string, number | null> = {};
  for (const [key, raw] of Object.entries(record)) {
    deltas[key] = asNumber(raw);
  }
  return deltas;
}

/**
 * Dimension tables the worker stores over its whole 90-day history window.
 * They are passed through as captured, with the coverage they cover, because
 * they cannot answer the dashboard's own shorter/longer window.
 */
function breakdownFrom(data: UnknownRecord): Ga4Breakdown | null {
  const history = asRecord(data.history);
  if (!history) return null;
  const declared = asRecord(history.coverage);
  const start = asDate(declared?.startDate);
  const end = asDate(declared?.endDate);

  const rows = (value: unknown): UnknownRecord[] =>
    Array.isArray(value) ? value.map(asRecord).filter((row): row is UnknownRecord => row !== null) : [];

  const channels = rows(history.channels)
    .map((row) => ({
      channel: typeof row.channel === "string" && row.channel ? row.channel : "(not set)",
      sessions: asNumber(row.sessions) ?? 0,
      users: asNumber(row.users) ?? 0,
      engagementRate: asNumber(row.engagementRate),
    }))
    .sort((a, b) => b.sessions - a.sessions);
  const pages = rows(history.pages)
    .map((row) => ({
      path: typeof row.path === "string" ? row.path : "",
      views: asNumber(row.views) ?? 0,
      sessions: asNumber(row.sessions) ?? 0,
    }))
    .sort((a, b) => b.views - a.views);
  const devices = rows(history.devices)
    .map((row) => ({
      device: typeof row.device === "string" && row.device ? row.device : "(not set)",
      sessions: asNumber(row.sessions) ?? 0,
      users: asNumber(row.users) ?? 0,
    }))
    .sort((a, b) => b.sessions - a.sessions);

  if (channels.length === 0 && pages.length === 0 && devices.length === 0) return null;
  return {
    coverage: start && end && start <= end ? { startDate: start, endDate: end } : { startDate: "", endDate: "" },
    // Bounded, and the bound is visible in the UI, not silent.
    channels: channels.slice(0, 6),
    pages: pages.slice(0, 8),
    devices,
  };
}

/**
 * One window of daily rows.
 *
 * GA4 omits dates with no activity, so a gap inside the saved coverage window
 * is a zero-traffic day, not a missing observation. Sums are therefore exact,
 * and `recordedDays` is reported as information ("N days had activity"), never
 * used to refuse a total.
 */
function periodFrom(points: Ga4DailyPoint[], startDate: string, endDate: string): Ga4Period {
  const rows = points.filter((point) => point.date >= startDate && point.date <= endDate);
  const sessions = rows.reduce((sum, row) => sum + row.sessions, 0);
  const pageViews = rows.reduce((sum, row) => sum + row.screenPageViews, 0);
  const eventCount = rows.reduce((sum, row) => sum + row.eventCount, 0);
  // A single day without the metric means the snapshot predates it: report
  // null rather than a rate computed from a partial base.
  const engagedSessions = rows.length > 0 && rows.every((row) => row.engagedSessions !== null)
    ? rows.reduce((sum, row) => sum + (row.engagedSessions ?? 0), 0)
    : null;
  const engagementRate = engagedSessions !== null && sessions > 0
    ? Math.round((engagedSessions / sessions) * 10_000) / 10_000
    : null;
  const days = daysInclusive(startDate, endDate);
  return {
    startDate,
    endDate,
    days,
    recordedDays: rows.length,
    // The window is measurable when every date in it sits inside the saved
    // coverage; a quiet day is measured as zero.
    complete: true,
    sessions,
    pageViews,
    eventCount,
    engagedSessions,
    engagementRate,
    // Users are a daily figure; average over the measured days so a quiet day
    // genuinely pulls the average down instead of being divided away.
    avgDailyUsers: rows.length > 0
      ? Math.round((rows.reduce((sum, row) => sum + row.activeUsers, 0) / days) * 10) / 10
      : null,
  };
}

function windowFrom(points: Ga4DailyPoint[], coverage: { startDate: string; endDate: string }, requestedDays: number): Ga4Window {
  const endDate = coverage.endDate;
  const requestedStart = shiftDate(endDate, -(requestedDays - 1));
  const startDate = requestedStart < coverage.startDate ? coverage.startDate : requestedStart;
  const current = periodFrom(points, startDate, endDate);

  const previousEnd = shiftDate(startDate, -1);
  const previousStart = shiftDate(previousEnd, -(requestedDays - 1));
  // Both windows are equal length by construction, and quiet days are zeros,
  // so they are comparable whenever the previous window sits inside coverage.
  const previous = previousStart >= coverage.startDate
    ? periodFrom(points, previousStart, previousEnd)
    : null;

  const delta: Ga4Delta = {
    sessions: previous ? percentChange(current.sessions, previous.sessions) : null,
    pageViews: previous ? percentChange(current.pageViews, previous.pageViews) : null,
    avgDailyUsers: previous && current.avgDailyUsers !== null && previous.avgDailyUsers !== null
      ? percentChange(current.avgDailyUsers, previous.avgDailyUsers)
      : null,
    engagementRate: previous && current.engagementRate !== null && previous.engagementRate !== null
      ? Math.round((current.engagementRate - previous.engagementRate) * 10_000) / 100
      : null,
  };

  return {
    requestedDays,
    complete: startDate === requestedStart,
    clamped: startDate !== requestedStart,
    current,
    previous,
    delta,
    series: points.filter((point) => point.date >= startDate && point.date <= endDate),
  };
}

export function summarizeAnalyticsSnapshot(
  siteId: string,
  rawData: unknown,
  days: number,
  options: { capturedAt?: Date | null; now?: Date } = {}
): Ga4SiteMetrics {
  const now = options.now ?? new Date();
  const capturedAt = options.capturedAt ?? null;
  const base = {
    siteId,
    capturedAt: capturedAt ? capturedAt.toISOString() : null,
    stale: capturedAt ? now.getTime() - capturedAt.getTime() > STALE_AFTER_DAYS * DAY_MS : true,
    property: null,
    sync: null,
    breakdown: null,
  };
  const data = asRecord(rawData);
  if (!data) return { ...base, status: "invalid", mode: null, coverage: null, window: null, weekly: null };

  const points = parseDailyPoints(data);
  const totalsCurrent = numericTotals(data.current_week);
  const totalsPrevious = numericTotals(data.previous_week);
  const weekly: Ga4Weekly | null = totalsCurrent
    ? { current: totalsCurrent, previous: totalsPrevious, deltaPct: numericDeltas(data.delta_pct) }
    : null;
  const breakdown = breakdownFrom(data);

  // Saved daily rows are the fact; the snapshot's own weekly totals are only a
  // convenience. A property that stopped sending traffic has a readable
  // snapshot with empty weekly totals, and that is "no traffic", not "cannot
  // be read".
  if (points) {
    const coverage = dailyCoverage(data, points);
    const window = windowFrom(points, coverage, Math.max(1, Math.round(days)));
    return { ...base, breakdown, status: "available", mode: "daily", coverage, window, weekly };
  }

  if (!weekly) {
    return { ...base, breakdown, status: "invalid", mode: null, coverage: null, window: null, weekly: null };
  }

  const declaredCoverage = asRecord(data.coverage);
  const periodStart = asDate(declaredCoverage?.startDate);
  const periodEnd = asDate(declaredCoverage?.endDate);
  return {
    ...base,
    breakdown,
    status: "available",
    mode: "weekly",
    coverage: periodStart && periodEnd ? { startDate: periodStart, endDate: periodEnd } : null,
    window: null,
    weekly,
  };
}

type SnapshotRow = { siteId: string; capturedAt: Date; data: unknown };

/**
 * Latest saved GA4 observation per site plus the grant and the last sync
 * outcome, so a dashboard can distinguish "never connected", "connected but
 * the last sync failed" and "reporting, last captured N days ago".
 */
export async function loadGa4ForSites(
  siteIds: string[],
  days: number,
  options: { now?: Date } = {}
): Promise<Map<string, Ga4SiteMetrics>> {
  const result = new Map<string, Ga4SiteMetrics>();
  if (siteIds.length === 0) return result;

  const [snapshots, grants, syncRuns] = await Promise.all([
    db.analyticsSnapshot.findMany({
      where: { siteId: { in: siteIds }, source: "GA4" },
      distinct: ["siteId"],
      orderBy: [{ siteId: "asc" }, { capturedAt: "desc" }],
      select: { siteId: true, capturedAt: true, data: true },
    }) as Promise<SnapshotRow[]>,
    db.integrationGrant.findMany({
      where: { siteId: { in: siteIds }, provider: IntegrationProvider.GOOGLE_ANALYTICS },
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      select: { siteId: true, status: true, externalResourceId: true, updatedAt: true },
    }),
    db.syncRun.findMany({
      where: { siteId: { in: siteIds }, source: "GA4" },
      distinct: ["siteId"],
      orderBy: [{ siteId: "asc" }, { createdAt: "desc" }],
      select: { siteId: true, status: true, errorCode: true, finishedAt: true, createdAt: true },
    }),
  ]);

  const snapshotBySite = new Map(snapshots.map((row) => [row.siteId, row]));
  // A site may hold one grant per property, plus revoked history. The most
  // recently updated grant describes the connection the operator expects.
  const grantBySite = new Map<string, (typeof grants)[number]>();
  for (const grant of grants) {
    if (grant.siteId && !grantBySite.has(grant.siteId)) grantBySite.set(grant.siteId, grant);
  }
  const syncBySite = new Map(syncRuns.filter((run) => run.siteId).map((run) => [run.siteId!, run]));

  for (const siteId of siteIds) {
    const snapshot = snapshotBySite.get(siteId);
    const grant = grantBySite.get(siteId);
    const syncRun = syncBySite.get(siteId);
    const summary = snapshot
      ? summarizeAnalyticsSnapshot(siteId, snapshot.data, days, { capturedAt: snapshot.capturedAt, now: options.now })
      : ({
          siteId,
          status: "missing",
          mode: null,
          capturedAt: null,
          coverage: null,
          stale: true,
          window: null,
          weekly: null,
          breakdown: null,
        } as Ga4SiteMetrics);
    result.set(siteId, {
      ...summary,
      property: grant
        ? { id: grant.externalResourceId.replace(/^properties\//, ""), status: grant.status }
        : null,
      sync: syncRun
        ? {
            status: syncRun.status.toLowerCase(),
            errorCode: syncRun.status === "FAILED" ? syncRun.errorCode : null,
            at: (syncRun.finishedAt ?? syncRun.createdAt).toISOString(),
          }
        : null,
    });
  }
  return result;
}

export type Ga4Portfolio = {
  sites: number;
  /** Sites whose saved daily history answers the selected window. */
  reporting: number;
  /** Sites holding a readable snapshot, reporting or not. */
  captured: number;
  /** Sites with a snapshot that cannot answer the window (weekly-only, short history). */
  excluded: number;
  stale: number;
  missing: number;
  days: number;
  sessions: number | null;
  pageViews: number | null;
  avgDailyUsers: number | null;
  delta: { sessions: number | null; pageViews: number | null };
  /** True when reporting sites cover different windows, so totals are approximate. */
  mixedCoverage: boolean;
};

/** Portfolio totals across sites that actually report GA4 for the window. */
export function summarizePortfolio(metrics: Iterable<Ga4SiteMetrics>, days: number): Ga4Portfolio {
  const all = [...metrics];
  let sites = 0;
  let missing = 0;
  for (const site of all) {
    sites += 1;
    if (site.status === "missing") missing += 1;
  }

  // Adding a site's 90-day total to another site's single saved week would be
  // arithmetic on incomparable windows, and that is exactly what a portfolio
  // total must not do. Keep only sites that can answer the selected window;
  // the excluded ones are counted, not silently summed.
  const comparable = all.filter(
    (site): site is Ga4SiteMetrics & { window: Ga4Window } =>
      site.status === "available" && site.mode === "daily" && site.window !== null
  );
  // Prefer a current window that is both length-complete and short-base-free,
  // so one site's partial week cannot deflate the whole portfolio.
  const eligible = comparable.filter((site) => site.window.complete);
  const used = eligible.length > 0 ? eligible : comparable;
  const excluded = all.length - missing - used.length;

  let sessions = 0;
  let pageViews = 0;
  let userDays = 0;
  let stale = 0;
  // Delta is computed over the subset of sites that reported BOTH windows, so
  // a site with a short history cannot inflate growth by contributing only to
  // the current total.
  let comparableSessions = 0;
  let comparablePageViews = 0;
  let previousSessions = 0;
  let previousPageViews = 0;
  let comparableCount = 0;
  const coverageKeys = new Set<string>();

  for (const site of used) {
    if (site.stale) stale += 1;
    sessions += site.window.current.sessions;
    pageViews += site.window.current.pageViews;
    userDays += site.window.current.avgDailyUsers ?? 0;
    coverageKeys.add(`${site.window.current.startDate}..${site.window.current.endDate}`);
    if (site.window.previous) {
      comparableSessions += site.window.current.sessions;
      comparablePageViews += site.window.current.pageViews;
      previousSessions += site.window.previous.sessions;
      previousPageViews += site.window.previous.pageViews;
      comparableCount += 1;
    }
  }

  const reporting = used.length;
  return {
    sites,
    reporting,
    captured: all.length - missing,
    excluded,
    stale,
    missing,
    days,
    sessions: reporting > 0 ? sessions : null,
    pageViews: reporting > 0 ? pageViews : null,
    avgDailyUsers: reporting > 0 ? Math.round((userDays / reporting) * 10) / 10 : null,
    delta: {
      sessions: comparableCount > 0 ? percentChange(comparableSessions, previousSessions) : null,
      pageViews: comparableCount > 0 ? percentChange(comparablePageViews, previousPageViews) : null,
    },
    mixedCoverage: coverageKeys.size > 1,
  };
}

/** Human label for the window a site's GA4 figures cover. */
export function ga4WindowLabel(metrics: Ga4SiteMetrics): string {
  if (metrics.mode === "daily" && metrics.window) {
    const { current, complete, requestedDays } = metrics.window;
    const base = `${current.startDate} → ${current.endDate}`;
    if (!complete) return `${current.days} of ${requestedDays} days available · ${base}`;
    return `${current.days} days · ${base}`;
  }
  if (metrics.mode === "weekly" && metrics.coverage) {
    return `last synced week · ${metrics.coverage.startDate} → ${metrics.coverage.endDate}`;
  }
  return "no saved Analytics window";
}
