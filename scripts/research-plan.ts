/**
 * Print the research plan for one tenant without collecting anything.
 *
 *   npx tsx scripts/research-plan.ts --site weareheadless.com
 *   npx tsx scripts/research-plan.ts --site weareheadless.com --out /tmp/plan.json
 *
 * This is the read-only first stage of the research pipeline: it reads the
 * tenant's charter and first-party signals, asks the model for a decision
 * plan, validates the shape and prints it. It writes no research rows and
 * spends no provider money other than planning inference.
 */
import { writeFile } from "node:fs/promises";

import { loadEnvConfig } from "@next/env";

import { db } from "@/lib/db";
import { buildResearchPlan } from "@/lib/research/plan";
import { loadResearchPlanInput } from "@/lib/research/plan-context";
import { openInvestigation } from "@/lib/research/investigation";

loadEnvConfig(process.cwd());

function value(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
}

function values(name: string): string[] {
  const found: string[] = [];
  for (let index = 0; index < process.argv.length; index += 1) {
    if (process.argv[index] !== name) continue;
    const next = process.argv[index + 1];
    if (next && !next.startsWith("--")) found.push(next);
  }
  return found;
}

async function main() {
  const key = value("--site");
  if (!key) throw new Error("Pass --site <domain-or-id>");
  const site = await db.site.findFirst({
    where: {
      retiredAt: null,
      OR: [{ id: key }, { domain: key }, { domain: { contains: key } }],
    },
    select: { id: true, domain: true },
    orderBy: { createdAt: "asc" },
  });
  if (!site) throw new Error(`No active site matches "${key}"`);

  const input = await loadResearchPlanInput(site.id, {
    requiredQuestions: values("--question"),
  });
  const projectId = input.brief.projectId;
  const result = await buildResearchPlan(input, undefined, projectId
    ? () => openInvestigation(db, { siteId: site.id, projectId, cutoff: input.signals.now })
    : undefined);

  const output = {
    site: site.domain,
    model: result.model,
    attempts: result.attempts,
    dropped: result.dropped,
    investigation: result.investigation,
    omissions: result.omissions,
    plan: result.plan,
  };
  const serialised = `${JSON.stringify(output, null, 2)}\n`;
  const out = value("--out");
  if (out) {
    await writeFile(out, serialised, "utf8");
    process.stdout.write(`wrote ${out}\n`);
  } else {
    process.stdout.write(serialised);
  }
}

main()
  .catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
