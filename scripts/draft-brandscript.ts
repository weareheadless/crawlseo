/**
 * Draft a StoryBrand brandscript for one site.
 *
 *   npx tsx scripts/draft-brandscript.ts --site <siteId> --dry-run
 *   npx tsx scripts/draft-brandscript.ts --site <siteId> [--force]
 *
 * One model call over the analyst provider chain. `--dry-run` reads the site's
 * facts, latest crawl, money pages and GSC queries and prints the validated
 * draft without writing anything. Without `--dry-run` the draft is written to
 * the working business-knowledge revision as an unconfirmed AI observation; an
 * owner or accepted brandscript is never overwritten and an existing AI draft
 * is only replaced with `--force`.
 */
import { loadEnvConfig } from "@next/env";

type Args = {
  site: string;
  dryRun: boolean;
  force: boolean;
};

function parseArgs(argv: string[]): Args {
  const values: Record<string, string> = {};
  const flags = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (!token.startsWith("--")) continue;
    const name = token.slice(2);
    const next = argv[index + 1];
    if (next && !next.startsWith("--")) {
      values[name] = next;
      index += 1;
    } else {
      flags.add(name);
    }
  }
  const site = (values.site ?? "").trim();
  if (!site) throw new Error("--site <siteId> is required");
  return { site, dryRun: flags.has("dry-run"), force: flags.has("force") };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!process.env.DATABASE_URL) loadEnvConfig(process.cwd());
  const { db } = await import("@/lib/db");
  const { draftBrandscriptForSite } = await import("@/lib/brandscript/draft");

  const result = await draftBrandscriptForSite({
    db: db as never,
    siteId: args.site,
    dryRun: args.dryRun,
    force: args.force,
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.status === "failed" || result.status === "invalid") process.exitCode = 1;
  await db.$disconnect();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
