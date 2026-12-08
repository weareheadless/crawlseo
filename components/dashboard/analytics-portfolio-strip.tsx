import type { Ga4Portfolio } from "@/lib/analytics/ga4-dashboard";
import {
  AnalyticsStat,
  formatAnalyticsCount,
  formatAnalyticsDelta,
} from "@/components/dashboard/analytics-metrics";
import { cn } from "@/lib/utils";

/**
 * Portfolio-wide GA4 strip. Every figure spans only the sites that reported
 * Analytics, and the counts make the base visible so a total is never read as
 * "all sites".
 */
export function AnalyticsPortfolioStrip({
  portfolio,
  days,
}: {
  portfolio: Ga4Portfolio;
  days: number;
}) {
  const { reporting, captured, missing, stale, mixedCoverage, delta, excluded } = portfolio;

  if (captured === 0) {
    return (
      <section className="panel p-4 sm:p-5">
        <h2 className="font-heading text-lg font-semibold">On-site traffic (GA4)</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          No site has a saved GA4 snapshot yet. Connect a property per tenant in provisioning;
          sessions, engaged sessions and page views appear here after the first sync.
        </p>
      </section>
    );
  }

  const notReporting = missing + excluded;

  return (
    <section className="panel p-4 sm:p-5" aria-labelledby="portfolio-analytics">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="min-w-0">
          <h2 id="portfolio-analytics" className="font-heading text-lg font-semibold">
            On-site traffic (GA4)
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {reporting} {reporting === 1 ? "site reports" : "sites report"} this window
            {excluded > 0 ? ` · ${excluded} saved ${excluded === 1 ? "snapshot" : "snapshots"} cannot answer it` : ""}
            {missing > 0 ? ` · ${missing} without Analytics` : ""}
            {stale > 0 ? ` · ${stale} stale` : ""}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          {mixedCoverage && (
            <span className="rounded-full border border-[var(--a-warning-300)] px-2.5 py-1 text-[var(--a-warning-700)]">
              sites cover different windows — totals are approximate
            </span>
          )}
          <span className="rounded-full border border-border px-2.5 py-1 text-muted-foreground">
            last {days} days where saved
          </span>
        </div>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <AnalyticsStat
          label="Sessions"
          value={formatAnalyticsCount(portfolio.sessions)}
          delta={formatAnalyticsDelta(delta.sessions)}
          hint={`${reporting} reporting ${reporting === 1 ? "site" : "sites"} · ${days}d`}
        />
        <AnalyticsStat
          label="Page views"
          value={formatAnalyticsCount(portfolio.pageViews)}
          delta={formatAnalyticsDelta(delta.pageViews)}
          hint={`${reporting} reporting ${reporting === 1 ? "site" : "sites"} · ${days}d`}
        />
        <AnalyticsStat
          label="Avg daily users / site"
          value={formatAnalyticsCount(portfolio.avgDailyUsers)}
          hint="per reporting site; users are not additive across sites"
        />
        <AnalyticsStat
          label="Not in this total"
          value={String(notReporting)}
          hint={
            notReporting === 0
              ? "every connected site answers this window"
              : "no property, weekly-only snapshot, or no rows yet"
          }
        />
      </div>

      <p className={cn("mt-3 text-[10px]", stale > 0 ? "text-[var(--a-warning-700)]" : "text-muted-foreground")}>
        Portfolio totals add the reporting sites&apos; own sessions and page views over the same
        window. People visiting two sites count twice, so this is reach, not a deduplicated
        audience.
      </p>
    </section>
  );
}
