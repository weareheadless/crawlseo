import { loadEnvConfig } from "@next/env";
import { PrismaClient } from "@prisma/client";
import {
  buildIssuePriorities,
  computeHealthScore,
} from "@/lib/crawler/health";
import { keptCrawlIds } from "@/lib/crawler/retention";

loadEnvConfig(process.cwd());

const dryRun = process.argv.includes("--dry-run");
const db = new PrismaClient();

async function main() {
  const crawls = await db.crawl.findMany({
    where: { status: "COMPLETED" },
    orderBy: { finishedAt: "desc" },
    select: {
      id: true,
      siteId: true,
      pagesFound: true,
      issuesFound: true,
      healthScore: true,
      finishedAt: true,
      site: { select: { domain: true } },
    },
  });

  // A crawl the history keeps only as a summary row has no issue rows left, so
  // its score cannot be recomputed and stays the one it was given.
  const bySite = new Map<string, typeof crawls>();
  for (const crawl of crawls) bySite.set(crawl.siteId, [...(bySite.get(crawl.siteId) ?? []), crawl]);
  const kept = new Set<string>();
  for (const siteCrawls of bySite.values()) {
    const ids = keptCrawlIds(
      siteCrawls.map((crawl) => ({ id: crawl.id, status: "COMPLETED", finishedAt: crawl.finishedAt })),
      new Date()
    );
    for (const id of ids) kept.add(id);
  }

  for (const crawl of crawls) {
    if (!kept.has(crawl.id)) continue;
    const issues = await db.crawlIssue.findMany({
      where: { crawlId: crawl.id },
      select: { url: true, type: true, severity: true, details: true },
    });
    const healthScore = computeHealthScore(issues, crawl.pagesFound);
    const priorities = buildIssuePriorities(issues, crawl.pagesFound).slice(0, 3);
    console.log(JSON.stringify({
      domain: crawl.site.domain,
      crawlId: crawl.id,
      finishedAt: crawl.finishedAt?.toISOString() ?? null,
      pages: crawl.pagesFound,
      issues: crawl.issuesFound,
      oldScore: crawl.healthScore,
      newScore: healthScore,
      top: priorities.map((item) => ({
        type: item.type,
        severity: item.severity,
        affectedPct: item.affectedPct,
        penalty: item.penalty,
      })),
    }));
    if (!dryRun && healthScore !== crawl.healthScore) {
      await db.crawl.update({
        where: { id: crawl.id },
        data: { healthScore },
      });
    }
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
