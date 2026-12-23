import { db } from "@/lib/db";
import { resolveSiteId } from "@/lib/platform/platform-ref";
import { authorizedPlatformRequest, noStore, unauthorized } from "@/lib/platform/internal-auth";
import {
  MARKET_FINDING_LIMIT_DEFAULT,
  MARKET_FINDING_LIMIT_MAX,
  MARKET_NEWS_DAYS_DEFAULT,
  MARKET_NEWS_DAYS_MAX,
  MARKET_NEWS_LIMIT_DEFAULT,
  MARKET_NEWS_LIMIT_MAX,
  readMarketResearchOverview,
} from "@/lib/research/market-overview";

/**
 * The platform's Research window: one read per tenant with the plan, trends,
 * findings, their assessments and board links, the news behind them and the
 * questions still unanswered.
 *
 * Read-only and tenant-generic: the site id in the path is the only tenant input,
 * the shared platform bearer is the only credential, and every cap or exclusion is
 * named in `notes` rather than silently trimming the view.
 */
function clamp(raw: string | null, fallback: number, min: number, max: number): number {
  if (raw === null || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(Math.trunc(parsed), min), max);
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ siteId: string }> },
): Promise<Response> {
  if (!authorizedPlatformRequest(req)) return unauthorized();

  const siteId = await resolveSiteId((await params).siteId);
  if (!siteId) return noStore({ error: "Site not found" }, 404);
  const url = new URL(req.url);
  const findingLimit = clamp(url.searchParams.get("findingLimit"), MARKET_FINDING_LIMIT_DEFAULT, 1, MARKET_FINDING_LIMIT_MAX);
  const newsLimit = clamp(url.searchParams.get("newsLimit"), MARKET_NEWS_LIMIT_DEFAULT, 1, MARKET_NEWS_LIMIT_MAX);
  const newsDays = clamp(url.searchParams.get("newsDays"), MARKET_NEWS_DAYS_DEFAULT, 1, MARKET_NEWS_DAYS_MAX);

  const overview = await readMarketResearchOverview(db, { siteId, findingLimit, newsLimit, newsDays });
  if (!overview) return noStore({ error: "Site not found" }, 404);
  return noStore(overview);
}
