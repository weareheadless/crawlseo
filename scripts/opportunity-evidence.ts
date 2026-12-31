/** Capture the same private, read-only evidence for generation and evaluation.
 * Compatible with pre-migration sites: GSC availability is unknown, and
 * legacy project-only work cannot safely be assigned to a site.
 */
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { EvidenceRecordKind, PrismaClient } from "@prisma/client";
import { buildSiteBrief } from "@/lib/site/brief";
import { readBrandscriptStory } from "@/lib/brandscript/story";
import { queryPageTotals } from "@/lib/research/query-page-totals";
import { lookupCompetitiveObservations } from "@/lib/research/competitive-observations";
import { competitionRows } from "@/lib/research/replay-competition";
import { replayWork } from "@/lib/research/replay-work";
import { linkDemand, linkKeywordSearch, replayDemand } from "@/lib/research/replay-demand";
import { indexOpportunityHistory } from "@/lib/research/opportunity-history";
import { compareCapture, compareCrawls } from "@/lib/research/opportunity-changes";

async function main() {
  const destination = process.argv[2];
  if (!destination) throw new Error("Supply a new private directory outside the checkout");
  const directory = resolve(destination);
  const parent = realpathSync(dirname(directory));
  const path = relative(realpathSync(join(import.meta.dirname, "..")), parent);
  if (path !== ".." && !path.startsWith(`..${sep}`)) throw new Error("Output must be outside checkout");
  const url = new URL(process.env.DATABASE_URL!);
  const files = process.argv.slice(3);
  const previous = files.map(file => JSON.parse(readFileSync(file, "utf8")));
  url.searchParams.set("options", "-c default_transaction_read_only=on");
  const db = new PrismaClient({ datasourceUrl: url.href });
  const save = (path: string, value: unknown) =>
    writeFileSync(join(directory, path), JSON.stringify(value, null, 2), { flag: "wx", mode: 0o600 });
  try {
    await db.$transaction(async tx => {
      const [state] = await tx.$queryRaw<{ transaction_read_only: string }[]>`SHOW transaction_read_only`;
      if (state.transaction_read_only !== "on") throw new Error("Read-only snapshot required");
      mkdirSync(directory, { mode: 0o700 });
      const [{ cutoff, dedicated }] = await tx.$queryRaw<{ cutoff: Date; dedicated: boolean }[]>`
        SELECT transaction_timestamp() AS cutoff,
          'competitive_snapshot' = ANY(enum_range(NULL::"EvidenceRecordKind")::text[]) AS dedicated`;
      if (dedicated && !("competitive_snapshot" in EvidenceRecordKind)) {
        throw new Error("Refresh the Prisma client before capturing competitive evidence");
      }
      const historyFor = indexOpportunityHistory(previous, cutoff);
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
        if (!site.projectId || brief.projectId !== site.projectId) throw new Error("Ownership changed");
        const crawl = await tx.crawl.findFirstOrThrow({
          where: { siteId: site.id, status: "COMPLETED", finishedAt: { lte: cutoff } },
          orderBy: [{ finishedAt: "desc" }, { id: "asc" }], select: { id: true, finishedAt: true },
        });
        const previousCrawl = await tx.crawl.findFirst({
          where: { siteId: site.id, status: "COMPLETED", finishedAt: { lt: crawl.finishedAt! } },
          orderBy: [{ finishedAt: "desc" }, { id: "asc" }], select: { id: true, finishedAt: true },
        });
        const readPages = (crawlId: string) => tx.auditPage.findMany({
          where: { crawlId }, orderBy: { url: "asc" },
          select: { id: true, url: true, title: true, description: true, statusCode: true, canonical: true,
            indexable: true, h1s: true, contentText: true },
        });
        const pages = await readPages(crawl.id);
        const previousPages = previousCrawl ? await readPages(previousCrawl.id) : [];
        const adjacent = compareCrawls(pages, previousCrawl ? previousPages : undefined);
        save(`${key}/previousPages.json`, previousPages);
        save(`${key}/crawlChanges.json`, adjacent.changes);
        const allSearch = await tx.keyword.findMany({
          where: { siteId: site.id, date: { lt: end } },
          orderBy: [{ impressions: "desc" }, { id: "asc" }],
          select: { id: true, date: true, query: true, page: true, device: true, country: true,
            impressions: true, clicks: true, position: true },
        });
        const search = allSearch.filter(row => row.date >= start);
        const earlierSearch = allSearch.filter(row => row.date < start);
        save(`${key}/earlierSearch.json`, earlierSearch);
        const story = await readBrandscriptStory(tx, site.projectId);
        const monthly = await tx.monthlySiteReview.findMany({
          where: { siteId: site.id, projectId: site.projectId, cutoff: { lte: cutoff }, updatedAt: { lte: cutoff } },
          orderBy: [{ cutoff: "desc" }, { id: "asc" }],
          select: { id: true, cutoff: true, periodStart: true, periodEnd: true, status: true, review: true, pack: true, packHash: true },
        });
        save(`${key}/monthly.json`, monthly.map(({ pack, review, ...row }) => ({
          ...row, ...(row.status === "valid" ? { review, pack } : {}),
        })));
        const ga4 = await tx.analyticsSnapshot.findMany({
          where: { siteId: site.id, source: "GA4", capturedAt: { lte: cutoff }, periodEnd: { lte: cutoff } },
          orderBy: [{ capturedAt: "desc" }, { id: "asc" }], select: { id: true, capturedAt: true, periodStart: true, periodEnd: true, data: true },
        });
        const history = await lookupCompetitiveObservations(tx, {
          projectId: site.projectId, siteId: site.id, cutoff, legacyEvidenceKinds: !dedicated,
        });
        const competition = competitionRows(history);
        const { work, coverage } = await replayWork(tx, site.projectId, site.id, cutoff);
        const research = await tx.researchSource.findMany({
          where: { run: { projectId: site.projectId, siteId: site.id, createdAt: { lte: cutoff } },
            createdAt: { lte: cutoff }, retrievedAt: { lte: cutoff } },
          select: { id: true, runId: true, provider: true, url: true, title: true, language: true,
            publishedAt: true, retrievedAt: true, contentHash: true, excerpt: true },
          orderBy: [{ retrievedAt: "desc" }, { id: "asc" }],
        });
        const { findings: originals, keywords: measurements } = await replayDemand(tx, { projectId: site.projectId, siteId: site.id, cutoff });
        const keywords = linkKeywordSearch(measurements, search, earlierSearch);
        const findings = linkDemand(originals, keywords, competition);
        const totals = queryPageTotals(search);
        const priorReviews = historyFor(site.projectId, site.id);
        const last = priorReviews.at(-1);
        let priorDirectory: string | undefined;
        let previousWorkVersion: number | undefined;
        let priorCounts: Record<string, number> = {};
        if (last) {
          for (const [index, rows] of previous.entries()) {
            const position = rows.findIndex((row: typeof last) => row.projectId === site.projectId &&
              row.siteId === site.id && row.cutoff === last.cutoff);
            if (position < 0) continue;
            priorDirectory = join(dirname(files[index]), String(position + 1).padStart(3, "0"));
            const old = JSON.parse(readFileSync(join(priorDirectory, "context.json"), "utf8"));
            previousWorkVersion = old.workVersion ?? 1;
            priorCounts = old;
            if (old.cutoff !== last.cutoff || old.brief.siteId !== site.id || old.brief.projectId !== site.projectId) {
              throw new Error("Prior capture ownership mismatch");
            }
          }
          if (!priorDirectory) throw new Error("Missing prior capture");
        }
        const records = { pages, search, ga4, competition, research, work, findings, keywords };
        const changes = [];
        const absent: Record<string, number> = {};
        const workVersion = 2;
        const incomparable = [];
        for (const source of Object.keys(records) as (keyof typeof records)[]) {
          if ((source === "findings" || source === "keywords") && priorDirectory && priorCounts[source] === undefined) {
            incomparable.push({ source, reason: "No prior demand inventory", records: records[source].length });
            continue;
          }
          if (source === "work" && priorDirectory && previousWorkVersion !== workVersion) {
            incomparable.push({ source, reason: "Changed measurement fields", records: work.length });
            continue;
          }
          const old = priorDirectory && JSON.parse(readFileSync(join(priorDirectory, `${source}.json`), "utf8"));
          if (priorDirectory && (!Array.isArray(old) || old.length !== priorCounts[source])) {
            throw new Error(`Incomplete previous ${source}`);
          }
          const comparison = compareCapture(source, records[source], old);
          changes.push(...comparison.changes);
          absent[source] = comparison.absent;
        }
        save(`${key}/changes.json`, changes);
        save(`${key}/context.json`, { formatVersion: 2, cutoff, brief, crawl, pages: pages.length, search: search.length,
          knowledgeScope: {
            fields: ["brief.facts", "brief.unconfirmedFacts"], scope: "project",
            sites: await tx.site.count({ where: { projectId: site.projectId } }),
            limitation: "Project knowledge may describe another site. Unconfirmed observations do not establish this site's identity or operating status.",
          },
          competition: competition.length, competitionCoverage: history.coverage, dedicatedSchema: dedicated,
          work: work.length, workCoverage: coverage, research: research.length,
          findings: findings.length, keywords: keywords.length,
          demandScope: "Current findings as captured; proposed queries are hypotheses. queryMatches are text matches only, across dates and locales; check originals. Keywords include missing values. Exclude locale conflicts. trendMonths are dated provider months before observation; overlapping histories are not additive.",
          priorReviews, investigationHistoryVersion: 1, inventoryVersion: 1,
          story, storyScope: "Project brandscript. Check site applicability; only trusted stories are owner accepted.",
          earlierSearch: earlierSearch.length, earlierSearchEndExclusive: start,
          monthly: monthly.length, monthlyScope: "Stored reviews and their original evidence packs. Only valid reviews include content. Cutoffs can be partial months. Neither review nor story proves delivery.",
          changes: changes.length, comparedWith: last?.cutoff ?? null, absent, workVersion, incomparable,
          changeScope: "Captured fields only. Absence may reflect a moving window or crawl coverage. Changes are pointers, not evidence.",
          totals: totals.length, totalsScope: "Exact query and page across returned devices and countries; cite original search row IDs.",
          ga4: ga4.length, searchStart: start, searchEndExclusive: end,
          previousCrawl, previousPages: previousPages.length, crawlChanges: adjacent.changes.length,
          absentSincePreviousCrawl: previousCrawl ? adjacent.absent : null,
          limitations: "Two latest distinct completed crawl times where available. Coverage can differ; crawl times do not date publication. GSC report dates, import times unknown. Stored observations only; missing coverage is unknown. Work status alone cannot establish impact." });
        for (const [name, rows] of Object.entries({ pages, search, ga4, totals, competition, work, research, findings, keywords })) {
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
