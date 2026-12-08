import { getUserIdFromCookies } from "@/lib/session-helper";
import { loadCrawlHealth } from "@/lib/crawler/load-health";
import { formatCrawlHealthBrief } from "@/lib/crawler/health-brief";

/**
 * Machine-readable crawl-health brief for the latest completed crawl.
 *
 * `GET /api/sites/:siteId/crawl/health` returns JSON an agent can act on:
 * the score, the deduction per problem type, and every affected URL with the
 * fix that applies. `?format=text` returns the same brief as a compact prompt.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ siteId: string }> },
) {
  try {
    const userId = await getUserIdFromCookies();
    if (!userId) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { siteId } = await params;
    const view = await loadCrawlHealth(siteId);
    if (!view) {
      return Response.json(
        { error: "No completed crawl for this site" },
        { status: 404 },
      );
    }

    const format = new URL(req.url).searchParams.get("format");
    if (format === "text") {
      return new Response(formatCrawlHealthBrief(view.brief), {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    return Response.json(view.brief, {
      headers: { "cache-control": "no-store" },
    });
  } catch (error) {
    console.error("Crawl health brief error:", error);
    return Response.json({ error: "Failed to load crawl health" }, { status: 500 });
  }
}
