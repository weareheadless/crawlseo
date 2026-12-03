/**
 * Print exactly what the planner is given, without calling a model.
 *
 *   npx tsx scripts/social-plan-prompt.ts --site <siteId> --tenant <name> [--photos <dir>]
 *
 * The point is to judge the inputs — the research, the opportunities, the crawl
 * digest, the brand, the photographs — before spending a design call on them. It
 * runs the same bundle() the dry run uses and prints the system brief and the
 * user content as the model would receive them.
 */
import { PrismaClient } from "@prisma/client";

import { bundle } from "@/lib/social/bundle-for-prompt";
import { plannerBrief } from "@/lib/social/plan";

const db = new PrismaClient();

function arg(name: string, fallback = ""): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? (process.argv[index + 1] ?? fallback) : fallback;
}

async function main() {
  const siteId = arg("site");
  const tenant = arg("tenant");
  const photos = arg("photos", `/CICERO/brands/${tenant}/content`);
  if (!siteId || !tenant) {
    console.error("usage: social-plan-prompt --site <siteId> --tenant <name> [--photos <dir>]");
    process.exit(2);
  }
  const input = await bundle(db, siteId, tenant, photos);
  const { system, user } = plannerBrief(input);
  process.stdout.write(`=== SYSTEM ===\n${system}\n\n=== USER ===\n${user}\n`);
  await db.$disconnect();
}

main().catch((error) => {
  process.stderr.write(`${String(error).slice(0, 400)}\n`);
  process.exitCode = 1;
});
