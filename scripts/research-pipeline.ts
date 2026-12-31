/**
 * Run the monthly research pipeline for one site, in order.
 *
 *   npx tsx scripts/research-pipeline.ts --site <siteId> --month 2026-11 --dry-run
 *   npx tsx scripts/research-pipeline.ts --site <siteId> --month 2026-11 \
 *     --execute --approval <owner-reference> [--refresh] [--refresh-bundle] [--refresh-job-map] [--allow-partial]
 *
 * `--refresh` rebuilds the topic map and proposals. `--refresh-bundle` authorises
 * resuming incomplete paid work within the original cap. A completed bundle is
 * always reused.
 *
 * The pipeline is three stages in the order the data requires: the paid bundle,
 * the topic map built from it, then the proposals drafted from the map. Until
 * this script existed, nothing sequenced them, and a map could be built before
 * the bundle it was supposed to read.
 *
 * `--dry-run` builds the bundle plan and reports the later stages without
 * starting them, because both cost a model call. `--execute` requires an
 * approval reference before opening a database connection.
 */

import { loadEnvConfig } from "@next/env";
import { PrismaClient } from "@prisma/client";

import { runResearchPipeline } from "@/lib/research/pipeline";
import { researchArgs, ResearchCliError } from "./research-cli";

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const { common, flag } = researchArgs(argv, "pipeline");
  loadEnvConfig(process.cwd());
  const db = new PrismaClient();
  try {
    const result = await runResearchPipeline(db, {
      ...common,
      refresh: flag("refresh"),
      refreshBundle: flag("refresh-bundle"),
      refreshJobMap: flag("refresh-job-map"),
      allowPartial: flag("allow-partial"),
      onNote: (message) => process.stderr.write(`${message}\n`),
    });

    if (flag("json")) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      const site = await db.site.findUnique({ where: { id: result.siteId }, select: { domain: true } });
      process.stdout.write(`${site?.domain ?? result.siteId} — research pipeline ${result.month} (${result.mode})\n`);
      for (const stage of result.stages) {
        process.stdout.write(`  ${stage.status.padEnd(9)} ${stage.stage.padEnd(14)} ${stage.runId ?? "-"}\n`);
        process.stdout.write(`            ${stage.detail}\n`);
      }
      if (result.blockedBy) process.stdout.write(`\nstopped at: ${result.blockedBy}\n`);
    }

    // Exit codes match the bundle's own convention: a blocked or incomplete
    // stage is not success, so a scheduled caller can tell the difference.
    const statuses = result.stages.map((stage) => stage.status);
    process.exitCode = statuses.includes("failed") || statuses.includes("blocked") ? 5 : statuses.includes("partial") ? 5 : 0;
  } finally {
    await db.$disconnect();
  }
}

if (process.argv[1]?.endsWith("research-pipeline.ts")) main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = error instanceof ResearchCliError ? 2 : 1;
});
