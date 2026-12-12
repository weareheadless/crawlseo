import type { PrismaClient } from "@prisma/client";

import { readDemandTrends, type DemandTrends } from "@/lib/research/trend-delta";

/**
 * The tenant-facing market research projection: one read that gives the platform's
 * Research window everything it draws — the plan it ran, the trends the engine
 * measured, the findings with their assessment and board link, the news those
 * findings came from, and which plan questions are still unanswered.
 *
 * This module is a projection, not a second research engine. Every number comes
 * from rows the engine already wrote: `ResearchRun.plan`, `ResearchFinding`,
 * `ResearchSource`, the `research_finding` evidence and its `EvidenceEdge` to an
 * `Opportunity`, and `readDemandTrends` over stored keyword evidence. Nothing is
 * inferred from query text and nothing is called out to a provider.
 *
 * Unknown stays unknown. A finding with no assessment is not "no action"; a plan
 * question with no finding is named as unanswered; every cap is counted in
 * `notes` rather than silently trimming the window.
 */

export const MARKET_FINDING_LIMIT_DEFAULT = 50;
export const MARKET_FINDING_LIMIT_MAX = 100;
export const MARKET_NEWS_LIMIT_DEFAULT = 25;
export const MARKET_NEWS_LIMIT_MAX = 50;
export const MARKET_NEWS_DAYS_DEFAULT = 60;
export const MARKET_NEWS_DAYS_MAX = 180;
/** Cited sources shown per finding. The rest are counted, never silently dropped. */
export const MARKET_SOURCES_PER_FINDING = 6;

export type MarketTrendForm = {
  query: string;
  direction: "rising" | "flat" | "falling";
  changePct: number | null;
  recentVolume: number | null;
  priorVolume: number | null;
  period: string | null;
  basis: "monthly_series" | "measurement_delta";
};

export type MarketOpportunity = {
  id: string;
  title: string;
  status: string;
  type: string;
};

export type MarketFinding = {
  id: string;
  runId: string;
  type: string;
  theme: string;
  summary: string;
  /** Owner-facing sentences written by the model; null on rows written before the field. */
  brief: string | null;
  implication: string | null;
  lens: string | null;
  questionId: string | null;
  primaryQuery: string | null;
  demandQueries: string[];
  confidence: number;
  sentiment: string | null;
  urgency: string | null;
  suggestedActionKind: string | null;
  createdAt: string | null;
  sources: Array<{
    id: string;
    provider: string;
    url: string;
    title: string | null;
    excerpt: string | null;
    publishedAt: string | null;
  }>;
  assessment: {
    outcome: string | null;
    readiness: string | null;
    rationale: string | null;
    change: string | null;
    opportunity: MarketOpportunity | null;
  };
};

export type MarketNewsItem = {
  id: string;
  runId: string;
  url: string;
  title: string | null;
  publisher: string | null;
  /** Why this item matters to this business, written by the model; null when none was written. */
  takeaway: string | null;
  /** One of news, opinion, competitor, regulation, data; null when none was written. */
  kind: string | null;
  publishedAt: string | null;
  query: string | null;
  questionId: string | null;
  lens: string | null;
  findingIds: string[];
  opportunity: MarketOpportunity | null;
};

export type MarketResearchOverview = {
  siteId: string;
  domain: string | null;
  projectId: string | null;
  latestRun: {
    id: string;
    title: string;
    kind: string;
    status: string;
    stage: string | null;
    startedAt: string | null;
    completedAt: string | null;
    model: string | null;
    costMicros: number;
    sourceCount: number;
    findingCount: number;
    planVersion: string | null;
  } | null;
  plan: {
    version: string | null;
    generatedAt: string | null;
    questions: Array<{
      id: string;
      lens: string;
      question: string;
      whyNow: string;
      decision: string;
      successMeasure: string;
      sources: string[];
      queries: string[];
      findingIds: string[];
      opportunityIds: string[];
    }>;
  } | null;
  trends: {
    rising: MarketTrendForm[];
    flat: MarketTrendForm[];
    falling: MarketTrendForm[];
    measured: number;
    withoutHistory: number;
    omitted: number;
    notes: string[];
  } | null;
  findings: MarketFinding[];
  news: MarketNewsItem[];
  coverage: {
    questions: number;
    answered: number;
    unanswered: Array<{ id: string; question: string; lens: string }>;
    findingsWithoutQuestion: number;
  };
  notes: string[];
};

type MarketDb = Pick<
  PrismaClient,
  "site" | "researchRun" | "researchFinding" | "researchSource" | "evidenceRecord" | "evidenceEdge" | "opportunity" | "rawProviderResponse"
>;

type FindingRow = {
  id: string;
  runId: string;
  type: string;
  theme: string;
  summary: string;
  brief: string | null;
  implication: string | null;
  lens: string | null;
  questionId: string | null;
  primaryQuery: string | null;
  demandQueries: string[];
  confidence: number;
  sentiment: string | null;
  urgency: string | null;
  suggestedActionKind: string | null;
  evidenceSourceIds: unknown;
  createdAt: Date;
};

type SourceRow = {
  id: string;
  runId: string;
  provider: string;
  url: string;
  title: string | null;
  excerpt: string | null;
  takeaway: string | null;
  kind: string | null;
  publishedAt: Date | null;
  retrievedAt: Date;
  metadata: unknown;
};

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    : [];
}

function iso(value: Date | null | undefined): string | null {
  return value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : null;
}

function finite(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseDecision(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    try {
      return asObject(JSON.parse(value) as unknown);
    } catch {
      return null;
    }
  }
  return asObject(value);
}

function trendForm(form: {
  query: string;
  direction: "rising" | "flat" | "falling";
  changePct: number | null;
  recentVolume: number | null;
  priorVolume: number | null;
  period: string | null;
  basis: "monthly_series" | "measurement_delta";
}): MarketTrendForm {
  return {
    query: form.query,
    direction: form.direction,
    changePct: form.changePct,
    recentVolume: form.recentVolume,
    priorVolume: form.priorVolume,
    period: form.period,
    basis: form.basis,
  };
}

function trendsBody(trends: DemandTrends): MarketResearchOverview["trends"] {
  return {
    rising: trends.rising.map(trendForm),
    flat: trends.flat.map(trendForm),
    falling: trends.falling.map(trendForm),
    measured: trends.measured,
    withoutHistory: trends.withoutHistory,
    omitted: trends.omitted,
    notes: trends.notes,
  };
}

function planOf(run: {
  plan: unknown;
  planVersion: string | null;
}): MarketResearchOverview["plan"] {
  const plan = asObject(run.plan);
  if (!plan) return null;
  const rawQuestions = Array.isArray(plan.questions) ? plan.questions : [];
  const questions = rawQuestions.flatMap((raw) => {
    const row = asObject(raw);
    const id = asString(row?.id);
    const question = asString(row?.question);
    const lens = asString(row?.lens);
    if (!row || !id || !question || !lens) return [];
    return [{
      id,
      lens,
      question,
      whyNow: asString(row.whyNow) ?? "",
      decision: asString(row.decision) ?? "",
      successMeasure: asString(row.successMeasure) ?? "",
      sources: stringList(row.sources),
      queries: stringList(row.queries),
      findingIds: [] as string[],
      opportunityIds: [] as string[],
    }];
  });
  return {
    version: run.planVersion,
    generatedAt: asString(plan.generatedAt),
    questions,
  };
}

/**
 * The site's market research window. Returns null only when the site itself does
 * not exist; a site with no run is an honest empty window (the platform shows it
 * as empty, not as an outage).
 */
export async function readMarketResearchOverview(
  db: MarketDb,
  input: {
    siteId: string;
    findingLimit?: number;
    newsLimit?: number;
    newsDays?: number;
    now?: Date;
  },
): Promise<MarketResearchOverview | null> {
  const site = await db.site.findUnique({
    where: { id: input.siteId },
    select: { id: true, domain: true, projectId: true, retiredAt: true },
  });
  if (!site) return null;

  const findingLimit = Math.max(1, Math.min(input.findingLimit ?? MARKET_FINDING_LIMIT_DEFAULT, MARKET_FINDING_LIMIT_MAX));
  const newsLimit = Math.max(1, Math.min(input.newsLimit ?? MARKET_NEWS_LIMIT_DEFAULT, MARKET_NEWS_LIMIT_MAX));
  const newsDays = Math.max(1, Math.min(input.newsDays ?? MARKET_NEWS_DAYS_DEFAULT, MARKET_NEWS_DAYS_MAX));
  const now = input.now ?? new Date();
  const notes: string[] = [];

  // A plan run is the unit the window shows. Without one, the newest completed run
  // is still the best available record; the plan block simply stays null.
  const runSelect = {
    id: true,
    title: true,
    kind: true,
    status: true,
    stage: true,
    startedAt: true,
    completedAt: true,
    model: true,
    costMicros: true,
    sourceCount: true,
    findingCount: true,
    planVersion: true,
    plan: true,
    projectId: true,
  } as const;

  const planRun = await db.researchRun.findFirst({
    where: { siteId: site.id, planVersion: { not: null } },
    orderBy: [{ completedAt: "desc" }, { startedAt: "desc" }, { id: "desc" }],
    select: runSelect,
  });
  const run = planRun ?? await db.researchRun.findFirst({
    where: { siteId: site.id, status: { in: ["COMPLETED", "PARTIAL"] } },
    orderBy: [{ completedAt: "desc" }, { startedAt: "desc" }, { id: "desc" }],
    select: runSelect,
  });

  let trends: MarketResearchOverview["trends"] = null;
  try {
    trends = trendsBody(await readDemandTrends(db, { siteId: site.id, projectId: site.projectId }));
  } catch (error) {
    notes.push(`Trends could not be read (${error instanceof Error ? error.message : "unknown error"}); no trend is shown.`);
  }

  if (!run) {
    notes.push("No completed research run yet: there is no plan, finding or news to show.");
    return {
      siteId: site.id,
      domain: site.domain,
      projectId: site.projectId,
      latestRun: null,
      plan: null,
      trends,
      findings: [],
      news: [],
      coverage: { questions: 0, answered: 0, unanswered: [], findingsWithoutQuestion: 0 },
      notes,
    };
  }

  const projectId = run.projectId ?? site.projectId;
  const plan = planOf(run);
  const questionIds = new Set((plan?.questions ?? []).map((question) => question.id));

  const [findingTotal, findingRows] = await Promise.all([
    db.researchFinding.count({ where: { runId: run.id } }),
    db.researchFinding.findMany({
      where: { runId: run.id },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: findingLimit,
      select: {
        id: true,
        runId: true,
        type: true,
        theme: true,
        summary: true,
        brief: true,
        implication: true,
        lens: true,
        questionId: true,
        primaryQuery: true,
        demandQueries: true,
        confidence: true,
        sentiment: true,
        urgency: true,
        suggestedActionKind: true,
        evidenceSourceIds: true,
        createdAt: true,
      },
    }),
  ]);
  if (findingTotal > findingRows.length) {
    notes.push(`Findings: showing ${findingRows.length} of ${findingTotal}; the rest are outside this window.`);
  }

  // One sources read for the run; each finding names the subset it cites.
  const runSources = await db.researchSource.findMany({
    where: { runId: run.id },
    select: {
      id: true,
      runId: true,
      provider: true,
      url: true,
      title: true,
      excerpt: true,
      takeaway: true,
      kind: true,
      publishedAt: true,
      retrievedAt: true,
      metadata: true,
    },
  });

  // Assessments and board links. Evidence rows are few per project and carry a
  // `findingId` in their dimensions; reading the project's research evidence once
  // avoids a query per finding (the shape is JSON, so the filter is done in code).
  const evidenceRows = projectId
    ? await db.evidenceRecord.findMany({
        where: { projectId, kind: "research_finding", supersededById: null },
        orderBy: { observedAt: "desc" },
        take: 2_000,
        select: { id: true, dimensions: true },
      })
    : [];
  const evidenceByFinding = new Map<string, { id: string; dimensions: Record<string, unknown> }>();
  const outcomesRank = (dimensions: Record<string, unknown>): number => {
    const outcome = asString(dimensions.recommendationOutcome);
    if (outcome === "assessment_failed" || outcome === "not_assessed" || outcome === "not_assessed_budget") return 0;
    return dimensions.recommendationDecisionJson ? 2 : 1;
  };
  for (const row of evidenceRows) {
    const dimensions = asObject(row.dimensions);
    const findingId = asString(dimensions?.findingId);
    if (!findingId) continue;
    const candidate = { id: row.id, dimensions: dimensions ?? {} };
    const existing = evidenceByFinding.get(findingId);
    // A retried assessment leaves the failed row in place; the successful row is
    // the one that describes the finding now. Prefer a decided row, then the newest.
    if (!existing || outcomesRank(candidate.dimensions) > outcomesRank(existing.dimensions)) {
      evidenceByFinding.set(findingId, candidate);
    }
  }
  const evidenceIds = [...evidenceByFinding.values()].map((entry) => entry.id);
  const edges = evidenceIds.length
    ? await db.evidenceEdge.findMany({
        where: { fromType: "evidence_record", fromId: { in: evidenceIds }, toType: "opportunity" },
        select: { fromId: true, toId: true },
      })
    : [];
  const opportunityIds = [...new Set(edges.map((edge) => edge.toId))];
  const opportunityRows = opportunityIds.length
    ? await db.opportunity.findMany({
        where: { projectId: projectId ?? undefined, id: { in: opportunityIds } },
        select: { id: true, title: true, status: true, type: true },
      })
    : [];
  const opportunities = new Map(opportunityRows.map((row) => [row.id, row]));
  const opportunityByEvidence = new Map<string, MarketOpportunity>();
  for (const edge of edges) {
    const opportunity = opportunities.get(edge.toId);
    if (opportunity && !opportunityByEvidence.has(edge.fromId)) {
      opportunityByEvidence.set(edge.fromId, {
        id: opportunity.id,
        title: opportunity.title,
        status: opportunity.status,
        type: opportunity.type,
      });
    }
  }

  const sourcesById = new Map(runSources.map((source) => [source.id, source]));
  let sourceDrops = 0;
  let assessmentFailures = 0;
  let unassessed = 0;
  let unbridged = 0;

  const findings: MarketFinding[] = findingRows.map((row: FindingRow) => {
    const citedIds = stringList(row.evidenceSourceIds);
    const cited = citedIds.length
      ? citedIds.flatMap((id) => {
          const source = sourcesById.get(id);
          return source ? [source] : [];
        })
      : runSources;
    if (cited.length > MARKET_SOURCES_PER_FINDING) {
      sourceDrops += cited.length - MARKET_SOURCES_PER_FINDING;
    }
    const evidence = evidenceByFinding.get(row.id);
    const dimensions = evidence?.dimensions ?? {};
    const outcome = asString(dimensions.recommendationOutcome) ?? "not_assessed";
    if (outcome === "assessment_failed") assessmentFailures += 1;
    if (outcome === "not_assessed" || outcome === "not_assessed_budget") unassessed += 1;
    if (!evidence) unbridged += 1;
    const decision = parseDecision(dimensions.recommendationDecisionJson);
    const reasons = Array.isArray(decision?.reasons)
      ? decision.reasons.filter((reason): reason is string => typeof reason === "string" && reason.trim().length > 0)
      : [];
    const premise = asObject(decision?.premise);
    return {
      id: row.id,
      runId: row.runId,
      type: row.type,
      theme: row.theme,
      summary: row.summary,
      brief: row.brief ?? null,
      implication: row.implication,
      lens: row.lens,
      questionId: row.questionId,
      primaryQuery: row.primaryQuery,
      demandQueries: stringList(row.demandQueries),
      confidence: row.confidence,
      sentiment: row.sentiment,
      urgency: row.urgency,
      suggestedActionKind: row.suggestedActionKind,
      createdAt: iso(row.createdAt),
      sources: cited.slice(0, MARKET_SOURCES_PER_FINDING).map((source) => ({
        id: source.id,
        provider: source.provider,
        url: source.url,
        title: source.title,
        excerpt: source.excerpt,
        publishedAt: iso(source.publishedAt),
      })),
      assessment: {
        outcome: asString(dimensions.recommendationOutcome),
        readiness: asString(decision?.readiness),
        rationale: reasons[0] ?? asString(premise?.rationale),
        change: asString(decision?.change),
        opportunity: evidence ? opportunityByEvidence.get(evidence.id) ?? null : null,
      },
    };
  });

  if (sourceDrops > 0) {
    notes.push(`Finding sources: ${sourceDrops} cited source(s) beyond ${MARKET_SOURCES_PER_FINDING} per finding are not shown.`);
  }
  if (unbridged > 0) {
    notes.push(`Assessment: ${unbridged} finding(s) have no evidence record yet, so no board link could be resolved.`);
  }
  if (assessmentFailures > 0) {
    notes.push(`Assessment: ${assessmentFailures} finding(s) failed assessment and are not on the board.`);
  }
  if (unassessed > 0) {
    notes.push(`Assessment: ${unassessed} finding(s) were not assessed.`);
  }

  // News: the plan runs' Google News sources inside the window. Scoping to plan
  // runs keeps the panel about this research, not every headline a weekly SEO run
  // happened to collect; a site without a plan falls back to its one run.
  const since = new Date(now.getTime() - newsDays * 86_400_000);
  const newsRows = await db.researchSource.findMany({
    where: {
      provider: "google_news_rss",
      run: planRun ? { siteId: site.id, planVersion: { not: null } } : { siteId: site.id, id: run.id },
    },
    orderBy: [{ publishedAt: "desc" }, { retrievedAt: "desc" }],
    take: 500,
    select: {
      id: true,
      runId: true,
      provider: true,
      url: true,
      title: true,
      excerpt: true,
      takeaway: true,
      kind: true,
      publishedAt: true,
      retrievedAt: true,
      metadata: true,
    },
  });
  const recentFindings = await db.researchFinding.findMany({
    where: { run: { siteId: site.id } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 500,
    select: { id: true, theme: true, questionId: true, lens: true, evidenceSourceIds: true },
  });
  const findingsBySource = new Map<string, typeof recentFindings>();
  for (const finding of recentFindings) {
    for (const sourceId of stringList(finding.evidenceSourceIds)) {
      const list = findingsBySource.get(sourceId) ?? [];
      list.push(finding);
      findingsBySource.set(sourceId, list);
    }
  }

  const seenNews = new Set<string>();
  let newsTooOld = 0;
  let newsDuplicates = 0;
  let newsOverCap = 0;
  const news: MarketNewsItem[] = [];
  for (const source of newsRows as SourceRow[]) {
    const at = source.publishedAt ?? source.retrievedAt;
    if (at.getTime() < since.getTime()) {
      newsTooOld += 1;
      continue;
    }
    if (seenNews.has(source.url)) {
      newsDuplicates += 1;
      continue;
    }
    if (news.length >= newsLimit) {
      newsOverCap += 1;
      continue;
    }
    seenNews.add(source.url);
    const metadata = asObject(source.metadata);
    const linkedFindings = findingsBySource.get(source.id) ?? [];
    const firstWithOpportunity = linkedFindings.find((finding) => {
      const evidence = evidenceByFinding.get(finding.id);
      return evidence ? opportunityByEvidence.has(evidence.id) : false;
    });
    const opportunity = firstWithOpportunity
      ? opportunityByEvidence.get(evidenceByFinding.get(firstWithOpportunity.id)!.id) ?? null
      : null;
    news.push({
      id: source.id,
      runId: source.runId,
      url: source.url,
      title: source.title,
      publisher: asString(metadata?.publisher),
      takeaway: source.takeaway ?? null,
      kind: source.kind ?? null,
      publishedAt: iso(source.publishedAt),
      query: asString(metadata?.query),
      questionId: firstWithOpportunity?.questionId ?? linkedFindings[0]?.questionId ?? null,
      lens: firstWithOpportunity?.lens ?? linkedFindings[0]?.lens ?? null,
      findingIds: linkedFindings.map((finding) => finding.id),
      opportunity,
    });
  }
  const newsDrops = newsTooOld + newsDuplicates + newsOverCap;
  notes.push(
    `News: ${newsDays}-day window, ${news.length} shown${newsDrops > 0 ? `; ${newsDrops} older, duplicate or over-cap result(s) excluded` : ""}.`,
  );

  // Coverage is computed from the plan and the findings that named a question.
  const findingsByQuestion = new Map<string, string[]>();
  let findingsWithoutQuestion = 0;
  for (const finding of findings) {
    if (!finding.questionId || !questionIds.has(finding.questionId)) {
      findingsWithoutQuestion += 1;
      continue;
    }
    const list = findingsByQuestion.get(finding.questionId) ?? [];
    list.push(finding.id);
    findingsByQuestion.set(finding.questionId, list);
  }
  let answered = 0;
  const unanswered: Array<{ id: string; question: string; lens: string }> = [];
  for (const question of plan?.questions ?? []) {
    const ids = findingsByQuestion.get(question.id) ?? [];
    question.findingIds = ids;
    const opportunityIdsForQuestion = new Set<string>();
    for (const id of ids) {
      const finding = findings.find((entry) => entry.id === id);
      if (finding?.assessment.opportunity) opportunityIdsForQuestion.add(finding.assessment.opportunity.id);
    }
    question.opportunityIds = [...opportunityIdsForQuestion];
    if (ids.length > 0) answered += 1;
    else unanswered.push({ id: question.id, question: question.question, lens: question.lens });
  }
  if (findingsWithoutQuestion > 0) {
    notes.push(`Coverage: ${findingsWithoutQuestion} finding(s) do not name a plan question.`);
  }

  return {
    siteId: site.id,
    domain: site.domain,
    projectId,
    latestRun: {
      id: run.id,
      title: run.title,
      kind: run.kind,
      status: run.status,
      stage: run.stage,
      startedAt: iso(run.startedAt),
      completedAt: iso(run.completedAt),
      model: run.model,
      costMicros: Number(run.costMicros ?? 0),
      sourceCount: run.sourceCount,
      findingCount: run.findingCount,
      planVersion: run.planVersion,
    },
    plan,
    trends,
    findings,
    news,
    coverage: {
      questions: plan?.questions.length ?? 0,
      answered,
      unanswered,
      findingsWithoutQuestion,
    },
    notes,
  };
}
