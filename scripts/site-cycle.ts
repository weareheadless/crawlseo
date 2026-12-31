/**
 * Run the site cycle for every site, or report what it would do.
 *
 *   npx tsx scripts/site-cycle.ts [--dry-run] [--site <siteId|domain>] [--now <ISO date>]
 *
 * The worker runs the same function on a timer; this exists for operators and for
 * proving a change on one disposable site. Nothing about it is per-tenant.
 */
import { PrismaClient } from "@prisma/client";

import { runSiteCycle } from "@/lib/jobs/site-cycle";

function value(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
}

async function main() {
  const db = new PrismaClient();
  const dryRun = process.argv.includes("--dry-run");
  let siteId = value("--site");
  if (siteId?.includes(".")) {
    const site = await db.site.findFirst({ where: { domain: siteId }, select: { id: true } });
    siteId = site?.id ?? "__site_not_found__";
  }
  const nowValue = value("--now");
  const now = nowValue ? new Date(nowValue) : undefined;
  if (now && Number.isNaN(now.getTime())) throw new Error(`--now must be an ISO date, got ${nowValue}`);
  if (now) process.stdout.write(`now: ${now.toISOString()}\n`);
  const results = await runSiteCycle(db, {
    dryRun,
    ...(now ? { now } : {}),
    siteIds: siteId ? [siteId] : undefined,
  });

  for (const site of results) {
    process.stdout.write(`\n${site.domain}  ${site.month}  ${site.week}\n`);
    for (const stage of site.stages) {
      process.stdout.write(`  ${stage.cadence.padEnd(7)} ${stage.status.padEnd(8)} ${stage.stage.padEnd(15)} ${stage.detail}\n`);
    }
  }
  const queued = results.flatMap((site) => site.stages).filter((stage) => stage.status === "queued").length;
  const failed = results.flatMap((site) => site.stages).filter((stage) => stage.status === "failed").length;
  const partial = results.flatMap((site) => site.stages).filter((stage) => stage.status === "partial").length;
  process.stdout.write(`\n${results.length} site(s), ${queued} queued, ${failed} failed, ${partial} partial${dryRun ? " (dry run)" : ""}\n`);
  await db.$disconnect();
}

main().catch((error) => {
  process.stderr.write(`${String(error).slice(0, 500)}\n`);
  process.exitCode = 1;
});
