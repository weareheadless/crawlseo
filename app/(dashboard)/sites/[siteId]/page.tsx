import Link from "next/link";
import { getUserIdFromCookies } from "@/lib/session-helper";
import { db } from "@/lib/db";
import { redirect } from "next/navigation";
import { DashboardMetrics } from "@/components/dashboard/metrics";
import { TrafficChart } from "@/components/dashboard/traffic-chart";
import { TopKeywords } from "@/components/dashboard/top-keywords";
import { PageHeader } from "@/components/ui/page-header";
import { SyncButton } from "@/components/sites/sync-button";
import { DataLagBadge } from "@/components/ui/data-lag-badge";
import {
  CrawlButton,
  VitalsButton,
} from "@/components/sites/action-buttons";
import { CsvExportButton } from "@/components/ui/csv-export-button";
import { TimeframeSelect } from "@/components/sites/timeframe-select";
import { parseSeoTimeframe } from "@/lib/seo-timeframes";
import { getFunnelOverview } from "@/lib/funnel/views";
import { readPlanForSite } from "@/lib/plan/read";
import { PlanBoard } from "@/components/funnel/plan-board";
import { TaxonomyReviewNotice } from "@/components/research/taxonomy-review-notice";
import { loadGa4ForSites } from "@/lib/analytics/ga4-dashboard";
import { AnalyticsDetail } from "@/components/dashboard/analytics-detail";

interface SitePageProps {
  params: Promise<{ siteId: string }>;
  searchParams: Promise<{ days?: string }>;
}

export default async function SiteOverviewPage({ params, searchParams }: SitePageProps) {
  const userId = await getUserIdFromCookies();
  const { siteId } = await params;
  const days = parseSeoTimeframe((await searchParams).days);
  if (!userId) redirect("/login");

  const site = await db.site.findUnique({
    where: { id: siteId },
    select: {
      id: true,
      userId: true,
      domain: true,
      gscProperty: true,
      projectId: true,
      _count: { select: { keywords: true, pages: true } },
    },
  });

  if (!site) {
    redirect("/sites");
  }

  const [latestCrawl, latestVital, funnel, analytics, plan] = await Promise.all([
    db.crawl.findFirst({
      where: { siteId, status: "COMPLETED" },
      orderBy: { finishedAt: "desc" },
      select: { healthScore: true, issuesFound: true, pagesFound: true, finishedAt: true },
    }),
    db.vitalsReport.findFirst({
      where: { siteId },
      orderBy: { date: "desc" },
      select: { perfScore: true, lcp: true, url: true },
    }),
    site.projectId ? getFunnelOverview(db, site.projectId, site.id) : Promise.resolve(null),
    loadGa4ForSites([site.id], days),
    readPlanForSite(db as never, siteId),
  ]);
  const analyticsMetrics = analytics.get(site.id);

  return (
    <div>
      <PageHeader
        eyebrow="Site"
        title={site.domain}
        description={site.gscProperty || "Search Console property"}
        actions={
          <div className="flex flex-wrap items-start gap-2">
            <DataLagBadge />
            <TimeframeSelect value={days} />
            <SyncButton siteId={siteId} days={days} />
            <CrawlButton siteId={siteId} />
            <VitalsButton siteId={siteId} />
          </div>
        }
      />

      <TaxonomyReviewNotice siteId={siteId} />

      {/* The board (SPEC §5): the plan in CrawlSEO's order, replacing the old
          overview's loss-first "what to play next" panels. */}
      <PlanBoard siteId={siteId} plan={plan} />

      {/* The funnel, in order. Each stage links to its surface. */}
      <ol className="mb-6 grid grid-cols-1 gap-2 sm:grid-cols-5">
        {[
          { label: "Demand map", value: funnel ? `${funnel.clusters} clusters` : "no project", href: `/sites/${siteId}/demand` },
          { label: "Opportunities", value: funnel ? `${funnel.counts.detected} detected` : "—", href: `/sites/${siteId}/opportunities` },
          { label: "Work", value: funnel ? `${funnel.counts.accepted + funnel.counts.inProgress} accepted` : "—", href: `/sites/${siteId}/work` },
          { label: "Delivery", value: funnel ? `${funnel.counts.closed} closed` : "—", href: `/sites/${siteId}/work` },
          { label: "Evidence", value: funnel ? `${funnel.evidenceTotal} records` : "—", href: `/sites/${siteId}/evidence` },
        ].map((stage, index) => (
          <li key={stage.label}>
            <Link
              href={stage.href}
              className="panel block px-3 py-2 transition hover:border-primary/40"
            >
              <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                {index + 1} · {stage.label}
              </p>
              <p className="mt-0.5 text-xs text-foreground">{stage.value}</p>
            </Link>
          </li>
        ))}
      </ol>

      {site._count.keywords === 0 && site._count.pages === 0 ? (
        <div className="mb-4 rounded-lg border border-dashed border-border/70 bg-muted/20 px-4 py-3 text-sm text-muted-foreground">
          <strong className="font-medium text-foreground">No query data yet.</strong>{" "}
          Search Console has not reported queries for this site in the selected window. Crawl health,
          opportunities and page-level rows stay available; run a sync to refresh.
        </div>
      ) : null}
      <div className="space-y-6">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div className="panel p-4">
              <p className="text-[11px] uppercase tracking-[0.14em] text-muted-foreground">
                Crawl health
              </p>
              <p className="mt-1 font-heading text-2xl font-semibold text-foreground">
                {latestCrawl?.healthScore != null ? `${latestCrawl.healthScore}/100` : "—"}
              </p>
              <p className="text-xs text-muted-foreground">
                {latestCrawl
                  ? `${latestCrawl.pagesFound} pages · ${latestCrawl.issuesFound} issues`
                  : "Run a crawl"}
              </p>
            </div>
            <div className="panel p-4">
              <p className="text-[11px] uppercase tracking-[0.14em] text-muted-foreground">
                Open opportunities
              </p>
              <p className="mt-1 font-heading text-2xl font-semibold text-signal">
                {funnel ? funnel.counts.detected + funnel.counts.accepted + funnel.counts.inProgress : "—"}
              </p>
              <p className="text-xs text-muted-foreground">detected and not yet closed</p>
            </div>
            <div className="panel p-4">
              <p className="text-[11px] uppercase tracking-[0.14em] text-muted-foreground">
                Latest perf score
              </p>
              <p className="mt-1 font-heading text-2xl font-semibold text-foreground">
                {latestVital?.perfScore ?? "—"}
              </p>
              <p className="truncate text-xs text-muted-foreground">
                {latestVital?.url || "Check vitals"}
              </p>
            </div>
          </div>

          <DashboardMetrics siteId={siteId} days={days} />
          {analyticsMetrics && (
            <AnalyticsDetail metrics={analyticsMetrics} siteId={siteId} days={days} />
          )}
          <TrafficChart siteId={siteId} days={days} />
          <TopKeywords siteId={siteId} days={days} />

          <div className="flex flex-wrap gap-2">
            <CsvExportButton siteId={siteId} type="keywords" />
            <CsvExportButton siteId={siteId} type="pages" />
          </div>
        </div>
    </div>
  );
}
