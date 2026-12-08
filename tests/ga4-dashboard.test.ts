import { describe, expect, it } from "vitest";
import {
  ga4WindowLabel,
  summarizeAnalyticsSnapshot,
  summarizePortfolio,
  type Ga4SiteMetrics,
} from "@/lib/analytics/ga4-dashboard";

/** A daily history ending at `end` with `days` contiguous rows. */
function dailyHistory(days: number, end = "2026-11-29", options: { engaged?: boolean } = {}) {
  const engaged = options.engaged ?? true;
  const rows = [];
  for (let index = days - 1; index >= 0; index -= 1) {
    const date = new Date(Date.parse(`${end}T00:00:00.000Z`) - index * 86_400_000).toISOString().slice(0, 10);
    rows.push({
      date,
      sessions: 10,
      activeUsers: 7,
      screenPageViews: 20,
      eventCount: 30,
      ...(engaged ? { engagedSessions: 6 } : {}),
    });
  }
  const startDate = rows[0].date;
  return {
    coverage: { startDate, endDate: end, days },
    daily: rows,
    pages: [{ path: "/", views: 400, sessions: 100 }],
    channels: [{ channel: "Organic Search", sessions: 90, users: 60, engagementRate: 0.5 }],
    devices: [{ device: "mobile", sessions: 60, users: 40 }],
    events: [{ event: "page_view", count: 400 }],
  };
}

function snapshot(history: unknown, overrides: Record<string, unknown> = {}) {
  return {
    current_week: { sessions: 70, activeUsers: 49, screenPageViews: 140, totalUsers: 50, newUsers: 12 },
    previous_week: { sessions: 60, activeUsers: 42, screenPageViews: 120, totalUsers: 44, newUsers: 10 },
    delta_pct: { sessions: 16.7 },
    history,
    ...overrides,
  };
}

describe("GA4 dashboard projection", () => {
  it("sums additive daily rows for the selected window", () => {
    const metrics = summarizeAnalyticsSnapshot("site-1", snapshot(dailyHistory(90)), 7);
    expect(metrics.status).toBe("available");
    expect(metrics.mode).toBe("daily");
    expect(metrics.window?.current.days).toBe(7);
    expect(metrics.window?.current.sessions).toBe(70);
    expect(metrics.window?.current.pageViews).toBe(140);
    expect(metrics.window?.current.engagedSessions).toBe(42);
    expect(metrics.window?.current.engagementRate).toBeCloseTo(0.6, 4);
    expect(metrics.window?.series).toHaveLength(7);
  });

  it("never sums unique users: it reports a daily average instead", () => {
    const metrics = summarizeAnalyticsSnapshot("site-1", snapshot(dailyHistory(30)), 30);
    // 7 users on each of 30 days is 7 average daily users, not 210.
    expect(metrics.window?.current.avgDailyUsers).toBe(7);
    expect(metrics.window?.current.recordedDays).toBe(30);
  });

  it("compares against the immediately preceding window when it is fully covered", () => {
    const metrics = summarizeAnalyticsSnapshot("site-1", snapshot(dailyHistory(90)), 28);
    expect(metrics.window?.previous).not.toBeNull();
    expect(metrics.window?.delta.sessions).toBe(0);
    expect(metrics.window?.delta.engagementRate).toBe(0);
  });

  it("refuses to compare a window the history cannot cover", () => {
    const metrics = summarizeAnalyticsSnapshot("site-1", snapshot(dailyHistory(10)), 7);
    // 7 days are available, but the 7 before them are not: no delta at all.
    expect(metrics.window?.complete).toBe(true);
    expect(metrics.window?.previous).toBeNull();
    expect(metrics.window?.delta.sessions).toBeNull();
    expect(metrics.window?.delta.pageViews).toBeNull();
  });

  it("clamps a request longer than the saved history and says so", () => {
    const metrics = summarizeAnalyticsSnapshot("site-1", snapshot(dailyHistory(20)), 90);
    expect(metrics.window?.requestedDays).toBe(90);
    expect(metrics.window?.complete).toBe(false);
    expect(metrics.window?.clamped).toBe(true);
    expect(metrics.window?.current.days).toBe(20);
    expect(metrics.window?.current.sessions).toBe(200);
    expect(ga4WindowLabel(metrics)).toContain("20 of 90 days available");
  });

  it("treats a daily row without engaged sessions as not measured, not zero", () => {
    const metrics = summarizeAnalyticsSnapshot("site-1", snapshot(dailyHistory(28, "2026-11-29", { engaged: false })), 28);
    expect(metrics.window?.current.engagedSessions).toBeNull();
    expect(metrics.window?.current.engagementRate).toBeNull();
    // Sessions are still a fact and still render.
    expect(metrics.window?.current.sessions).toBe(280);
  });

  it("falls back to the snapshot's own weekly totals when no daily history exists", () => {
    const metrics = summarizeAnalyticsSnapshot("site-1", snapshot(undefined), 28);
    expect(metrics.mode).toBe("weekly");
    expect(metrics.window).toBeNull();
    expect(metrics.weekly?.current.sessions).toBe(70);
    expect(metrics.weekly?.deltaPct.sessions).toBe(16.7);
    expect(metrics.status).toBe("available");
  });

  it("marks a snapshot without usable totals as invalid rather than empty", () => {
    // Neither daily rows nor weekly totals: nothing can be read from it.
    const metrics = summarizeAnalyticsSnapshot("site-1", { history: { daily: [] } }, 7);
    expect(metrics.status).toBe("invalid");
    expect(metrics.window).toBeNull();
  });

  it("reads a snapshot with daily rows even when its weekly totals are empty", () => {
    // A property that stopped sending traffic saves `current_week: {}`; the
    // saved days are still a fact and the panel must not call it unreadable.
    const empty = summarizeAnalyticsSnapshot(
      "site-1",
      { current_week: {}, history: dailyHistory(30) },
      7
    );
    expect(empty.status).toBe("available");
    expect(empty.mode).toBe("daily");
    expect(empty.window?.current.sessions).toBe(70);
  });

  it("reports staleness from capture time", () => {    const now = new Date("2026-11-30T00:00:00.000Z");
    const fresh = summarizeAnalyticsSnapshot("site-1", snapshot(dailyHistory(90)), 7, {
      capturedAt: new Date("2026-11-29T00:00:00.000Z"),
      now,
    });
    const old = summarizeAnalyticsSnapshot("site-1", snapshot(dailyHistory(90)), 7, {
      capturedAt: new Date("2026-11-10T00:00:00.000Z"),
      now,
    });
    expect(fresh.stale).toBe(false);
    expect(old.stale).toBe(true);
  });

  it("exposes dimension tables with their own coverage, not the selected window", () => {
    const metrics = summarizeAnalyticsSnapshot("site-1", snapshot(dailyHistory(90)), 7);
    expect(metrics.breakdown?.channels[0]).toMatchObject({ channel: "Organic Search", sessions: 90 });
    expect(metrics.breakdown?.coverage.startDate).toBe("2026-09-01");
  });

  /**
   * Real saved snapshots do this: GA4 omits days with no activity, so a site
   * shows 48 rows across 90 days. That is a quiet day, not a missing one, and
   * the window must not be excluded or the delta suppressed because of it.
   */
  it("treats a missing daily row as a zero-traffic day, not an unknown", () => {
    const history = dailyHistory(90);
    history.daily = history.daily.filter((row) => row.date !== "2026-11-29");
    const metrics = summarizeAnalyticsSnapshot("site-1", snapshot(history), 7);
    expect(metrics.window?.current.days).toBe(7);
    expect(metrics.window?.current.recordedDays).toBe(6);
    expect(metrics.window?.current.complete).toBe(true);
    // 6 recorded days at 10 sessions; the quiet day contributes 0, so the week
    // is honestly 60 against 70 and the drop is real, not suppressed.
    expect(metrics.window?.current.sessions).toBe(60);
    expect(metrics.window?.previous).not.toBeNull();
    expect(metrics.window?.delta.sessions).toBe(-14.3);
    expect(ga4WindowLabel(metrics)).toBe("7 days · 2026-11-23 → 2026-11-29");
  });

  it("divides average daily users by measured days, so quiet days count", () => {
    const history = dailyHistory(28);
    history.daily = history.daily.filter((row) => row.date !== "2026-11-29");
    const metrics = summarizeAnalyticsSnapshot("site-1", snapshot(history), 28);
    // 27 days at 7 users over a 28-day window, not 7 users over 27 days.
    expect(metrics.window?.current.avgDailyUsers).toBe(6.8);
  });
});

describe("GA4 portfolio strip", () => {
  const site = (overrides: Partial<Ga4SiteMetrics>): Ga4SiteMetrics => ({
    siteId: "s",
    status: "available",
    mode: "daily",
    capturedAt: "2026-11-29T00:00:00.000Z",
    coverage: { startDate: "2026-09-01", endDate: "2026-11-29" },
    stale: false,
    window: {
      requestedDays: 28,
      complete: true,
      clamped: false,
      current: {
        startDate: "2026-11-02",
        endDate: "2026-11-29",
        days: 28,
        recordedDays: 28,
        complete: true,
        sessions: 100,
        pageViews: 200,
        eventCount: 300,
        engagedSessions: 50,
        engagementRate: 0.5,
        avgDailyUsers: 9,
      },
      previous: {
        startDate: "2026-10-05",
        endDate: "2026-11-01",
        days: 28,
        recordedDays: 28,
        complete: true,
        sessions: 80,
        pageViews: 160,
        eventCount: 240,
        engagedSessions: 40,
        engagementRate: 0.5,
        avgDailyUsers: 8,
      },
      delta: { sessions: 25, pageViews: 25, avgDailyUsers: 12.5, engagementRate: 0 },
      series: [],
    },
    weekly: null,
    property: null,
    sync: null,
    breakdown: null,
    ...overrides,
  });

  it("adds only reporting sites and keeps the base visible", () => {
    const portfolio = summarizePortfolio(
      [
        site({ siteId: "a" }),
        site({ siteId: "b" }),
        site({ siteId: "c", status: "missing", mode: null, window: null, capturedAt: null }),
      ],
      28
    );
    expect(portfolio).toMatchObject({ sites: 3, reporting: 2, missing: 1, sessions: 200, pageViews: 400 });
    expect(portfolio.delta.sessions).toBe(25);
    expect(portfolio.avgDailyUsers).toBe(9);
  });

  it("flags mixed coverage instead of hiding it in the total", () => {
    const other = site({ siteId: "b" });
    other.window = other.window && {
      ...other.window,
      current: { ...other.window.current, startDate: "2026-11-20" },
    };
    const portfolio = summarizePortfolio([site({ siteId: "a" }), other], 28);
    expect(portfolio.mixedCoverage).toBe(true);
  });

  it("computes the portfolio delta over sites that reported both windows", () => {
    // A site with no previous window must not inflate the delta by counting
    // only in the current total. a: 100 → 200. b: 100 → 250 came from 50.
    const a = site({ siteId: "a" });
    a.window = a.window && {
      ...a.window,
      current: { ...a.window.current, sessions: 200 },
      previous: { ...a.window.previous!, sessions: 100 },
    };
    const b = site({ siteId: "b" });
    b.window = b.window && {
      ...b.window,
      current: { ...b.window.current, sessions: 250 },
      previous: { ...b.window.previous!, sessions: 50 },
    };
    const noPrevious = site({ siteId: "c" });
    noPrevious.window = noPrevious.window && { ...noPrevious.window, previous: null };

    const portfolio = summarizePortfolio([a, b, noPrevious], 28);
    // Totals include all three reporting sites: 200 + 250 + 100.
    expect(portfolio.sessions).toBe(550);
    // Delta compares only a and b: 450 current against 150 previous.
    expect(portfolio.delta.sessions).toBe(200);
  });

  it("does not invent a delta when no site reported a previous window", () => {
    const lonely = site({});
    lonely.window = lonely.window && { ...lonely.window, previous: null };
    const portfolio = summarizePortfolio([lonely], 28);
    expect(portfolio.delta.sessions).toBeNull();
    expect(portfolio.sessions).toBe(100);
  });

  it("reports null totals when nothing is reporting", () => {
    const portfolio = summarizePortfolio([site({ status: "missing", mode: null, window: null })], 28);
    expect(portfolio.sessions).toBeNull();
    expect(portfolio.reporting).toBe(0);
    expect(portfolio.missing).toBe(1);
  });

  /**
   * The live failure: a weekly-only snapshot (86 sessions for one week) was
   * added to a 90-day daily total, and a short-base site deflated the rest.
   * Both are now excluded from the total and counted instead.
   */
  it("excludes weekly-only snapshots from a daily portfolio total", () => {
    const portfolio = summarizePortfolio(
      [
        site({ siteId: "daily-a" }),
        site({
          siteId: "weekly-only",
          mode: "weekly",
          window: null,
          weekly: { current: { sessions: 86 }, previous: { sessions: 6 }, deltaPct: {} },
        }),
      ],
      90
    );
    expect(portfolio.reporting).toBe(1);
    expect(portfolio.sessions).toBe(100);
    expect(portfolio.excluded).toBe(1);
  });

  it("excludes a site whose saved history cannot reach the selected window", () => {
    // A clamped window: 90 requested, only 7 days saved.
    const short = site({ siteId: "short" });
    short.window = short.window && {
      ...short.window,
      requestedDays: 90,
      clamped: true,
      complete: false,
      current: { ...short.window.current, days: 7 },
    };
    const portfolio = summarizePortfolio([site({ siteId: "full" }), short], 28);
    expect(portfolio.reporting).toBe(1);
    expect(portfolio.sessions).toBe(100);
    expect(portfolio.excluded).toBe(1);
  });

  it("falls back to short-window sites rather than reporting nothing", () => {
    const only = site({ siteId: "only" });
    only.window = only.window && {
      ...only.window,
      requestedDays: 90,
      clamped: true,
      complete: false,
      current: { ...only.window.current, days: 7 },
    };
    const portfolio = summarizePortfolio([only], 28);
    expect(portfolio.reporting).toBe(1);
    expect(portfolio.sessions).toBe(100);
    expect(portfolio.excluded).toBe(0);
  });
});
