/**
 * Batch reanalysis with a rollback snapshot (plan P9).
 *
 *   npx tsx scripts/reanalyse-all.ts --dry-run
 *   npx tsx scripts/reanalyse-all.ts --apply --snapshot .releases/board-<ts>.json
 *   npx tsx scripts/reanalyse-all.ts --restore .releases/board-<ts>.json --site <siteId>
 *   npx tsx scripts/reanalyse-all.ts --restore .releases/board-<ts>.json --all
 *
 * Rebuilding the projection changes what the board says. This runs it for every
 * live tenant, in one idempotent pass, and writes a snapshot of the published
 * board first so the change can be reversed without deleting evidence or touching
 * accepted work.
 *
 * It is an operational tool, not a per-tenant repair: there is no site-specific
 * branch anywhere in it.
 */
import { parseArgs } from "node:util";

import { PrismaClient } from "@prisma/client";

import { refreshFunnelForSite } from "@/lib/funnel/backfill";
import { restoreBoardSnapshot, takeBoardSnapshot } from "@/lib/ops/board-snapshot";
import { reassessProjectRecommendations } from "@/lib/recommendation/reassess";

export function parseReanalyseArgs(argv: string[]) {
  const { values, tokens } = parseArgs({
    args: argv,
    options: {
      "dry-run": { type: "boolean" },
      apply: { type: "boolean" },
      restore: { type: "string" },
      snapshot: { type: "string" },
      site: { type: "string" },
      all: { type: "boolean" },
    },
    tokens: true,
    allowPositionals: false,
  });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (seen.has(token.name)) throw new Error(`duplicate option --${token.name}`);
    seen.add(token.name);
  }
  const value = (name: "restore" | "snapshot" | "site"): string | undefined => {
    const raw = values[name];
    if (typeof raw !== "string") return undefined;
    if (!raw.trim()) throw new Error(`--${name} requires a value`);
    return raw.trim();
  };

  const restorePath = value("restore");
  const snapshotPath = value("snapshot");
  const onlySite = value("site");
  const dryRun = values["dry-run"] === true;
  const apply = values.apply === true;
  const all = values.all === true;

  if (Number(dryRun) + Number(apply) + Number(restorePath !== undefined) !== 1) {
    throw new Error("Specify exactly one of --dry-run, --apply or --restore <path>");
  }
  if (all && !restorePath) throw new Error("--all is only valid with --restore");
  if (onlySite && all) throw new Error("Choose --site or --all");
  if (apply && !snapshotPath) throw new Error("--apply requires --snapshot <path>");
  if (!apply && snapshotPath) throw new Error("--snapshot is only valid with --apply");
  if (restorePath && !onlySite && !all) throw new Error("--restore requires --site <siteId> or --all");
  return { dryRun, apply, restorePath, snapshotPath, onlySite, all };
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const { dryRun, apply, restorePath, snapshotPath, onlySite } = parseReanalyseArgs(argv);
  const db = new PrismaClient();
  try {
    if (restorePath) {
      const result = await restoreBoardSnapshot(db, restorePath, onlySite ? { siteId: onlySite } : { all: true });
      process.stdout.write(`restored ${result.restored} opportunity row(s) from ${restorePath}\n`);
      for (const skipped of result.skipped) process.stdout.write(`  ! ${skipped}\n`);
      if (result.conflicts.length > 0) {
        process.stdout.write(`\n${result.conflicts.length} rollback exceptions:\n`);
        for (const conflict of result.conflicts) process.stdout.write(`  ! ${conflict}\n`);
      }
      return;
    }

    const sites = await db.site.findMany({
      where: { retiredAt: null, project: { retiredAt: null }, ...(onlySite ? { id: onlySite } : {}) },
      select: { id: true, domain: true, projectId: true },
      orderBy: { createdAt: "asc" },
    });

    if (apply && snapshotPath) {
      const snapshot = await takeBoardSnapshot(db, snapshotPath, onlySite ? { siteId: onlySite } : { all: true });
      process.stdout.write(`snapshot: ${snapshot.sites.reduce((sum, site) => sum + site.opportunities.length, 0)} row(s) → ${snapshotPath}\n`);
    }

    for (const site of sites) {
      if (dryRun) {
        const before = await db.opportunity.count({ where: { projectId: site.projectId!, siteId: site.id, status: "detected" } });
        const rec = await reassessProjectRecommendations(db, {
          projectId: site.projectId!,
          siteId: site.id,
          dryRun: true,
        });
        process.stdout.write(
          `${site.domain}: ${before} published (dry run, no writes); recommendations ${rec.current} current, ${rec.stale} stale, ${rec.missing} missing\n`
        );
        continue;
      }
      const result = await refreshFunnelForSite(db, site.id, { detectedBy: "batch-reanalysis" });
      const rec = await reassessProjectRecommendations(db, {
        projectId: site.projectId!,
        siteId: site.id,
        maxAssessments: 6,
      });
      const after = await db.opportunity.count({ where: { projectId: site.projectId!, siteId: site.id, status: "detected" } });
      process.stdout.write(
        `${site.domain}: window ${result.window?.days ?? 0}d, rank ${result.rankEvidence}, crawl ${result.crawlEvidence}, detected ${after} (created ${result.created}, updated ${result.updated}); recommendations ${rec.assessed} assessed, ${rec.reused} reused, ${rec.failed} failed, ${rec.skipped} skipped\n`
      );
      for (const skipped of result.skipped) process.stdout.write(`  ! ${skipped}\n`);
    }
  } finally {
    await db.$disconnect();
  }
}

if (process.argv[1]?.endsWith("reanalyse-all.ts")) main().catch((error) => {
  console.error(error);
  process.exit(1);
});
