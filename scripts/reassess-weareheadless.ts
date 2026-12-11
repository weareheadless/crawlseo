/**
 * Reassess weareheadless.com's findings against the business context just filled in.
 *
 *   DATABASE_URL=... npx tsx scripts/reassess-weareheadless.ts [--apply] [--max 20]
 *
 * Dry by default: it reports which findings are stale and would be assessed, and spends
 * nothing. --apply runs the canonical assessment (deepseek-v4.1-flash) for those findings.
 */
import { db } from "@/lib/db";
import { reassessProjectRecommendations } from "@/lib/recommendation/reassess";

const SITE_ID = "cmx0ppf6d00mhoytsoslsbmd0";
const PROJECT_ID = "cmx0ppf6500mfoyts7urbur28";

async function main() {
  const apply = process.argv.includes("--apply");
  const at = process.argv.indexOf("--max");
  const max = at > 0 ? Number(process.argv[at + 1]) : 20;

  const runs = await db.researchRun.count({ where: { projectId: PROJECT_ID } });
  const findings = await db.researchFinding.count({ where: { run: { projectId: PROJECT_ID } } });
  console.log(`research runs: ${runs}, findings: ${findings}, apply: ${apply}, max assessments: ${max}`);

  const result = await reassessProjectRecommendations(db, {
    projectId: PROJECT_ID,
    siteId: SITE_ID,
    dryRun: !apply,
    maxAssessments: max,
  });
  console.log(JSON.stringify({ ...result, outcomes: undefined }, null, 1));
  for (const outcome of result.outcomes.slice(0, 30)) {
    console.log(`${outcome.status.padEnd(9)} ${outcome.readiness ?? "-"} ${outcome.theme.slice(0, 80)}${outcome.reason ? ` (${outcome.reason.slice(0, 60)})` : ""}`);
  }
  await db.$disconnect();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
