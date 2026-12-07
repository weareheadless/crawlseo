/**
 * Opt sites into the anonymised public telemetry feed and give them a coarse category.
 *
 *   npx tsx scripts/set-public-telemetry.ts                    # report only (the mapped sites)
 *   npx tsx scripts/set-public-telemetry.ts --apply            # apply the mapping
 *   npx tsx scripts/set-public-telemetry.ts --list             # every site and its current state
 *   npx tsx scripts/set-public-telemetry.ts --site <id|domain> --category "real estate"
 *   npx tsx scripts/set-public-telemetry.ts --site <id|domain> --off
 *
 * The category is an operator's judgement about the business, written by hand below. The
 * script never reads page content to guess one, because what a business is is not a fact
 * this code can read.
 *
 * Two entries were judgement calls rather than stated facts and were confirmed with the
 * operator: `superincompetence.com` (an AI / general-intelligence project) and
 * `weareheadless.com` (an agency that also sells hosting).
 */
import { PrismaClient } from "@prisma/client";

/** Normalised domain -> the coarse category the feed may show for it. */
const PUBLIC_SITES: Record<string, string> = {
  "casamigo.net": "real estate",
  "susimacdonald.com": "real estate",
  "atelier-harmonie.com": "upholstery",
  "oceanicvibes.com": "freediving school",
  "alaguillotine.com": "art",
  "astridrincon.com": "hair studio",
  "inmersionfreediving.com": "freediving school",
  "superincompetence.com": "ai research", // operator-confirmed: AI / general-intelligence project
  "weareheadless.com": "agency", // operator-confirmed: agency that also sells hosting
};

function value(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
}

/** Compare domains the way the registry stores them: no protocol, no www, no path, lower-case. */
function normalizeDomain(domain: string): string {
  return domain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .split("/")[0]
    .replace(/\/+$/, "");
}

type SiteRow = {
  id: string;
  domain: string;
  retiredAt: Date | null;
  publicTelemetry: boolean;
  publicCategory: string | null;
};

/** A cuid (the id format) starts with "c" and is 25 characters; a domain never matches. */
function looksLikeId(value: string): boolean {
  return /^c[a-z0-9]{24}$/.test(value);
}

async function setOne(
  db: PrismaClient,
  ref: string,
  category: string | null,
  off: boolean,
  apply: boolean,
): Promise<void> {
  const sites = await db.site.findMany({
    select: { id: true, domain: true, retiredAt: true, publicTelemetry: true, publicCategory: true },
  });
  const wanted = normalizeDomain(ref);
  // Prefer the live record when a domain has a retired duplicate.
  const pool = sites.some((candidate) => !candidate.retiredAt) ? sites.filter((candidate) => !candidate.retiredAt) : sites;
  const site = looksLikeId(ref)
    ? pool.find((candidate) => candidate.id === ref)
    : pool.find((candidate) => normalizeDomain(candidate.domain) === wanted);
  if (!site) throw new Error(`No site matches "${ref}"`);

  const next = off
    ? { publicTelemetry: false, publicCategory: null }
    : { publicTelemetry: true, publicCategory: category };
  if (!off && !category) throw new Error("--category is required unless --off is set");

  process.stdout.write(
    `${site.domain} (${site.id})\n  current: publicTelemetry=${site.publicTelemetry} publicCategory=${site.publicCategory ?? "null"}\n  next:    publicTelemetry=${next.publicTelemetry} publicCategory=${next.publicCategory ?? "null"}\n`,
  );
  if (apply) {
    await db.site.update({ where: { id: site.id }, data: next });
    process.stdout.write("  applied\n");
  } else {
    process.stdout.write("  report only; pass --apply to write\n");
  }
}

async function main(): Promise<void> {
  const db = new PrismaClient();
  const apply = process.argv.includes("--apply");
  const list = process.argv.includes("--list");
  const off = process.argv.includes("--off");
  const siteArg = value("--site");
  const categoryArg = value("--category");

  if (siteArg) {
    await setOne(db, siteArg, categoryArg, off, apply);
    await db.$disconnect();
    return;
  }

  const sites: SiteRow[] = await db.site.findMany({
    select: { id: true, domain: true, retiredAt: true, publicTelemetry: true, publicCategory: true },
    orderBy: { createdAt: "asc" },
  });

  if (list) {
    for (const site of sites) {
      process.stdout.write(
        `${site.domain.padEnd(40)} publicTelemetry=${String(site.publicTelemetry).padEnd(5)} publicCategory=${site.publicCategory ?? "null"}${site.retiredAt ? " (retired)" : ""}\n`,
      );
    }
    await db.$disconnect();
    return;
  }

  // A domain may have both a retired duplicate and a live record; prefer the live one so the
  // mapping is applied to the site that actually publishes.
  const byDomain = new Map<string, SiteRow>();
  for (const site of sites) {
    const key = normalizeDomain(site.domain);
    const existing = byDomain.get(key);
    if (!existing || (existing.retiredAt && !site.retiredAt)) byDomain.set(key, site);
  }
  const covered = new Set<string>();
  let changed = 0;

  for (const [domain, category] of Object.entries(PUBLIC_SITES)) {
    const site = byDomain.get(domain);
    if (!site) {
      process.stdout.write(`${domain.padEnd(40)} no site in this database\n`);
      continue;
    }
    covered.add(domain);
    const already = site.publicTelemetry && site.publicCategory === category;
    process.stdout.write(
      `${site.domain.padEnd(40)} ${already ? "already set" : `-> "${category}"`}${site.retiredAt ? " (retired: skipped)" : ""}\n`,
    );
    if (already || site.retiredAt) continue;
    changed += 1;
    if (apply) {
      await db.site.update({
        where: { id: site.id },
        data: { publicTelemetry: true, publicCategory: category },
      });
    }
  }

  const uncovered = sites.filter((site) => !covered.has(normalizeDomain(site.domain)) && !site.retiredAt);
  if (uncovered.length > 0) {
    process.stdout.write(`\n${uncovered.length} live site(s) not in the mapping (left untouched):\n`);
    for (const site of uncovered) process.stdout.write(`  ${site.domain}\n`);
  }

  process.stdout.write(
    apply
      ? `\nApplied ${changed} change(s).\n`
      : `\n${changed} change(s) pending. Pass --apply to write.\n`,
  );
  await db.$disconnect();
}

main().catch((error) => {
  process.stderr.write(`${String(error).slice(0, 500)}\n`);
  process.exitCode = 1;
});
