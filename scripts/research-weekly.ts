/**
 * Phase 5 weekly refresh for one site.
 *
 *   npx tsx scripts/research-weekly.ts --site <siteId> --dry-run
 *   npx tsx scripts/research-weekly.ts --site <siteId> --execute [--refresh]
 *
 * Free weekly work: project the latest crawl and Search Console window into
 * evidence, refresh business knowledge/question coverage, run a bounded Google
 * News RSS sweep, and raise a timely proposal only when a source is current.
 * It does not call DataForSEO, does not re-run the monthly bundle, and does not
 * create a task.
 */

import { loadEnvConfig } from "@next/env";
import { PrismaClient } from "@prisma/client";
import { writeFile } from "node:fs/promises";
import path from "node:path";

import {
  renderWeeklyReport,
  runWeeklyRefresh,
  type WeeklyRefreshResult,
} from "@/lib/research/weekly-refresh";
import { researchArgs, ResearchCliError } from "./research-cli";

function printResult(result: WeeklyRefreshResult): void {
  process.stdout.write(`week ${result.week} · status ${result.status}\n`);
  process.stdout.write(`evidence: crawl ${result.evidence.crawl}, gsc ${result.evidence.gsc}, knowledge ${result.evidence.knowledge}, question coverage ${result.evidence.questionCoverage}\n`);
  process.stdout.write(`news: fetched ${result.news.fetched}, stored ${result.news.stored}, omitted ${result.news.omitted}\n`);
  for (const gap of result.gaps) process.stdout.write(`input gap: ${gap}\n`);
  for (const note of result.evidenceSelection.notes) process.stdout.write(`coverage: ${note}\n`);
  for (const omission of result.timely.truncations) process.stdout.write(`omission: ${omission}\n`);
  for (const error of result.timely.errors) process.stdout.write(`draft error: ${error}\n`);
  for (const slug of result.timely.undecided) process.stdout.write(`undecided: ${slug}\n`);
  for (const row of [...result.timely.rejected, ...result.timely.dropped]) process.stdout.write(`not stored: ${row.title} — ${row.reason}\n`);
  if (result.timely.proposals.length === 0) {
    process.stdout.write(`timely: none — ${result.timely.reason ?? "no current source"}\n`);
  } else {
    process.stdout.write(`timely: ${result.timely.proposals.length} proposal(s), ${result.timely.stored} stored\n`);
    for (const proposal of result.timely.proposals) process.stdout.write(`- ${proposal.title} · expires ${proposal.expiresAt?.slice(0, 10) ?? "?"}\n`);
  }
  for (const query of result.queries) process.stdout.write(`query: ${query}\n`);
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const { common, flag, value } = researchArgs(argv, "weekly");
  loadEnvConfig(process.cwd());
  const db = new PrismaClient();
  try {
    const site = await db.site.findUnique({
      where: { id: common.siteId },
      select: { id: true, domain: true, projectId: true, retiredAt: true },
    });
    if (!site) throw new ResearchCliError(`site ${common.siteId} not found`);
    if (site.retiredAt) throw new ResearchCliError(`site ${site.domain} is retired`);
    if (!site.projectId) throw new ResearchCliError(`site ${site.domain} is not attached to a project`);

    const result = await runWeeklyRefresh(db, {
      siteId: site.id,
      week: common.week,
      mode: common.mode,
      refresh: flag("refresh"),
      approval: common.approval,
    });
    let reportPath: string | null = null;
    if (common.mode === "execute") {
      const outPath = value("out") ?? path.join("docs", `${site.domain.replace(/[^a-z0-9.-]+/gi, "-")}-weekly-${result.week}.md`);
      await writeFile(outPath, renderWeeklyReport(result, site.domain), "utf8");
      reportPath = outPath;
    }

    if (flag("json")) process.stdout.write(`${JSON.stringify({ ...result, reportPath }, null, 2)}\n`);
    else {
      printResult(result);
      if (reportPath) process.stdout.write(`report: ${reportPath}\n`);
    }
    process.exitCode = result.status === "partial" ? 4 : 0;
  } finally {
    await db.$disconnect();
  }
}

if (process.argv[1]?.endsWith("research-weekly.ts")) main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = error instanceof ResearchCliError ? 2 : 4;
});
