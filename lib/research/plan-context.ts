import type { SiteBrief } from "@/lib/site/brief";
import { buildSiteBrief } from "@/lib/site/brief";
import { resolveSiteContext } from "@/lib/site/context";
import { getTopKeywords, getTopPages } from "@/lib/seo-metrics";
import { db } from "@/lib/db";
import { readFirstPartyVoice } from "@/lib/research/first-party-voice";
import { readDemandTrends } from "@/lib/research/trend-delta";
import type { BuildResearchPlanInput } from "@/lib/research/plan";

/**
 * Everything a plan needs, read from the tenant's own data.
 *
 * The plan stage is shared by the read-only CLI and the live runner so a plan
 * printed by hand is produced from the same facts the run would use. Nothing
 * here is tenant-specific: a different tenant changes the rows, not the code.
 */
export async function loadResearchPlanInput(
  siteId: string,
  options: { brief?: SiteBrief; requiredQuestions?: string[] } = {},
): Promise<BuildResearchPlanInput> {
  const brief = options.brief ?? await buildSiteBrief(db, siteId);

  const [context, policy, profile, topQueries, topPages, crawl, priorFindings, demandTrends, firstPartyVoice] = await Promise.all([
    resolveSiteContext(db, siteId),
    db.researchPolicy.findUnique({
      where: { siteId },
      select: { cadence: true, goals: true, exclusions: true, recencyDays: true, monthlyBudget: true },
    }),
    db.siteProfile.findUnique({ where: { siteId }, select: { competitors: true } }),
    getTopKeywords(siteId, 28, 20),
    getTopPages(siteId, 28, 10),
    db.crawl.findFirst({
      where: { siteId, status: "COMPLETED" },
      orderBy: { finishedAt: "desc" },
      select: { pagesFound: true, issuesFound: true, healthScore: true, finishedAt: true },
    }),
    db.researchFinding.findMany({
      where: { run: { siteId } },
      orderBy: { createdAt: "desc" },
      take: 10,
      select: { type: true, theme: true, summary: true, createdAt: true },
    }),
    // The plan reads demand movement and the site's own customer words from what
    // the system already holds: the monthly keyword evidence and the last crawl.
    // Neither costs a provider call, and each reports its own bounds.
    readDemandTrends(db, { siteId, projectId: brief.projectId, includeAll: true }),
    readFirstPartyVoice(db, { siteId }),
  ]);

  const [queryTotal, pageTotal] = await Promise.all([
    db.keyword.groupBy({ by: ["query"], where: { siteId }, _count: { query: true } }),
    db.page.groupBy({ by: ["url"], where: { siteId }, _count: { url: true } }),
  ]);

  return {
    brief,
    context: {
      location: context.location,
      audienceCountries: context.audienceCountries,
      audienceLanguages: context.audienceLanguages,
    },
    policy: {
      cadence: policy?.cadence ?? "weekly",
      goals: strings(policy?.goals).length ? strings(policy?.goals) : brief.goals,
      exclusions: strings(policy?.exclusions),
      recencyDays: policy?.recencyDays ?? 90,
      monthlyBudget: policy?.monthlyBudget ?? 9,
    },
    signals: {
      topQueries: topQueries.map((row) => ({
        query: row.query,
        clicks: row.clicks,
        impressions: row.impressions,
        position: row.position,
      })),
      topQueryCount: queryTotal.length,
      topPages: topPages.map((row) => ({
        url: row.url,
        clicks: row.clicks,
        impressions: row.impressions,
      })),
      topPageCount: pageTotal.length,
      crawl: crawl
        ? {
            pagesFound: crawl.pagesFound,
            issuesFound: crawl.issuesFound,
            healthScore: crawl.healthScore,
            finishedAt: crawl.finishedAt?.toISOString() ?? null,
          }
        : null,
      competitors: strings(profile?.competitors),
      priorFindings: priorFindings.map((finding) => ({
        type: finding.type,
        theme: finding.theme,
        summary: finding.summary,
        createdAt: finding.createdAt.toISOString(),
      })),
      demandTrends,
      firstPartyVoice,
      now: new Date(),
    },
    requiredQuestions: options.requiredQuestions,
  };
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim())).map((entry) => entry.trim())
    : [];
}
