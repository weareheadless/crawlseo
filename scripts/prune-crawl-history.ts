/**
 * Remove the page, link and issue rows of the crawls the crawl history no longer
 * keeps (lib/crawler/retention.ts), or report them. The Crawl rows stay.
 *
 *   npx tsx scripts/prune-crawl-history.ts [--dry-run] [--site <siteId>]... [--export-dir <dir>]
 *
 * With --export-dir, each crawl's rows are first written to
 * <dir>/<siteId>/<crawlId>.{audit-pages,audit-links,crawl-issues}.jsonl.gz and read
 * back; a crawl whose files do not hold every stored row loses nothing and the
 * run stops. <dir>/manifest.jsonl lists every crawl exported and then deleted.
 *
 * The site cycle runs the same prune every day without an export.
 */
import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { createGunzip, createGzip } from "node:zlib";

import { loadEnvConfig } from "@next/env";
import { PrismaClient } from "@prisma/client";

import { pruneCrawlHistory, type CrawlRowCounts, type CrawlToPrune } from "@/lib/crawler/retention";

import { RAW_ISSUE_BATCH } from "@/lib/crawler/issue-pages";

loadEnvConfig(process.cwd());

const PAGE_SIZE = 2000;

function values(name: string): string[] {
  const found: string[] = [];
  process.argv.forEach((arg, index) => {
    if (arg === name && process.argv[index + 1]) found.push(process.argv[index + 1]!);
  });
  return found;
}

type Row = { id: string } & Record<string, unknown>;

/** Write every row the pager returns as one JSON line; resolves with the line count. */
async function writeRows(file: string, page: (cursor: string | null) => Promise<Row[]>): Promise<number> {
  const gzip = createGzip();
  const out = createWriteStream(file);
  gzip.pipe(out);
  let count = 0;
  let cursor: string | null = null;
  for (;;) {
    const rows = await page(cursor);
    if (rows.length === 0) break;
    const chunk = rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
    if (!gzip.write(chunk)) await once(gzip, "drain");
    count += rows.length;
    cursor = rows[rows.length - 1]!.id;
  }
  gzip.end();
  await once(out, "close");
  return count;
}

/** Lines in a gzipped file, read back from disk. */
async function countLines(file: string): Promise<number> {
  let lines = 0;
  for await (const chunk of createReadStream(file).pipe(createGunzip())) {
    for (const byte of chunk as Buffer) if (byte === 10) lines += 1;
  }
  return lines;
}

async function main() {
  const db = new PrismaClient();
  const dryRun = process.argv.includes("--dry-run");
  const siteIds = values("--site");
  const exportDir = values("--export-dir")[0] ?? null;
  const page = <T extends Row>(read: (args: object) => Promise<T[]>, crawlId: string, take = PAGE_SIZE) =>
    (cursor: string | null) =>
      read({
        where: { crawlId },
        orderBy: { id: "asc" },
        take,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });

  const exportCrawl = exportDir
    ? async (crawl: CrawlToPrune): Promise<CrawlRowCounts> => {
        const dir = path.join(exportDir, crawl.siteId);
        await mkdir(dir, { recursive: true });
        const file = (kind: string) => path.join(dir, `${crawl.crawlId}.${kind}.jsonl.gz`);
        const pagesFile = file("audit-pages");
        const linksFile = file("audit-links");
        const issuesFile = file("crawl-issues");
        await writeRows(pagesFile, page((args) => db.auditPage.findMany(args) as Promise<Row[]>, crawl.crawlId));
        await writeRows(linksFile, page((args) => db.auditLink.findMany(args) as Promise<Row[]>, crawl.crawlId));
        await writeRows(issuesFile, page((args) => db.crawlIssue.findMany(args) as Promise<Row[]>, crawl.crawlId, RAW_ISSUE_BATCH));
        const written = {
          pages: await countLines(pagesFile),
          links: await countLines(linksFile),
          issues: await countLines(issuesFile),
        };
        if (written.pages === crawl.pages && written.links === crawl.links && written.issues === crawl.issues) {
          await appendFile(
            path.join(exportDir, "manifest.jsonl"),
            JSON.stringify({
              ...crawl,
              finishedAt: crawl.finishedAt?.toISOString() ?? null,
              files: [pagesFile, linksFile, issuesFile],
              exportedAt: new Date().toISOString(),
            }) + "\n"
          );
        }
        process.stdout.write(
          `exported ${crawl.crawlId} (${crawl.siteId}): ${written.pages} pages, ${written.links} links, ${written.issues} issues\n`
        );
        return written;
      }
    : undefined;

  try {
    const report = await pruneCrawlHistory(db, new Date(), {
      siteIds: siteIds.length ? siteIds : undefined,
      dryRun,
      exportCrawl,
    });
    for (const crawl of report.crawls) {
      process.stdout.write(
        `${dryRun ? "would remove" : "removed"} ${crawl.crawlId} ${crawl.siteId} ${crawl.status} ` +
          `${crawl.finishedAt?.toISOString() ?? "-"}: ${crawl.pages} pages, ${crawl.links} links, ${crawl.issues} issues\n`
      );
    }
    process.stdout.write(`${JSON.stringify({ asOf: report.asOf, dryRun: report.dryRun, totals: report.totals })}\n`);
  } finally {
    await db.$disconnect();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
