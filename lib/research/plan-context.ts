import type { SiteBrief } from "@/lib/site/brief";
import { buildSiteBrief } from "@/lib/site/brief";
import { resolveSiteContext } from "@/lib/site/context";
import { getTopKeywords, getTopPages } from "@/lib/seo-metrics";
import { db } from "@/lib/db";
import { readFirstPartyVoice } from "@/lib/research/first-party-voice";
import { readDemandTrends } from "@/lib/research/trend-delta";
import { readPlanSearchObservations } from "@/lib/research/search-observations";
import { lookupCompetitiveObservations } from "./competitive-observations";
import { planCompetition } from "./plan-competition";
import type { BuildResearchPlanInput } from "@/lib/research/plan";

// Search Console ranks by clicks, then impressions. Prior findings are newest first.
const PLAN_SIGNAL_LIMITS = { days: 28, queries: 20, pages: 10, findings: 10 };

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
  if (brief.siteId !== siteId) throw new Error("RESEARCH_PLAN_SITE_MISMATCH");
  const now = new Date();
  const start = new Date(now);
  start.setUTCHours(0, 0, 0, 0);
  start.setUTCDate(start.getUTCDate() - PLAN_SIGNAL_LIMITS.days + 1);
  const range = { start, end: now };
  const metricsWhere = { siteId, date: { gte: start, lte: now } };
  const projectId = brief.projectId;
  const priorWhere = {
    run: { siteId, projectId, site: { projectId, retiredAt: null }, project: { retiredAt: null } },
    createdAt: { lte: now },
  };

  const [context, policy, profile, topQueries, topPages, crawl, priorFindings, priorFindingCount,
    demandTrends, firstPartyVoice, searchObservations, queryTotal, pageTotal, competition] = await Promise.all([
    resolveSiteContext(db, siteId),
    db.researchPolicy.findUnique({
      where: { siteId },
      select: { cadence: true, goals: true, exclusions: true, recencyDays: true, monthlyBudget: true },
    }),
    db.siteProfile.findUnique({ where: { siteId }, select: { competitors: true } }),
    getTopKeywords(siteId, PLAN_SIGNAL_LIMITS.days, PLAN_SIGNAL_LIMITS.queries, range),
    getTopPages(siteId, PLAN_SIGNAL_LIMITS.days, PLAN_SIGNAL_LIMITS.pages, range),
    db.crawl.findFirst({
      where: { siteId, status: "COMPLETED", finishedAt: { lte: now } },
      orderBy: { finishedAt: "desc" },
      select: { pagesFound: true, issuesFound: true, healthScore: true, finishedAt: true },
    }),
    projectId ? db.researchFinding.findMany({
      where: priorWhere,
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      take: PLAN_SIGNAL_LIMITS.findings,
      select: { type: true, theme: true, summary: true, createdAt: true },
    }) : [],
    projectId ? db.researchFinding.count({ where: priorWhere }) : 0,
    readDemandTrends(db, { siteId, projectId, cutoff: now, includeAll: true }),
    readFirstPartyVoice(db, { siteId }),
    readPlanSearchObservations(db, { siteId, projectId, cutoff: now }),
    db.keyword.groupBy({ by: ["query"], where: metricsWhere }),
    db.page.groupBy({ by: ["url"], where: metricsWhere }),
    projectId ? lookupCompetitiveObservations(db, { siteId, projectId, cutoff: now }).then(planCompetition) : undefined,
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
      priorFindingCount,
      priorFindings: priorFindings.map((finding) => ({
        type: finding.type,
        theme: finding.theme,
        summary: finding.summary,
        createdAt: finding.createdAt.toISOString(),
      })),
      demandTrends,
      firstPartyVoice,
      searchObservations,
      competition,
      now,
    },
    requiredQuestions: options.requiredQuestions,
  };
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim())).map((entry) => entry.trim())
    : [];
}
