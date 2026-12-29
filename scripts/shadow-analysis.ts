/**
 * Shadow comparison (plan P9).
 *
 *   npx tsx scripts/shadow-analysis.ts [--site <siteId>] [--json <path>]
 *   npx tsx scripts/shadow-analysis.ts --rebuild (--site <siteId> | --all)
 *
 * Projects the board from stored evidence and diffs it against published detector
 * work. The default preview is read-only; --rebuild opts into evidence writes.
 */
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { PrismaClient } from "@prisma/client";

import { refreshEvidenceForSite } from "@/lib/funnel/backfill";
import { activeTopicMapTypes, detectorCoverage, detectorTypes } from "@/lib/funnel/capabilities";
import { brandTermsFromDomain, runDetectors } from "@/lib/funnel/detectors";
import { detectorScope } from "@/lib/funnel/opportunity";

export function parseShadowArgs(argv: string[]) {
  const { values, tokens } = parseArgs({
    args: argv,
    options: {
      site: { type: "string" },
      json: { type: "string" },
      rebuild: { type: "boolean" },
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
  const value = (name: "site" | "json"): string | undefined => {
    const raw = values[name];
    if (typeof raw !== "string") return undefined;
    if (!raw.trim()) throw new Error(`--${name} requires a value`);
    return raw.trim();
  };
  const siteId = value("site");
  const jsonPath = value("json");
  const rebuild = values.rebuild === true;
  const all = values.all === true;
  if (siteId && all) throw new Error("Choose --site or --all");
  if (all && !rebuild) throw new Error("--all is only valid with --rebuild");
  if (rebuild && !siteId && !all) throw new Error("--rebuild requires --site <siteId> or --all");
  return { siteId, jsonPath, rebuild, all };
}

type BoardRow = { dedupKey: string; type: string; title: string; scoreValue: number | null };

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const { siteId, jsonPath, rebuild } = parseShadowArgs(argv);
  const db = new PrismaClient();
  try {
    const sites = await db.site.findMany({
      where: { retiredAt: null, project: { retiredAt: null }, ...(siteId ? { id: siteId } : {}) },
      select: { id: true, domain: true, projectId: true },
      orderBy: { createdAt: "asc" },
    });
    if (siteId && !sites.length) throw new Error("No active site found for --site");
    const report: Array<Record<string, unknown>> = [];
    for (const site of sites) {
      if (!site.projectId) continue;
      if (rebuild) {
        process.stdout.write(`  ! rebuilding evidence for ${site.domain} (writes observations)\n`);
        await refreshEvidenceForSite(db, site.id, { projectId: site.projectId });
      }
      const [topicMapTypes, coverage] = await Promise.all([
        activeTopicMapTypes(db, site.projectId, site.id),
        detectorCoverage(db, site.id),
      ]);
      const dry = await runDetectors(db, site.projectId, {
        siteId: site.id,
        detectedBy: "shadow",
        dryRun: true,
        topicMapTypes,
        ...coverage,
        brandTerms: brandTermsFromDomain(site.domain),
      });
      const published = (await db.opportunity.findMany({
        where: { ...detectorScope({ projectId: site.projectId, siteId: site.id }), status: "detected", type: { in: detectorTypes(topicMapTypes) } },
        select: { dedupKey: true, type: true, title: true, scoreValue: true },
      })) as BoardRow[];

      const before = new Map(published.map((row) => [row.dedupKey, row]));
      const after = new Map((dry.candidates ?? []).map((row) => [row.dedupKey, row]));
      const added = [...after.keys()].filter((key) => !before.has(key));
      const dropped = [...before.keys()].filter((key) => !after.has(key));
      const kept = [...after.keys()].filter((key) => before.has(key));

      report.push({
        projectId: site.projectId,
        siteId: site.id,
        domain: site.domain,
        topicMapTypes,
        crawledPages: coverage.crawledPages ?? null,
        published: published.length,
        shadow: after.size,
        added: added.length,
        dropped: dropped.length,
        kept: kept.length,
        disabled: dry.disabled,
        addedSamples: added.slice(0, 10).map((key) => after.get(key)?.title ?? key),
        droppedSamples: dropped.slice(0, 10).map((key) => before.get(key)?.title ?? key),
      });
      process.stdout.write(
        `\n${site.domain} (${site.projectId}/${site.id})  published ${published.length} → shadow ${after.size}  (+${added.length} / -${dropped.length})\n`
      );
      for (const key of added.slice(0, 5)) process.stdout.write(`  + ${after.get(key)?.title ?? key}\n`);
      for (const key of dropped.slice(0, 5)) process.stdout.write(`  - ${before.get(key)?.title ?? key}\n`);
      for (const disabled of dry.disabled) {
        process.stdout.write(`  ! disabled ${disabled.type} (missing ${disabled.missing.join(", ")})\n`);
      }
    }
    if (jsonPath) {
      writeFileSync(jsonPath, JSON.stringify(report, null, 2));
      process.stdout.write(`\nwrote ${jsonPath}\n`);
    }
  } finally {
    await db.$disconnect();
  }
}

if (process.argv[1]?.endsWith("shadow-analysis.ts")) main().catch((error) => {
  console.error(error);
  process.exit(1);
});
