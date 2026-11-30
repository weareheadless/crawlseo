/**
 * Re-crawl one site so its pages store their images.
 *
 * The crawler kept a count of images and not the images themselves, so a post could
 * not be given a picture of the page it was about. This runs the crawler for one
 * site; it is the same crawl a scheduled run does, only now it stores what it saw.
 */
import { db } from "@/lib/db";
import { runSiteCrawl } from "@/lib/crawler/engine";

const siteId = process.argv[process.argv.indexOf("--site") + 1];
const maxPages = Number(process.argv.includes("--pages") ? process.argv[process.argv.indexOf("--pages") + 1] : 60);

async function main() {
  const site = await db.site.findUnique({ where: { id: siteId }, select: { domain: true } });
  if (!site?.domain) throw new Error(`site ${siteId} has no domain`);
  console.error(`crawling ${site.domain} (max ${maxPages} pages)`);
  const result = await runSiteCrawl(siteId, site.domain, maxPages);
  console.error(`crawl ${result.crawlId}: ${result.pagesFound} pages, ${result.issuesFound} issues`);
  const pages = await db.auditPage.findMany({
    where: { crawlId: result.crawlId },
    select: { url: true, images: true },
    take: 200,
  });
  const withImages = pages.filter((page) => Array.isArray(page.images) && (page.images as unknown[]).length > 0);
  const described = withImages.flatMap((page) => (page.images as Array<{ alt?: string }>) ?? []).filter((image) => (image.alt ?? "").trim().length >= 6);
  console.error(`pages with images: ${withImages.length}/${pages.length}; described pictures: ${described.length}`);
  await db.$disconnect();
}

void main().catch((error: unknown) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
