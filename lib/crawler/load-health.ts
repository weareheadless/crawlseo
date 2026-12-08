import { db } from "@/lib/db";
import {
  buildCrawlHealthBrief,
  type CrawlHealthBrief,
  type CrawlHealthCoverage,
} from "./health-brief";
import type { HealthIssue } from "./health";

type CrawlSummaryDetails = {
  kind?: string;
  sitemapUrls?: number;
  missingFromSitemap?: number;
  rateLimited?: string[];
};

export type CrawlHealthView = {
  brief: CrawlHealthBrief;
  crawl: {
    id: string;
    status: string;
    startedAt: Date | null;
    finishedAt: Date | null;
    pagesFound: number;
    issuesFound: number;
    healthScore: number | null;
    maxPages: number | null;
  };
  runningCrawl: { id: string; pagesFound: number; startedAt: Date | null } | null;
};

/**
 * Load one crawl's health brief. The page and the JSON API both call this, so
 * what a person sees and what an AI reads are built from the same rows and the
 * same arithmetic.
 */
export async function loadCrawlHealth(siteId: string): Promise<CrawlHealthView | null> {
  const site = await db.site.findUnique({
    where: { id: siteId },
    select: { id: true, domain: true },
  });
  if (!site) return null;

  const [runningCrawl, latest] = await Promise.all([
    db.crawl.findFirst({
      where: { siteId, status: "RUNNING" },
      select: { id: true, pagesFound: true, startedAt: true },
    }),
    db.crawl.findFirst({
      where: { siteId, status: "COMPLETED" },
      orderBy: { finishedAt: "desc" },
      select: {
        id: true,
        status: true,
        startedAt: true,
        finishedAt: true,
        pagesFound: true,
        issuesFound: true,
        healthScore: true,
        maxPages: true,
      },
    }),
  ]);

  if (!latest) return null;

  // Every issue, not a slice: a capped list once made the score impossible to
  // explain, and the fix queue has to name every affected URL.
  const [issues, summaryIssue, statusRows, rateLimitedPages] = await Promise.all([
    db.crawlIssue.findMany({
      where: { crawlId: latest.id },
      select: { url: true, type: true, severity: true, message: true, details: true },
    }),
    db.crawlIssue.findFirst({
      where: {
        crawlId: latest.id,
        details: { path: ["kind"], equals: "crawl_summary" },
      },
      select: { details: true },
    }),
    db.auditPage.groupBy({
      by: ["statusCode"],
      where: { crawlId: latest.id },
      _count: { _all: true },
    }),
    db.auditPage.findMany({
      where: { crawlId: latest.id, statusCode: 429 },
      select: { url: true },
    }),
  ]);

  const summary = (summaryIssue?.details ?? {}) as CrawlSummaryDetails;
  const coverage: CrawlHealthCoverage = {
    byStatus: statusRows
      .map((row) => ({ statusCode: row.statusCode, count: row._count._all }))
      .sort((a, b) => a.statusCode - b.statusCode),
    rateLimited: Array.isArray(summary.rateLimited)
      ? summary.rateLimited
      : rateLimitedPages.map((page) => page.url),
    sitemapUrls: typeof summary.sitemapUrls === "number" ? summary.sitemapUrls : null,
    missingFromSitemap:
      typeof summary.missingFromSitemap === "number"
        ? summary.missingFromSitemap
        : null,
  };

  const healthIssues: HealthIssue[] = issues.map((issue) => ({
    url: issue.url,
    type: issue.type,
    severity: issue.severity,
    message: issue.message,
    details: issue.details,
  }));

  const brief = buildCrawlHealthBrief({
    site,
    crawl: {
      id: latest.id,
      startedAt: latest.startedAt?.toISOString() ?? null,
      finishedAt: latest.finishedAt?.toISOString() ?? null,
      pagesFound: latest.pagesFound,
      issuesFound: latest.issuesFound,
      healthScore: latest.healthScore,
      maxPages: latest.maxPages,
    },
    issues: healthIssues,
    coverage,
  });

  return { brief, crawl: latest, runningCrawl };
}
