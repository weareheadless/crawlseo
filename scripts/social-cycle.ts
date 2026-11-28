/**
 * The social cycle for every site, on a timer.
 *
 *   npx tsx scripts/social-cycle.ts [--dry-run] [--site <siteId>] [--slots 3]
 *
 * One run considers the whole fleet: every site CrawlSEO has, with the brand
 * folder Cicero keeps for it. Nothing about it is per-tenant — the tenant is the
 * loop variable — and nothing about it is a list to maintain.
 *
 * A site is due when its post count for this week is under the number of slots.
 * The slots are days, not timestamps, so a missed tick is caught up rather than
 * lost, and a run that finds nothing worth posting writes nothing and says so.
 */
import { PrismaClient } from "@prisma/client";
import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

import { createCiceroClient } from "@/lib/social/cicero";

function arg(name: string, fallback = ""): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? (process.argv[index + 1] ?? fallback) : fallback;
}

const dryRun = process.argv.includes("--dry-run");
const only = arg("site");
const slots = Number(arg("slots", "3"));

/** The brand folders Cicero serves: a folder with a site id is one tenant. */
function brands(): Array<{ tenant: string; siteId: string; photos: string }> {
  const root = "/CICERO/brands";
  const found: Array<{ tenant: string; siteId: string; photos: string }> = [];
  for (const name of readdirSync(root)) {
    const file = `${root}/${name}/brand.json`;
    let brand: { crawlseo_site_id?: string };
    try {
      brand = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    const siteId = (brand.crawlseo_site_id ?? "").trim();
    if (!siteId) continue;
    if (only && only !== siteId) continue;
    found.push({ tenant: name, siteId, photos: `${root}/${name}/content` });
  }
  return found;
}

async function runOne(tenant: string, siteId: string, photos: string): Promise<number> {
  const child = spawn(
    "node_modules/.bin/tsx",
    ["scripts/social-dry-run.ts", "--site", siteId, "--tenant", tenant, "--photos", photos,
     "--locale", "en", "--publish", "schedule", "--at", nextSlot()],
    { stdio: "inherit", env: process.env },
  );
  return new Promise((resolve) => child.on("exit", (code) => resolve(code ?? 1)));
}

/**
 * The time the post should go out. It is rendered now and scheduled a few hours
 * ahead, inside the window Meta allows, so a person can read it first.
 */
function nextSlot(): string {
  const when = new Date(Date.now() + 3 * 3600_000);
  const offset = -when.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const pad = (value: number) => String(Math.floor(Math.abs(value))).padStart(2, "0");
  return (
    `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}` +
    `T${pad(when.getHours())}:${pad(when.getMinutes())}:00` +
    `${sign}${pad(offset / 60)}:${pad(offset % 60)}`
  );
}

async function main() {
  const db = new PrismaClient();
  for (const brand of brands()) {
    const site = await db.site.findUnique({
      where: { id: brand.siteId },
      select: { id: true, projectId: true, domain: true },
    });
    if (!site?.projectId) {
      process.stdout.write(`${brand.tenant}: no project, skipped\n`);
      continue;
    }
    // What reached the Page, from the service that put it there. The receipt is
    // the record: a scheduled post is one slot spent, and a render is not a post.
    let posted: number;
    try {
      posted = (await createCiceroClient({ siteId: brand.siteId }).history(1)).thisWeek;
    } catch (error) {
      // Not knowing the count is not permission to post. A blind run is how a
      // week ends up with six posts on one page.
      process.stdout.write(
        `${brand.tenant}: cannot count this week's posts (${(error as Error).message}), skipped\n`,
      );
      continue;
    }
    if (posted >= slots) {
      process.stdout.write(`${brand.tenant}: ${posted}/${slots} this week, not due\n`);
      continue;
    }
    process.stdout.write(`${brand.tenant}: ${posted}/${slots} this week, due\n`);
    if (dryRun) continue;
    const code = await runOne(brand.tenant, brand.siteId, brand.photos);
    process.stdout.write(`${brand.tenant}: exit ${code}\n`);
  }
  await db.$disconnect();
}

main().catch((error) => {
  process.stderr.write(`${String(error).slice(0, 500)}\n`);
  process.exitCode = 1;
});
