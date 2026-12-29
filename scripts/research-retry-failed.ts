/**
 * Retry the findings whose canonical assessment failed.
 *
 *   npx tsx scripts/research-retry-failed.ts --site www.susimacdonald.com
 *   npx tsx scripts/research-retry-failed.ts --site <id> --run <runId>
 *
 * A research run assesses each finding once. A model or packet failure stores the
 * finding as `assessment_failed`, which is honest but leaves a real, writable
 * insight off the board. This script re-runs only those findings; it does not
 * touch findings that were assessed (actionable or no action) and it collects
 * nothing from providers.
 */
import { loadEnvConfig } from "@next/env";

import { db } from "@/lib/db";
import { bridgeFindingsToEvidence } from "@/lib/research/finding-evidence";

loadEnvConfig(process.cwd());

function value(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function main() {
  const key = value("--site");
  if (!key) throw new Error("Pass --site <domain-or-id>");
  const site = await db.site.findFirst({
    where: { retiredAt: null, project: { retiredAt: null }, OR: [{ id: key }, { domain: key.replace(/^www\./, "") }] },
    select: { id: true, domain: true, projectId: true },
  });
  if (!site) throw new Error(`No site for ${key}`);
  if (!site.projectId) throw new Error(`${site.domain} has no project`);

  const requestedRun = value("--run");
  const runId = (await db.researchRun.findFirst({
    where: { projectId: site.projectId, siteId: site.id, ...(requestedRun ? { id: requestedRun } : { planVersion: { not: null } }) },
    orderBy: [{ completedAt: "desc" }, { id: "desc" }],
    select: { id: true },
  }))?.id;
  if (!runId) throw new Error(`${site.domain} has no plan run`);

  const evidence = await db.evidenceRecord.findMany({
    where: { projectId: site.projectId, siteId: site.id, kind: "research_finding", supersededById: null },
    orderBy: { observedAt: "desc" },
    select: { id: true, dimensions: true },
  });
  const seen = new Set<string>();
  const runFindings = new Set((await db.researchFinding.findMany({ where: { runId }, select: { id: true } })).map((row) => row.id));
  const failed: string[] = [];
  for (const row of evidence) {
    const dimensions = asObject(row.dimensions);
    const findingId = typeof dimensions?.findingId === "string" ? dimensions.findingId : null;
    if (!findingId || seen.has(findingId) || !runFindings.has(findingId)) continue;
    seen.add(findingId);
    if (dimensions?.recommendationOutcome === "assessment_failed") failed.push(findingId);
  }

  console.log(`${site.domain}: run ${runId}, ${failed.length} failed finding(s) to retry`);
  if (failed.length === 0) return;

  const result = await bridgeFindingsToEvidence(db, {
    projectId: site.projectId,
    siteId: site.id,
    runId,
    findingIds: failed,
    maxAssessments: failed.length,
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.assessmentFailures.length > 0) {
    console.error("Still failed:", result.assessmentFailures);
    process.exitCode = 1;
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.$disconnect();
  });
