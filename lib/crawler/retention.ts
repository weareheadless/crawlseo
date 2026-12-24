import type { PrismaClient } from "@prisma/client";

/**
 * Crawl history keeps what the monthly review reads, which compares consecutive
 * crawls. Every crawl of the current and the previous calendar month (UTC) keeps
 * its pages, links and issues; in an older month only the first and the last
 * completed crawl keep them. Any other crawl keeps its summary row (dates, page
 * and issue counts, health score) and loses its page, link and issue rows.
 *
 * A pending or running crawl is never touched, and a crawl with no date is kept:
 * the rule never removes what it cannot place in a month.
 */
export type RetentionCrawl = {
  id: string;
  status: string;
  startedAt?: Date | null;
  finishedAt: Date | null;
};

function monthIndex(date: Date): number {
  return date.getUTCFullYear() * 12 + date.getUTCMonth();
}

/** The crawls whose page, link and issue rows the history keeps as of `asOf`. */
export function keptCrawlIds(crawls: readonly RetentionCrawl[], asOf: Date): Set<string> {
  const kept = new Set<string>();
  const firstWholeMonth = monthIndex(asOf) - 1;
  const completedByMonth = new Map<number, Array<{ id: string; at: number }>>();

  for (const crawl of crawls) {
    if (crawl.status !== "COMPLETED" && crawl.status !== "FAILED") {
      kept.add(crawl.id);
      continue;
    }
    const date = crawl.finishedAt ?? crawl.startedAt ?? null;
    if (!date) {
      kept.add(crawl.id);
      continue;
    }
    const month = monthIndex(date);
    if (month >= firstWholeMonth) {
      kept.add(crawl.id);
      continue;
    }
    // A failed crawl in an older month is never the month's first or last.
    if (crawl.status !== "COMPLETED") continue;
    const bucket = completedByMonth.get(month) ?? [];
    bucket.push({ id: crawl.id, at: date.getTime() });
    completedByMonth.set(month, bucket);
  }

  for (const bucket of completedByMonth.values()) {
    bucket.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
    kept.add(bucket[0]!.id);
    kept.add(bucket[bucket.length - 1]!.id);
  }
  return kept;
}

export type CrawlHistoryDb = Pick<PrismaClient, "crawl" | "auditPage" | "auditLink" | "crawlIssue">;

/** A crawl the rule no longer keeps rows for, with the rows it still holds. */
export type CrawlToPrune = {
  crawlId: string;
  siteId: string;
  status: string;
  finishedAt: Date | null;
  pages: number;
  links: number;
  issues: number;
};

export type CrawlRowCounts = { pages: number; links: number; issues: number };

export type CrawlHistoryPrune = {
  asOf: string;
  dryRun: boolean;
  crawls: CrawlToPrune[];
  totals: CrawlRowCounts & { crawls: number };
};

/** Crawls that still hold page, link or issue rows the rule no longer keeps. */
export async function crawlsToPrune(
  db: CrawlHistoryDb,
  asOf: Date,
  siteIds?: readonly string[]
): Promise<CrawlToPrune[]> {
  const crawls = await db.crawl.findMany({
    where: siteIds?.length ? { siteId: { in: [...siteIds] } } : {},
    select: { id: true, siteId: true, status: true, startedAt: true, finishedAt: true },
    orderBy: [{ siteId: "asc" }, { finishedAt: "asc" }, { id: "asc" }],
  });

  const bySite = new Map<string, typeof crawls>();
  for (const crawl of crawls) {
    const bucket = bySite.get(crawl.siteId) ?? [];
    bucket.push(crawl);
    bySite.set(crawl.siteId, bucket);
  }
  const dropped = [...bySite.values()].flatMap((siteCrawls) => {
    const kept = keptCrawlIds(siteCrawls, asOf);
    return siteCrawls.filter((crawl) => !kept.has(crawl.id));
  });
  if (dropped.length === 0) return [];

  const ids = dropped.map((crawl) => crawl.id);
  const [pages, links, issues] = await Promise.all([
    db.auditPage.groupBy({ by: ["crawlId"], where: { crawlId: { in: ids } }, _count: { _all: true } }),
    db.auditLink.groupBy({ by: ["crawlId"], where: { crawlId: { in: ids } }, _count: { _all: true } }),
    db.crawlIssue.groupBy({ by: ["crawlId"], where: { crawlId: { in: ids } }, _count: { _all: true } }),
  ]);
  const countOf = (rows: Array<{ crawlId: string; _count: { _all: number } }>) =>
    new Map(rows.map((row) => [row.crawlId, row._count._all]));
  const pageCounts = countOf(pages);
  const linkCounts = countOf(links);
  const issueCounts = countOf(issues);

  return dropped
    .map((crawl) => ({
      crawlId: crawl.id,
      siteId: crawl.siteId,
      status: crawl.status,
      finishedAt: crawl.finishedAt,
      pages: pageCounts.get(crawl.id) ?? 0,
      links: linkCounts.get(crawl.id) ?? 0,
      issues: issueCounts.get(crawl.id) ?? 0,
    }))
    .filter((crawl) => crawl.pages + crawl.links + crawl.issues > 0);
}

/**
 * Remove the page, link and issue rows of every crawl the rule no longer keeps.
 * The Crawl row stays. `exportCrawl`, when given, runs before each crawl's rows
 * are deleted and must return the counts it wrote; a count that differs from
 * the stored one stops the prune before that crawl loses anything.
 */
export async function pruneCrawlHistory(
  db: CrawlHistoryDb,
  now: Date,
  options: {
    siteIds?: readonly string[];
    dryRun?: boolean;
    exportCrawl?: (crawl: CrawlToPrune) => Promise<CrawlRowCounts>;
  } = {}
): Promise<CrawlHistoryPrune> {
  const crawls = await crawlsToPrune(db, now, options.siteIds);
  const totals = crawls.reduce(
    (sum, crawl) => ({
      crawls: sum.crawls + 1,
      pages: sum.pages + crawl.pages,
      links: sum.links + crawl.links,
      issues: sum.issues + crawl.issues,
    }),
    { crawls: 0, pages: 0, links: 0, issues: 0 }
  );
  const report: CrawlHistoryPrune = { asOf: now.toISOString(), dryRun: Boolean(options.dryRun), crawls, totals };
  if (options.dryRun) return report;

  for (const crawl of crawls) {
    if (options.exportCrawl) {
      const written = await options.exportCrawl(crawl);
      if (written.pages !== crawl.pages || written.links !== crawl.links || written.issues !== crawl.issues) {
        throw new Error(
          `export of crawl ${crawl.crawlId} wrote ${written.pages}/${written.links}/${written.issues} rows, ` +
            `expected ${crawl.pages}/${crawl.links}/${crawl.issues}; nothing of it was deleted`
        );
      }
    }
    await db.auditLink.deleteMany({ where: { crawlId: crawl.crawlId } });
    await db.crawlIssue.deleteMany({ where: { crawlId: crawl.crawlId } });
    await db.auditPage.deleteMany({ where: { crawlId: crawl.crawlId } });
  }
  return report;
}
