import { getUserIdFromCookies } from "@/lib/session-helper";
import { db } from "@/lib/db";
import { redirect } from "next/navigation";
import { PageHeader } from "@/components/ui/page-header";
import { EmptyState } from "@/components/ui/empty-state";
import { CrawlButton } from "@/components/sites/action-buttons";
import { CrawlStatusPoller } from "@/components/sites/crawl-status-poller";
import { CrawlFixQueue } from "@/components/sites/crawl-fix-queue";
import { CrawlBriefActions } from "@/components/sites/crawl-brief-actions";
import { loadCrawlHealth } from "@/lib/crawler/load-health";
import { toFixGroupView } from "@/lib/crawler/health";
import { cn } from "@/lib/utils";

interface Props {
  params: Promise<{ siteId: string }>;
}

const STATUS_LABELS: Record<number, string> = {
  200: "Audited",
  301: "Redirect",
  302: "Redirect",
  404: "Dead",
  410: "Gone",
  429: "Rate-limited",
  500: "Server error",
  503: "Unavailable",
};

export default async function CrawlHealthPage({ params }: Props) {
  const userId = await getUserIdFromCookies();
  const { siteId } = await params;
  if (!userId) redirect("/login");

  const site = await db.site.findUnique({
    where: { id: siteId },
    select: { id: true, domain: true },
  });
  if (!site) redirect("/sites");

  const view = await loadCrawlHealth(siteId);

  if (!view) {
    return (
      <div>
        <PageHeader
          eyebrow={site.domain}
          title="Crawl health"
          description="What is broken, what it costs, and how to fix it"
          actions={<CrawlButton siteId={siteId} />}
        />
        <EmptyState
          icon="◎"
          title="No crawl yet"
          description="Run a crawl to get a fix queue: every problem, the pages it affects, and the change that resolves it."
        />
      </div>
    );
  }

  const { brief, crawl, runningCrawl } = view;
  const fixes = brief.fixes.map((group) => toFixGroupView(group));
  const setupGaps = brief.setupGaps.map((group) => toFixGroupView(group));
  const crawlGaps = brief.crawlGaps.map((group) => toFixGroupView(group));
  const briefEndpoint = `/crawlseo/api/sites/${siteId}/crawl/health`;

  const auditPages = await db.auditPage.findMany({
    where: { crawlId: crawl.id },
    orderBy: { contentScore: "desc" },
    take: 50,
    select: {
      id: true,
      url: true,
      statusCode: true,
      contentScore: true,
      wordCount: true,
      h1Count: true,
      imagesMissingAlt: true,
      imageCount: true,
      responseTimeMs: true,
    },
  });

  const tone =
    (crawl.healthScore ?? 0) >= 80 ? "good" : (crawl.healthScore ?? 0) >= 60 ? "mid" : "bad";

  return (
    <div>
      <PageHeader
        eyebrow={site.domain}
        title="Crawl health"
        description="Every problem the last crawl found, what it costs, and how to fix it"
        actions={
          <>
            <CrawlBriefActions endpoint={briefEndpoint} domain={site.domain} />
            <CrawlButton siteId={siteId} />
          </>
        }
      />

      {runningCrawl && (
        <CrawlStatusPoller siteId={siteId} crawlId={runningCrawl.id} />
      )}

      <div className="mb-6 grid grid-cols-2 gap-4 lg:grid-cols-4">
        <ScoreCard
          label="Health"
          value={crawl.healthScore != null ? `${crawl.healthScore}` : "—"}
          hint="/100"
          tone={tone}
        />
        <ScoreCard
          label="Points lost"
          value={`${brief.score.pointsLost}`}
          hint="across all problems"
        />
        <ScoreCard
          label="Pages audited"
          value={String(crawl.pagesFound)}
          hint={
            crawl.maxPages == null
              ? "crawled"
              : crawl.maxPages >= crawl.pagesFound
                ? `cap ${crawl.maxPages}`
                : "cap not recorded"
          }
        />
        <ScoreCard
          label="Issues"
          value={String(crawl.issuesFound)}
          hint={`${brief.fixes.length} fix groups`}
        />
      </div>

      <p className="mb-6 text-xs text-muted-foreground">
        Last crawl{" "}
        {crawl.finishedAt ? new Date(crawl.finishedAt).toLocaleString() : "in progress"}
        {brief.coverage.rateLimited.length > 0 &&
          ` · ${brief.coverage.rateLimited.length} URLs not audited (rate-limited)`}
        {" · "}
        Copy AI brief puts the whole report (score, every affected URL, the fix) on your
        clipboard for an agent; MCP clients can call{" "}
        <code className="font-data text-foreground">get_crawl_health</code> instead.
      </p>

      {!brief.score.reconciled && (
        <div className="mb-6 rounded-lg border border-warning/40 bg-warning/10 px-4 py-3 text-sm text-warning">
          This crawl&apos;s stored score is {brief.score.stored ?? "—"}, but its stored issues add up to{" "}
          {brief.score.computed}. The report below is built from the stored issues. Re-run the crawl to
          write a report whose deductions reconcile with the score.
        </div>
      )}

      <CrawlFixQueue
        fixes={fixes}
        setupGaps={setupGaps}
        crawlGaps={crawlGaps}
        pagesAudited={crawl.pagesFound}
      />

      <section className="panel mt-6 overflow-hidden">
        <div className="border-b border-border/60 px-5 py-4">
          <h2 className="font-heading text-lg font-semibold">Coverage</h2>
          <p className="text-sm text-muted-foreground">
            What the crawl reached, so the score&apos;s denominator is visible.
          </p>
        </div>
        <div className="grid gap-6 px-5 py-4 md:grid-cols-2">
          <div>
            <p className="text-[11px] uppercase tracking-[0.14em] text-muted-foreground">
              Responses
            </p>
            <ul className="mt-2 space-y-1 text-sm">
              {brief.coverage.byStatus.map((row) => (
                <li key={row.statusCode} className="flex items-center justify-between gap-4">
                  <span className="text-muted-foreground">
                    {STATUS_LABELS[row.statusCode] ?? "Other"} ({row.statusCode})
                  </span>
                  <span className="font-data text-foreground">{row.count}</span>
                </li>
              ))}
            </ul>
          </div>
          <div>
            <p className="text-[11px] uppercase tracking-[0.14em] text-muted-foreground">
              Sitemap
            </p>
            <p className="mt-2 text-sm text-muted-foreground">
              {brief.coverage.sitemapUrls == null
                ? "No sitemap data in this crawl."
                : `${brief.coverage.sitemapUrls} URLs in the sitemap · ${brief.coverage.missingFromSitemap ?? 0} crawled pages not listed.`}
            </p>
            {brief.coverage.rateLimited.length > 0 && (
              <details className="mt-3">
                <summary className="cursor-pointer text-sm text-warning">
                  {brief.coverage.rateLimited.length} URLs returned 429 and were not audited
                </summary>
                <ul className="mt-2 max-h-48 space-y-1 overflow-y-auto text-[11px] text-muted-foreground">
                  {brief.coverage.rateLimited.map((url) => (
                    <li key={url} className="break-all font-data">
                      {url}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        </div>
      </section>

      {auditPages.length > 0 && (
        <details className="panel mt-6 overflow-hidden">
          <summary className="cursor-pointer border-b border-border/60 px-5 py-4">
            <span className="font-heading text-lg font-semibold">Audited pages</span>
            <span className="ml-2 text-sm text-muted-foreground">
              top {auditPages.length} by content score
            </span>
          </summary>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] text-sm">
              <thead>
                <tr className="border-b border-border/50 bg-muted/20 text-[11px] uppercase tracking-[0.14em] text-muted-foreground">
                  <th className="px-4 py-3 text-left">URL</th>
                  <th className="px-4 py-3 text-right">Status</th>
                  <th className="px-4 py-3 text-right">Score</th>
                  <th className="px-4 py-3 text-right">Words</th>
                  <th className="px-4 py-3 text-right">H1s</th>
                  <th className="px-4 py-3 text-right">Alt missing</th>
                  <th className="px-4 py-3 text-right">Time</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/40">
                {auditPages.map((page) => (
                  <tr key={page.id} className="hover:bg-muted/20">
                    <td className="max-w-md truncate px-4 py-2.5 font-medium" title={page.url}>
                      {page.url}
                    </td>
                    <td className="px-4 py-2.5 text-right font-data">
                      <span
                        className={cn(
                          page.statusCode >= 400
                            ? "text-danger"
                            : page.statusCode >= 300
                              ? "text-warning"
                              : "text-signal",
                        )}
                      >
                        {page.statusCode}
                      </span>
                    </td>
                    <td className="px-4 py-2.5 text-right font-data">{page.contentScore}</td>
                    <td className="px-4 py-2.5 text-right font-data text-muted-foreground">
                      {page.wordCount}
                    </td>
                    <td className="px-4 py-2.5 text-right font-data text-muted-foreground">
                      {page.h1Count}
                    </td>
                    <td className="px-4 py-2.5 text-right font-data text-muted-foreground">
                      {page.imagesMissingAlt > 0 ? (
                        <span className="text-warning">
                          {page.imagesMissingAlt}/{page.imageCount}
                        </span>
                      ) : (
                        0
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-right font-data text-muted-foreground">
                      {page.responseTimeMs}ms
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </div>
  );
}

function ScoreCard({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: string;
  hint?: string;
  tone?: "good" | "mid" | "bad";
}) {
  return (
    <div className="panel p-4">
      <p className="text-[11px] uppercase tracking-[0.14em] text-muted-foreground">{label}</p>
      <p
        className={cn(
          "mt-2 font-heading text-2xl font-semibold",
          tone === "good" && "text-signal",
          tone === "mid" && "text-warning",
          tone === "bad" && "text-danger",
        )}
      >
        {value}
        {hint && <span className="ml-1 text-sm font-normal text-muted-foreground">{hint}</span>}
      </p>
    </div>
  );
}
