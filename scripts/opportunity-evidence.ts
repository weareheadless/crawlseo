/** Capture the same private, read-only evidence for generation and evaluation.
 * Compatible with pre-migration sites: GSC availability is unknown, and
 * legacy project-only work cannot safely be assigned to a site.
 */
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { PrismaClient } from "@prisma/client";
import { buildSiteBrief } from "@/lib/site/brief";
import { queryPageTotals } from "@/lib/research/query-page-totals";

async function main() {
  const destination = process.argv[2];
  if (!destination) throw new Error("Supply a new private directory outside the checkout");
  const directory = resolve(destination);
  const parent = realpathSync(dirname(directory));
  const path = relative(realpathSync(join(import.meta.dirname, "..")), parent);
  if (path !== ".." && !path.startsWith(`..${sep}`)) throw new Error("Output must be outside checkout");
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.set("options", "-c default_transaction_read_only=on");
  const db = new PrismaClient({ datasourceUrl: url.href });
  const save = (path: string, value: unknown) =>
    writeFileSync(join(directory, path), JSON.stringify(value, null, 2), { flag: "wx", mode: 0o600 });
  try {
    await db.$transaction(async tx => {
      const [state] = await tx.$queryRaw<{ transaction_read_only: string }[]>`SHOW transaction_read_only`;
      if (state.transaction_read_only !== "on") throw new Error("Read-only snapshot required");
      mkdirSync(directory, { mode: 0o700 });
      const cutoff = new Date();
      const end = new Date(cutoff);
      end.setUTCHours(0, 0, 0, 0);
      const start = new Date(end.getTime() - 56 * 86400000);
      const sites = await tx.site.findMany({
        where: { retiredAt: null, project: { status: "ACTIVE", retiredAt: null, workspace: { status: "ACTIVE" } },
          crawls: { some: { status: "COMPLETED", finishedAt: { lte: cutoff } } } },
        orderBy: { id: "asc" }, select: { id: true, projectId: true },
      });
      for (const [i, site] of sites.entries()) {
        const key = String(i + 1).padStart(3, "0");
        mkdirSync(join(directory, key), { mode: 0o700 });
        const brief = await buildSiteBrief(tx, site.id);
        if (brief.projectId !== site.projectId) throw new Error("Ownership changed");
        const crawl = await tx.crawl.findFirstOrThrow({
          where: { siteId: site.id, status: "COMPLETED", finishedAt: { lte: cutoff } },
          orderBy: [{ finishedAt: "desc" }, { id: "asc" }], select: { id: true, finishedAt: true },
        });
        const pages = await tx.auditPage.findMany({
          where: { crawlId: crawl.id }, orderBy: { url: "asc" },
          select: { id: true, url: true, title: true, description: true, statusCode: true, canonical: true,
            indexable: true, h1s: true, contentText: true },
        });
        const search = await tx.keyword.findMany({
          where: { siteId: site.id, date: { gte: start, lt: end } },
          orderBy: [{ impressions: "desc" }, { id: "asc" }],
          select: { id: true, date: true, query: true, page: true, device: true, country: true,
            impressions: true, clicks: true, position: true },
        });
        const ga4 = await tx.analyticsSnapshot.findMany({
          where: { siteId: site.id, source: "GA4", capturedAt: { lte: cutoff }, periodEnd: { lte: cutoff } },
          orderBy: { capturedAt: "desc" }, select: { id: true, capturedAt: true, periodStart: true, periodEnd: true, data: true },
        });
        const totals = queryPageTotals(search);
        save(`${key}/context.json`, { cutoff, brief, crawl, pages: pages.length, search: search.length,
          totals: totals.length, totalsScope: "Exact query and page across returned devices and countries; cite original search row IDs.",
          ga4: ga4.length, searchStart: start, searchEndExclusive: end,
          limitations: "Latest completed crawl only. GSC report dates, import times unknown. Existing work and competitor evidence not assessed." });
        for (const [name, rows] of Object.entries({ pages, search, ga4, totals })) {
          save(`${key}/${name}.json`, rows);
        }
      }
      save("manifest.json", { cutoff, sites: sites.length });
    }, { isolationLevel: "RepeatableRead", timeout: 120000 });
  } finally {
    await db.$disconnect();
  }
}

main().catch(error => { console.error(error.code ?? error.name); process.exitCode = 1; });
