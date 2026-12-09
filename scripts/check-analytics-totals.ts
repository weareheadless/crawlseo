/**
 * Prove the window totals: what the platform's Analytics tab will now read for a project.
 *
 *   npx tsx scripts/check-analytics-totals.ts <projectId> [days]
 */
import { getPlatformAnalytics } from "@/lib/connectors/analytics";

async function main() {
  const projectId = process.argv[2];
  const days = Number(process.argv[3] ?? 28);
  if (!projectId) throw new Error("projectId is required");
  const end = new Date();
  end.setUTCDate(end.getUTCDate() - 1);
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - (days - 1));
  const iso = (date: Date) => date.toISOString().slice(0, 10);

  const read = await getPlatformAnalytics(projectId, { startDate: iso(start), endDate: iso(end) });
  const gsc = read.gsc;
  console.log(JSON.stringify({
    period: read.requestedPeriod,
    totals: gsc.totals,
    dailyDays: gsc.daily.length,
    dailyClicks: gsc.daily.reduce((total, day) => total + day.clicks, 0),
    rankedQueries: gsc.queries.length,
    rankedQueryClicks: gsc.queries.reduce((total, row) => total + row.clicks, 0),
    rankedPages: gsc.pages.length,
    rankedPageClicks: gsc.pages.reduce((total, row) => total + row.clicks, 0),
    terms: gsc.terms,
    devices: gsc.devices,
    countries: gsc.countries.slice(0, 5),
    topQueries: gsc.queries.slice(0, 5),
    topPages: gsc.pages.slice(0, 3),
  }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
