/**
 * Propose the job map with its story map for one site and report the contract.
 *
 *   npx tsx scripts/story-map.ts --site <siteId> --dry-run [--out result.json]
 *   npx tsx scripts/story-map.ts --site <siteId> [--out result.json]
 *
 * `--dry-run` runs the same job-map call as a monthly refresh, checks the story
 * map contract and writes only the result JSON (stdout or `--out`); it does not
 * write the database. Without `--dry-run` it runs the monthly refresh path,
 * saving the job map, its projected taxonomy and topic map like the scheduler.
 */
import { loadEnvConfig } from "@next/env";
import { PrismaClient } from "@prisma/client";
import { writeFile } from "node:fs/promises";

import { loadJobMap, proposeJobMap, storyMapCoverage } from "@/lib/research/job-map";
import {
  buildJobMapProposalContext,
  runTopicMap,
} from "@/lib/research/topic-map-run";
import { loadTopicMapData } from "@/lib/research/topic-map";

type Args = {
  siteId: string;
  dryRun: boolean;
  out: string | null;
};

function parseArgs(argv: string[]): Args {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!arg.startsWith("--")) throw new Error(`unexpected argument ${arg}`);
    const equals = arg.indexOf("=");
    if (equals !== -1) {
      values.set(arg.slice(2, equals), arg.slice(equals + 1));
      continue;
    }
    const name = arg.slice(2);
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) {
      flags.add(name);
      continue;
    }
    values.set(name, next);
    index += 1;
  }
  const siteId = (values.get("site") ?? "").trim();
  if (!siteId) throw new Error("--site <siteId> is required");
  return { siteId, dryRun: flags.has("dry-run"), out: values.get("out")?.trim() || null };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!process.env.DATABASE_URL) loadEnvConfig(process.cwd());
  const db = new PrismaClient();
  try {
    const site = await db.site.findUnique({
      where: { id: args.siteId },
      select: { id: true, domain: true, projectId: true, retiredAt: true },
    });
    if (!site) throw new Error(`site ${args.siteId} not found`);
    if (site.retiredAt) throw new Error(`site ${site.domain} is retired`);
    if (!site.projectId) throw new Error(`site ${site.domain} is not attached to a project`);
    const siteRef = { id: site.id, domain: site.domain, projectId: site.projectId };
    const now = new Date();
    const month = now.toISOString().slice(0, 7);

    let output: Record<string, unknown>;
    let failed = false;
    if (args.dryRun) {
      const previous = await loadJobMap(db, site.id);
      const context = await buildJobMapProposalContext(db, siteRef, month, now, previous);
      const proposed = await proposeJobMap(context.input);
      const inventory = context.rawData.indexablePages ?? [];
      const coverage = proposed.jobMap ? storyMapCoverage(proposed.jobMap, inventory) : [];
      const counts = {
        indexable: inventory.length,
        mapped: coverage.filter((row) => row.status === "mapped").length,
        excluded: coverage.filter((row) => row.status === "excluded").length,
        uncovered: coverage.filter((row) => row.status === "uncovered").length,
        ambiguous: coverage.filter((row) => row.status === "ambiguous").length,
      };
      failed = !proposed.jobMap || (proposed.jobMap?.storyMapIssues.length ?? 0) > 0;
      output = {
        dryRun: true,
        site: siteRef,
        month,
        generatedAt: now.toISOString(),
        story: context.input.story,
        counts,
        coverage,
        proposal: {
          error: proposed.error,
          model: proposed.model,
          rejected: proposed.rejected,
          unassigned: proposed.unassigned,
          storyMapIssuesBefore: proposed.storyMapIssuesBefore,
          storyMapIssues: proposed.storyMapIssues,
          jobMapCall: proposed.jobMapCall ?? null,
          jobMap: proposed.jobMap,
        },
      };
      process.stderr.write(
        `${site.domain}: ${counts.mapped} mapped, ${counts.excluded} excluded, ${counts.uncovered} uncovered, ${counts.ambiguous} ambiguous of ${counts.indexable} indexable pages; ${proposed.jobMap?.storyMapIssues.length ?? 0} story-map issue(s) remaining\n`
      );
    } else {
      const result = await runTopicMap(db, {
        siteId: site.id,
        month,
        mode: "execute",
        approval: "cli:story-map",
        refreshJobMap: true,
        refresh: true,
      });
      const data = await loadTopicMapData(db, site.id, month, null);
      const inventory = data.indexablePages ?? [];
      const coverage = result.jobMap ? storyMapCoverage(result.jobMap, inventory) : [];
      const counts = {
        indexable: inventory.length,
        mapped: coverage.filter((row) => row.status === "mapped").length,
        excluded: coverage.filter((row) => row.status === "excluded").length,
        uncovered: coverage.filter((row) => row.status === "uncovered").length,
        ambiguous: coverage.filter((row) => row.status === "ambiguous").length,
      };
      failed = result.status !== "completed" || !result.jobMap || (result.jobMap.storyMapIssues.length ?? 0) > 0;
      output = {
        dryRun: false,
        site: siteRef,
        month,
        generatedAt: now.toISOString(),
        status: result.status,
        runId: result.runId,
        warnings: result.warnings,
        counts,
        coverage,
        jobMap: result.jobMap,
      };
      process.stderr.write(
        `${site.domain}: ${counts.mapped} mapped, ${counts.excluded} excluded, ${counts.uncovered} uncovered, ${counts.ambiguous} ambiguous of ${counts.indexable} indexable pages\n`
      );
    }

    const json = JSON.stringify(output, null, 2);
    if (args.out) {
      await writeFile(args.out, `${json}\n`, "utf8");
      process.stderr.write(`result: ${args.out}\n`);
    } else {
      process.stdout.write(`${json}\n`);
    }
    if (failed) process.exitCode = 1;
  } finally {
    await db.$disconnect();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
