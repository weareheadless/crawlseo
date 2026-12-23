import Link from "next/link";
import { getUserIdFromCookies } from "@/lib/session-helper";
import { db } from "@/lib/db";
import { visibleSiteWhere } from "@/lib/sites/visible";
import { redirect } from "next/navigation";
import { getSitePeriodMetrics, formatCompact } from "@/lib/seo-metrics";
import { PageHeader } from "@/components/ui/page-header";
import { EmptyState } from "@/components/ui/empty-state";
import { AddSiteModal } from "@/components/sites/add-site-modal";
import { OnboardingChecklist } from "@/components/dashboard/onboarding-checklist";
import { DataLagBadge } from "@/components/ui/data-lag-badge";
import { formatDeltaPercent } from "@/lib/format";
import { cn } from "@/lib/utils";
import { getSupersededSiteIds } from "@/lib/research/execution-authority";
import { TimeframeSelect } from "@/components/sites/timeframe-select";
import { parseSeoTimeframe } from "@/lib/seo-timeframes";
import { loadGa4ForSites, summarizePortfolio } from "@/lib/analytics/ga4-dashboard";
import { AnalyticsPortfolioStrip } from "@/components/dashboard/analytics-portfolio-strip";
import { formatAnalyticsCount, formatAnalyticsDelta } from "@/components/dashboard/analytics-metrics";

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ all?: string; days?: string }>;
}) {
  const userId = await getUserIdFromCookies();
  if (!userId) redirect("/login");
  const query = await searchParams;
  const showAll = query.all === "1";
  const days = parseSeoTimeframe(query.days);

  // Single-operator CrawlSEO: show all sites regardless of provisioning path.
  const [queriedSites, superseded] = await Promise.all([
    db.site.findMany({
      where: visibleSiteWhere,
      select: {
        id: true,
        domain: true,
        gscProperty: true,
        _count: { select: { keywords: true, pages: true, crawls: true } },
      },
      orderBy: { domain: "asc" },
    }),
    getSupersededSiteIds(),
  ]);
  const allSites = queriedSites.filter((site) => !superseded.has(site.id));
  const sites = showAll
    ? allSites
    : allSites.filter((site) =>
        site._count.keywords > 0 || site._count.pages > 0 || site._count.crawls > 0,
      );

  // Onboarding state
  const hasSites = sites.length > 0;
  const hasGscConnected = sites.some((s) => s.gscProperty);
  // A low-volume property can persist page rows while Google withholds query
  // rows; either observation means the first sync landed.
  const hasSyncedData = sites.some((s) => s._count.keywords > 0 || s._count.pages > 0);
  const hasCrawled = sites.some((s) => s._count.crawls > 0);
  const firstSiteId = sites[0]?.id;

  if (sites.length === 0) {
    return (
      <div>
        <PageHeader
          eyebrow="Workspace"
          title="Welcome to CrawlSEO"
          description="Connect Google Search Console properties to track rankings, traffic, and opportunity."
          actions={<AddSiteModal triggerLabel="Connect first site" />}
        />
        <OnboardingChecklist
          hasSites={false}
          hasGscConnected={false}
          hasSyncedData={false}
          hasCrawled={false}
        />
        <EmptyState
          icon="↗"
          title="No sites connected"
          description="Import a GSC property to start monitoring organic search performance. Read-only access only."
          actionLabel="Add site"
          actionHref="/sites"
        />
      </div>
    );
  }

  const siteCards = await Promise.all(
    sites.map(async (site) => {
      // Search Console can return page rows while withholding query rows for a
      // low-volume site. Treat either observation as real data; "no keywords"
      // alone means the query report was sampled empty, not that nothing synced.
      if (site._count.keywords === 0 && site._count.pages === 0) {
        return {
          site,
          metrics: null as Awaited<ReturnType<typeof getSitePeriodMetrics>> | null,
        };
      }
      try {
        const metrics = await getSitePeriodMetrics(site.id, days);
        return { site, metrics };
      } catch {
        return { site, metrics: null };
      }
    })
  );

  // Saved GA4 observations for every card in one pass, never per card: this is
  // the same data the site page renders, read from AnalyticsSnapshot only.
  const analyticsBySite = await loadGa4ForSites(allSites.map((site) => site.id), days);
  const portfolio = summarizePortfolio(analyticsBySite.values(), days);

  return (
    <div>
      <PageHeader
        eyebrow="Workspace"
        title="Portfolio overview"
        description={showAll
          ? `${allSites.length} sites including empty records · last ${days} days vs prior period`
          : `${sites.length} of ${allSites.length} sites with data · last ${days} days vs prior period`}
        actions={
          <div className="flex items-center gap-3">
            <DataLagBadge />
            <TimeframeSelect value={days} />
            <Link
              href={showAll ? "/dashboard" : "/dashboard?all=1"}
              className="rounded-lg border border-border bg-background px-3 py-2 text-xs font-medium text-muted-foreground transition hover:text-foreground"
            >
              {showAll ? "Only with data" : `Show all ${allSites.length}`}
            </Link>
            <AddSiteModal />
          </div>
        }
      />

      {/* Onboarding checklist */}
      <OnboardingChecklist
        hasSites={hasSites}
        hasGscConnected={hasGscConnected}
        hasSyncedData={hasSyncedData}
        hasCrawled={hasCrawled}
        firstSiteId={firstSiteId}
      />

      <div className="mb-4">
        <AnalyticsPortfolioStrip portfolio={portfolio} days={days} />
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
        {siteCards.map(({ site, metrics }) => {
          const analytics = analyticsBySite.get(site.id);
          return (
          <Link
            key={site.id}
            href={`/sites/${site.id}`}
            className="panel group relative block overflow-hidden p-5 transition hover:border-signal/40"
          >
            <div className="absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-signal/30 to-transparent opacity-0 transition group-hover:opacity-100" />
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h2 className="truncate font-heading text-lg font-semibold text-foreground">
                  {site.domain}
                </h2>
                <p className="mt-0.5 truncate text-xs text-muted-foreground">
                  {site.gscProperty}
                </p>
              </div>
              <span className="text-signal opacity-0 transition group-hover:opacity-100">
                →
              </span>
            </div>

            {!metrics ? (
              <div className="mt-6 rounded-lg border border-dashed border-border/70 bg-muted/20 px-3 py-4 text-sm text-muted-foreground">
                No query data yet. Search Console has no rows for this site.
              </div>
            ) : (
              <div className="mt-5 grid grid-cols-2 gap-3">
                <Stat
                  label="Clicks"
                  value={formatCompact(metrics.current.clicks)}
                  delta={formatDeltaPercent(metrics.deltas.clicks)}
                  positive={metrics.deltas.clicks >= 0}
                />
                <Stat
                  label="Impressions"
                  value={formatCompact(metrics.current.impressions)}
                  delta={formatDeltaPercent(metrics.deltas.impressions)}
                  positive={metrics.deltas.impressions >= 0}
                />
                <Stat
                  label="Avg pos"
                  value={
                    metrics.current.avgPosition > 0
                      ? metrics.current.avgPosition.toFixed(1)
                      : "—"
                  }
                  delta={
                    metrics.deltas.avgPosition === 0
                      ? "0"
                      : `${metrics.deltas.avgPosition > 0 ? "+" : ""}${metrics.deltas.avgPosition.toFixed(1)}`
                  }
                  positive={metrics.deltas.avgPosition >= 0}
                />
                <Stat
                  label="Keywords"
                  value={metrics.current.uniqueKeywords.toLocaleString()}
                />
              </div>
            )}

            <SiteAnalyticsLine analytics={analytics} />
          </Link>
          );
        })}
      </div>
    </div>
  );
}

/**
 * The GA4 line on a portfolio card: one number that follows the site even when
 * Search Console has no rows, plus the coverage caveat when it applies.
 */
function SiteAnalyticsLine({
  analytics,
}: {
  analytics: import("@/lib/analytics/ga4-dashboard").Ga4SiteMetrics | undefined;
}) {
  if (!analytics || analytics.status === "missing") {
    return (
      <p className="mt-3 border-t border-border/50 pt-3 text-[11px] text-muted-foreground">
        No GA4 property connected
      </p>
    );
  }
  if (analytics.status === "invalid") {
    return (
      <p className="mt-3 border-t border-border/50 pt-3 text-[11px] text-danger">
        Saved GA4 snapshot unreadable
      </p>
    );
  }

  const sessions = analytics.window?.current.sessions ?? analytics.weekly?.current.sessions ?? null;
  const views = analytics.window?.current.pageViews ?? analytics.weekly?.current.screenPageViews ?? null;
  const delta = analytics.window
    ? analytics.window.delta.sessions
    : analytics.weekly?.deltaPct.sessions ?? null;
  const clamped = analytics.window?.clamped === true;
  const failed = Boolean(analytics.sync?.errorCode);
  // A weekly-only snapshot reports one saved week, not the selected window.
  // Say which, or the number reads as if it covered the whole range.
  const weekly = analytics.mode === "weekly";

  return (
    <div className="mt-3 flex flex-wrap items-baseline gap-x-3 gap-y-1 border-t border-border/50 pt-3">
      <span className="text-[10px] uppercase tracking-[0.14em] text-muted-foreground">GA4</span>
      <span className="font-data text-xs text-foreground">
        {formatAnalyticsCount(sessions)} sessions
      </span>
      <span className="font-data text-[11px] text-muted-foreground">
        {formatAnalyticsCount(views)} views
      </span>
      {weekly && <span className="text-[10px] text-muted-foreground">1 saved week</span>}
      {delta !== null && (
        <span
          className={cn(
            "font-data text-[11px]",
            Math.abs(delta) < 0.05
              ? "text-muted-foreground"
              : delta > 0
                ? "text-signal"
                : "text-danger"
          )}
        >
          {formatAnalyticsDelta(delta)}
        </span>
      )}
      {clamped && <span className="text-[10px] text-[var(--a-warning-700)]">partial window</span>}
      {failed && <span className="text-[10px] text-[var(--a-warning-700)]">last sync failed</span>}
      {analytics.stale && !failed && (
        <span className="text-[10px] text-[var(--a-warning-700)]">
          stale{analytics.capturedAt ? ` · ${analytics.capturedAt.slice(0, 10)}` : ""}
        </span>
      )}
    </div>
  );
}

function Stat({
  label,
  value,
  delta,
  positive,
}: {
  label: string;
  value: string;
  delta?: string;
  positive?: boolean;
}) {
  return (
    <div className="rounded-lg border border-border/50 bg-panel/80 px-3 py-2.5">
      <p className="text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
        {label}
      </p>
      <div className="mt-1 flex items-baseline justify-between gap-2">
        <p className="font-data text-base font-semibold text-foreground">{value}</p>
        {delta !== undefined && (
          <span
            className={cn(
              "font-data text-[11px] font-medium",
              positive ? "text-signal" : "text-danger"
            )}
          >
            {delta}
          </span>
        )}
      </div>
    </div>
  );
}
