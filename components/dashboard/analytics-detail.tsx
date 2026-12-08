import Link from "next/link";
import type { Ga4SiteMetrics } from "@/lib/analytics/ga4-dashboard";
import {
  AnalyticsStat,
  analyticsSourceNote,
  formatAnalyticsCount,
  formatAnalyticsDelta,
  formatAnalyticsRate,
} from "@/components/dashboard/analytics-metrics";
import { AnalyticsTrafficChart } from "@/components/dashboard/analytics-traffic-chart";
import { cn } from "@/lib/utils";

function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return "—";
  const whole = Math.round(seconds);
  const minutes = Math.floor(whole / 60);
  const rest = whole % 60;
  return minutes > 0 ? `${minutes}m ${rest}s` : `${rest}s`;
}

/**
 * GA4 detail for one site. Everything here comes from saved snapshots, so the
 * panel never calls Google and a page render cannot trigger a sync.
 */
export function AnalyticsDetail({ metrics, siteId, days }: { metrics: Ga4SiteMetrics; siteId: string; days: number }) {
  const note = analyticsSourceNote(metrics);
  const window = metrics.window;
  const weekly = metrics.weekly;
  const breakdown = metrics.breakdown;

  return (
    <section className="panel p-4 sm:p-5" aria-labelledby="analytics-heading">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="min-w-0">
          <h2 id="analytics-heading" className="font-heading text-lg font-semibold">
            Analytics (GA4)
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {metrics.property?.id ? `property ${metrics.property.id}` : "no property connected"}
            {metrics.property?.status && metrics.property.status !== "ACTIVE" ? ` · grant ${metrics.property.status.toLowerCase()}` : ""}
          </p>
        </div>
        {metrics.sync?.status && (
          <span
            className={cn(
              "rounded-full border px-2.5 py-1 text-[11px]",
              metrics.sync.errorCode
                ? "border-[var(--a-warning-300)] text-[var(--a-warning-700)]"
                : "border-border text-muted-foreground"
            )}
          >
            last sync {metrics.sync.status}
            {metrics.sync.at ? ` · ${metrics.sync.at.slice(0, 10)}` : ""}
          </span>
        )}
      </div>

      <p
        className={cn(
          "mt-2 text-[11px]",
          note.tone === "error" && "text-danger",
          note.tone === "warning" && "text-[var(--a-warning-700)]",
          note.tone === "neutral" && "text-muted-foreground"
        )}
      >
        {note.text}
      </p>

      {metrics.status === "missing" ? (
        <p className="mt-4 rounded-lg border border-dashed border-border/70 bg-muted/20 px-3 py-4 text-sm text-muted-foreground">
          Connect a GA4 property to this site in provisioning to report sessions, engaged
          sessions and on-site behaviour here.{" "}
          <Link href={`/sites/${siteId}/settings`} className="text-primary hover:underline">
            Site settings →
          </Link>
        </p>
      ) : window ? (
        <>
          <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
            <AnalyticsStat
              label="Sessions"
              value={formatAnalyticsCount(window.current.sessions)}
              delta={formatAnalyticsDelta(window.delta.sessions)}
              hint={window.previous ? "vs previous window" : "no comparable previous window"}
            />
            <AnalyticsStat
              label="Page views"
              value={formatAnalyticsCount(window.current.pageViews)}
              delta={formatAnalyticsDelta(window.delta.pageViews)}
              hint={window.previous ? "vs previous window" : "no comparable previous window"}
            />
            <AnalyticsStat
              label="Engaged rate"
              value={formatAnalyticsRate(window.current.engagementRate)}
              delta={
                window.delta.engagementRate === null
                  ? undefined
                  : formatAnalyticsDelta(window.delta.engagementRate, "pp")
              }
              hint={
                window.current.engagedSessions === null
                  ? "not captured in this snapshot yet"
                  : `${formatAnalyticsCount(window.current.engagedSessions)} engaged sessions`
              }
            />
            <AnalyticsStat
              label="Avg daily users"
              value={formatAnalyticsCount(window.current.avgDailyUsers)}
              // Unique users cannot be summed across days, so the card reports
              // a daily average and the delta compares averages.
              delta={formatAnalyticsDelta(window.delta.avgDailyUsers)}
              hint={`average over ${window.current.days} measured days · users are not additive`}
            />
          </div>

          {weekly && Object.keys(weekly.current).length > 0 && (
            <dl className="mt-3 flex flex-wrap gap-x-6 gap-y-1 text-[11px] text-muted-foreground">
              <div className="flex gap-1.5">
                <dt>Unique users (last synced 7 days)</dt>
                <dd className="font-data text-foreground">
                  {formatAnalyticsCount(weekly.current.totalUsers ?? weekly.current.activeUsers ?? null)}
                </dd>
              </div>
              <div className="flex gap-1.5">
                <dt>New users</dt>
                <dd className="font-data text-foreground">{formatAnalyticsCount(weekly.current.newUsers ?? null)}</dd>
              </div>
              <div className="flex gap-1.5">
                <dt>Avg session</dt>
                <dd className="font-data text-foreground">
                  {formatDuration(weekly.current.averageSessionDuration)}
                </dd>
              </div>
              <div className="flex gap-1.5">
                <dt>Events</dt>
                <dd className="font-data text-foreground">{formatAnalyticsCount(window.current.eventCount)}</dd>
              </div>
            </dl>
          )}

          <div className="mt-4">
            <AnalyticsTrafficChart
              series={window.series}
              label={`${window.current.startDate} → ${window.current.endDate}`}
            />
          </div>

          {breakdown && (
            <div className="mt-4 grid gap-4 lg:grid-cols-2">
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-[0.12em] text-muted-foreground">
                  Channels
                </h3>
                <p className="text-[10px] text-muted-foreground">
                  {breakdown.coverage.startDate && breakdown.coverage.endDate
                    ? `${breakdown.coverage.startDate} → ${breakdown.coverage.endDate} (saved history, not the selected window)`
                    : "saved history"}
                </p>
                <ul className="mt-2 space-y-1.5">
                  {breakdown.channels.map((row) => (
                    <li key={row.channel} className="flex items-baseline justify-between gap-2 text-sm">
                      <span className="min-w-0 truncate text-foreground">{row.channel}</span>
                      <span className="font-data text-xs text-muted-foreground">
                        {formatAnalyticsCount(row.sessions)} sessions
                        {row.engagementRate !== null ? ` · ${formatAnalyticsRate(row.engagementRate)} engaged` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-[0.12em] text-muted-foreground">
                  Top landing pages
                </h3>
                <p className="text-[10px] text-muted-foreground">
                  {breakdown.pages.length} of the busiest saved pages, same coverage
                </p>
                <ul className="mt-2 space-y-1.5">
                  {breakdown.pages.map((row) => (
                    <li key={row.path} className="flex items-baseline justify-between gap-2 text-sm">
                      <span className="min-w-0 truncate font-mono text-xs text-foreground">{row.path}</span>
                      <span className="font-data text-xs text-muted-foreground">
                        {formatAnalyticsCount(row.views)} views
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}

          {days !== window.current.days && (
            <p className="mt-3 text-[10px] text-muted-foreground">
              The {days}-day selector is clamped to the GA4 history the worker keeps
              ({window.current.days} days). GSC cards on this page still use the full {days} days.
            </p>
          )}
        </>
      ) : (
        weekly && (
          <div className="mt-4">
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <AnalyticsStat
                label="Sessions"
                value={formatAnalyticsCount(weekly.current.sessions ?? null)}
                delta={formatAnalyticsDelta(weekly.deltaPct.sessions ?? null)}
                hint="last synced week"
              />
              <AnalyticsStat
                label="Page views"
                value={formatAnalyticsCount(weekly.current.screenPageViews ?? null)}
                delta={formatAnalyticsDelta(weekly.deltaPct.screenPageViews ?? null)}
                hint="last synced week"
              />
              <AnalyticsStat
                label="Engagement rate"
                value={formatAnalyticsRate(weekly.current.engagementRate ?? null)}
                hint={`${formatAnalyticsCount(weekly.current.engagedSessions ?? null)} engaged sessions`}
              />
              <AnalyticsStat
                label="Active users"
                value={formatAnalyticsCount(weekly.current.activeUsers ?? weekly.current.totalUsers ?? null)}
                delta={formatAnalyticsDelta(weekly.deltaPct.activeUsers ?? null)}
                hint="last synced week"
              />
            </div>
            <p className="mt-3 text-[11px] text-muted-foreground">
              This snapshot predates daily history capture, so it can only report that week&apos;s
              totals. The next GA4 sync adds a {90}-day daily history and this panel switches to
              the selected window.
            </p>
          </div>
        )
      )}
    </section>
  );
}
