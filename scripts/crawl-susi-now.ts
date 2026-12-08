import { runSiteCrawl } from "../lib/crawler/engine";
import { db } from "../lib/db";

async function main() {
  const site = await db.site.findFirst({ where: { domain: "www.susimacdonald.com" } });
  if (!site) throw new Error("site not found");
  console.log(`crawl start ${site.id} ${site.domain} ${new Date().toISOString()}`);
  const result = await runSiteCrawl(site.id, site.domain, 500);
  console.log(`crawl done ${new Date().toISOString()}`);
  console.log(JSON.stringify(result, null, 2));
  await db.$disconnect();
}

main().catch(async (error) => {
  console.error(error);
  await db.$disconnect();
  process.exit(1);
});
