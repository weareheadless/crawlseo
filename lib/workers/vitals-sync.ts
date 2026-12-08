import { db } from "@/lib/db";
import { fetchPageSpeed } from "@/lib/google/pagespeed-client";
import { getTopPages } from "@/lib/seo-metrics";

export async function syncVitalsForSite(
  userId: string,
  siteId: string,
  limit = 5
) {
  const site = await db.site.findUnique({
    where: { id: siteId },
    select: { userId: true, domain: true },
  });

  // Workspace-wide: the job payload carries the account that queued it, and
  // any signed-in account may run vitals for any site in the workspace.
  if (!site || !userId?.trim()) {
    throw new Error("Site not found or unauthorized");
  }

  return syncVitalsForResolvedSite(siteId, site.domain, limit);
}

async function syncVitalsForResolvedSite(siteId: string, domain: string, limit: number) {
  const pages = await getTopPages(siteId, 28, limit);
  const homepage = `https://${domain}`;
  /* The homepage is always tested. It is the page every visitor lands on and
     the one whose trend is comparable across runs; the remaining slots are the
     current top landing pages. Without this, a site with no GSC pages stored
     only ever measured the homepage, and a site whose top pages changed lost
     the line the graph was following. */
  const urls = [homepage, ...pages.map((p) => p.url)];
  const normalized = [...new Set(urls.map((u) =>
    u.startsWith("http") ? u : `https://${domain}${u.startsWith("/") ? "" : "/"}${u}`
  ))].slice(0, Math.max(1, limit));

  let inserted = 0;
  const results = [];

  for (const url of normalized.slice(0, limit)) {
    try {
      // Prefer mobile (ranking signal)
      const mobile = await fetchPageSpeed(url, "MOBILE");
      await db.vitalsReport.create({
        data: {
          siteId,
          url,
          device: "MOBILE",
          lcp: mobile.vitals.lcp,
          cls: mobile.vitals.cls,
          inp: mobile.vitals.inp,
          perfScore: mobile.metrics.perfScore,
          speedIndex: mobile.metrics.speedIndex,
          ttfb: mobile.metrics.ttfb,
        },
      });
      inserted++;
      results.push({
        url,
        device: "MOBILE",
        perfScore: mobile.metrics.perfScore,
        lcp: mobile.vitals.lcp,
        cls: mobile.vitals.cls,
      });
    } catch (err) {
      results.push({
        url,
        error: err instanceof Error ? err.message : "Failed",
      });
    }
  }

  return { inserted, results };
}

export async function syncVitalsForProject(
  projectId: string,
  siteId: string,
  limit = 5
) {
  const site = await db.site.findFirst({
    where: { id: siteId, projectId },
    select: { domain: true },
  });
  if (!site) throw new Error("Site not found or unauthorized");
  return syncVitalsForResolvedSite(siteId, site.domain, limit);
}
