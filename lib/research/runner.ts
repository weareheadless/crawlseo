import { Prisma, type PrismaClient } from "@prisma/client";
import { db } from "@/lib/db";
import { fetchBuyerVoiceSources } from "@/lib/research/providers/buyer-voice";
import type { ResearchProviderSource } from "@/lib/research/providers/types";
import { fetchGoogleNewsRssSearch } from "@/lib/research/providers/google-news-rss";
import { fetchDataForSeoCompetitorSources } from "@/lib/research/providers/dataforseo-competitor";
import { loadStoredCompetitorSources } from "@/lib/research/providers/stored-competitor-sources";
import { resolveDataForSeoLocale } from "@/lib/dataforseo/client";
import { normalizeQuery } from "@/lib/funnel/cluster-resolver";
import {
  createResearchAction,
  createResearchFinding,
  researchMonthBounds,
  saveResearchSources,
  reusableResearchSources,
  claimResearchDispatch,
  releaseResearchDispatch,
} from "@/lib/research/service";
import { createAgentTaskForAction } from "@/lib/agent-tasks/service";
import { isSupersededByExternalAuthority } from "@/lib/research/execution-authority";
import { generateDraftForAction, generateWixBlogUpdateDraftForAction } from "@/lib/research/content";
import { isWixBlogTarget } from "@/lib/agent-tasks/targets";
import { autoAgentDecision } from "@/lib/research/automation";
import { reclassifyUnstableActionTargets } from "@/lib/editorial/action-policy";
import { synthesizeResearch } from "@/lib/research/synthesizer";
import { synthesizeNewsTakes, collectNewsTakeCandidates, type NewsTakesOutcome } from "@/lib/research/news-takes";
import {
  buildResearchPlan,
  plannedQueries,
  readStoredResearchPlan,
  RESEARCH_PLAN_SCHEMA_VERSION,
  type ResearchPlanSignals,
} from "@/lib/research/plan";
import { loadResearchPlanInput } from "@/lib/research/plan-context";
import { summarisePlanSignals } from "@/lib/research/trend-delta";
import { ensureBusinessKnowledge } from "@/lib/projects/business-knowledge-extract";
import { buildSiteBrief } from "@/lib/site/brief";
import { proposeKnowledgeFromResearch, type KnowledgeProposalResult } from "@/lib/research/knowledge-proposal";
import { buildPageInventory } from "@/lib/research/page-inventory";
import { assessCoverage, type CoveragePage } from "@/lib/research/page-coverage";
import { verifySiteClaim } from "@/lib/research/site-claims";
import type { CoverageAssessment } from "@/lib/funnel/decision";
import { countryFromText } from "@/lib/site/context";
import { emitConnectorEvent } from "@/lib/connectors/events";
import { sourceRecencyIssue } from "@/lib/research/quality";
import { bridgeFindingsToEvidence } from "@/lib/research/finding-evidence";
import { reassessProjectRecommendations } from "@/lib/recommendation/reassess";
import { AnalysisLedger } from "@/lib/recommendation/ledger";

function json(value: unknown): Prisma.InputJsonValue {
  return value as Prisma.InputJsonValue;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
    : [];
}

export function researchCompletionStatus(sourceErrors: string[], savedSourceCount: number): "COMPLETED" | "PARTIAL" {
  return sourceErrors.length > 0 || savedSourceCount === 0 ? "PARTIAL" : "COMPLETED";
}

function excludedUrl(raw: string, exclusions: string[]): boolean {
  try {
    const host = new URL(raw).hostname.toLowerCase().replace(/\.$/, "");
    return exclusions.some((value) => {
      const candidate = value.toLowerCase().replace(/^https?:\/\//, "").replace(/\/$/, "");
      return candidate.startsWith(".") ? host.endsWith(candidate) : host === candidate || host.endsWith(`.${candidate}`);
    });
  } catch { return true; }
}

export async function automateRunActions(input: {
  runId: string;
  siteDomain: string;
  autoDraft: boolean;
  autoAgent: boolean;
  hasDelivery: boolean;
  connectorExecutor?: string | null;
}) {
  const actions = await db.researchAction.findMany({
    where: {
      runId: input.runId,
      status: { notIn: ["DISMISSED", "VERIFIED", "FULFILLED", "FAILED"] },
    },
    orderBy: [{ priority: "desc" }, { createdAt: "asc" }],
    include: {
      _count: { select: { drafts: true } },
      agentTasks: {
        where: { status: { notIn: ["CLOSED", "COMPLETED", "FAILED", "CANCELLED"] } },
        select: { id: true, status: true },
      },
    },
  });

  const drafts: Array<{ actionId: string; status: string; draftId?: string; reason?: string; error?: string }> = [];
  const agentTasks: Array<{ actionId: string; status: string; taskId?: string; reason?: string; error?: string }> = [];
  const skipped: Array<{ actionId: string; reason: string }> = [];

  for (const action of actions) {
    let status = action.status;

    if (input.connectorExecutor && input.connectorExecutor !== "crawlseo-agent") {
      if (input.connectorExecutor === "weareheadless" && (input.autoDraft || input.autoAgent)) {
        if (action.preparationStatus !== "NONE") {
          skipped.push({ actionId: action.id, reason: `preparation_already_${String(action.preparationStatus).toLowerCase()}` });
          continue;
        }
        const becameEligible = await db.$transaction(async (tx) => {
          const updated = await tx.researchAction.updateMany({
            where: { id: action.id, revision: action.revision, preparationStatus: "NONE" },
            data: { preparationStatus: "ELIGIBLE" },
          });
          if (updated.count !== 1) return false;
          if (action.projectId) await emitConnectorEvent(tx, { projectId: action.projectId, siteId: action.siteId,
            actionId: action.id, actionRevision: action.revision, type: "preparation.eligible",
            payload: { actionId: action.id, revision: action.revision, source: "research-policy" } });
          return true;
        });
        if (!becameEligible) skipped.push({ actionId: action.id, reason: "preparation_state_changed" });
      } else {
        skipped.push({ actionId: action.id, reason: "site_has_another_active_executor" });
      }
      continue;
    }

    // AUTOMATIC authorizes bounded preparation eligibility only. It never
    // substitutes for the owner's approval of the exact candidate/effect.
    if (action.status === "PROPOSED" && action.automationMode === "AUTOMATIC") {
      const becameEligible = await db.$transaction(async (tx) => {
        const updated = await tx.researchAction.updateMany({
          where: { id: action.id, revision: action.revision, status: "PROPOSED", preparationStatus: "NONE" },
          data: { preparationStatus: "ELIGIBLE" },
        });
        if (updated.count !== 1) return false;
        if (action.projectId) await emitConnectorEvent(tx, { projectId: action.projectId, siteId: action.siteId,
          actionId: action.id, actionRevision: action.revision, type: "preparation.eligible",
          payload: { actionId: action.id, revision: action.revision, source: "automatic-research-policy" } });
        return true;
      });
      if (!becameEligible) skipped.push({ actionId: action.id, reason: "preparation_state_changed" });
      else skipped.push({ actionId: action.id, reason: "eligible_for_connector_preparation_owner_approval_required" });
      continue;
    }

    if (input.autoDraft) {
      if (action._count.drafts > 0) {
        drafts.push({ actionId: action.id, status: "skipped", reason: "draft_exists" });
      } else if (!["PROPOSED", "APPROVED", "DRAFTING"].includes(status)) {
        drafts.push({ actionId: action.id, status: "skipped", reason: "not_ready" });
      } else {
        try {
          const draft = isWixBlogTarget(action.targetUrl)
            ? await generateWixBlogUpdateDraftForAction(
                action.id,
                "Generated automatically from the site research policy. Review the draft and its evidence before publishing.",
              )
            : await generateDraftForAction(
                action.id,
                "Generated automatically from the site research policy. Review the draft and its evidence before publishing.",
                // A new page has no body to diagnose, so write page copy rather
                // than a page_update brief.
                { requireApproval: false, forceArticle: !action.targetUrl },
              );
          drafts.push({ actionId: action.id, status: "created", draftId: draft.id });
          status = "DRAFT_READY";
        } catch (error) {
          drafts.push({
            actionId: action.id,
            status: "failed",
            error: error instanceof Error ? error.message.slice(0, 240) : "draft generation failed",
          });
        }
      }
    }

    if (!input.autoAgent) continue;

    const decision = autoAgentDecision({
      targetUrl: action.targetUrl,
      format: action.format,
      status,
      source: action.source,
      kind: action.kind,
      hasOpenTask: action.agentTasks.length > 0,
      hasDelivery: input.hasDelivery,
    });
    if (!decision.eligible) {
      skipped.push({ actionId: action.id, reason: decision.reason });
      continue;
    }

    try {
      await db.researchAction.update({ where: { id: action.id }, data: { preparationStatus: "QUEUED" } });
      const task = await createAgentTaskForAction(
        action.id,
        "Created automatically by the site research policy. Review the evidence and run the agent when ready.",
      );
      agentTasks.push({ actionId: action.id, status: "created", taskId: task.id });
    } catch (error) {
      agentTasks.push({
        actionId: action.id,
        status: "failed",
        error: error instanceof Error ? error.message.slice(0, 240) : "agent task creation failed",
      });
    }
  }

  return { drafts, agentTasks, skipped };
}

/**
 * Whether the latest crawl covered the whole known site.
 *
 * A crawl that reached its page cap, or that was blocked on part of the site, is a
 * sample. A sample can find a page; it cannot prove one does not exist.
 */
async function crawlCoversWholeSite(
  db: PrismaClient,
  siteId: string,
  crawlId: string | null
): Promise<boolean> {
  if (!crawlId) return false;
  const crawl = await db.crawl.findUnique({ where: { id: crawlId }, select: { pagesFound: true, maxPages: true } });
  if (!crawl) return false;
  if (crawl.maxPages > 0 && crawl.pagesFound >= crawl.maxPages) return false;
  const blocked = await db.auditPage.count({
    where: { crawlId, OR: [{ statusCode: { gte: 400 } }, { statusCode: 429 }] },
  });
  return blocked === 0;
}

export async function runResearchRun(runId: string) {
  const run = await db.researchRun.findUnique({
    where: { id: runId },
    include: {
      site: {
        select: {
          id: true,
          domain: true,
          projectId: true,
          project: { select: { researchBudgetTimeZone: true } },
          connectorBinding: { select: { executor: true, status: true } },
          researchPolicy: { select: { autoDraft: true, autoAgent: true, maxSources: true, monthlyBudget: true,
            goals: true, recencyDays: true, revision: true, enabled: true, providers: true } },
          siteProfile: { select: { constraints: true } },
          siteDeliveryConfig: { select: { enabled: true } },
        },
      },
      findings: { select: { id: true } },
    },
  });
  if (!run) throw new Error("Research run not found");
  // Project-scoped runs (prelaunch) have no site and use their own runner.
  if (!run.site) throw new Error("RESEARCH_RUN_SITE_REQUIRED");
  const site = run.site;
  if (run.status === "COMPLETED" || run.status === "PARTIAL") return run;

  const { start: monthStart, end: monthEnd } = researchMonthBounds(
    new Date(), site.project?.researchBudgetTimeZone ?? "UTC",
  );
  const currentMonthRuns = await db.researchRun.count({
    where: { siteId: site.id, createdAt: { gte: monthStart, lt: monthEnd } },
  });
  if (currentMonthRuns > Math.max(0, site.researchPolicy?.monthlyBudget ?? 9)) {
    await db.researchRun.update({
      where: { id: run.id },
      data: { status: "FAILED", errorCode: "MONTHLY_RESEARCH_BUDGET_EXCEEDED", completedAt: new Date() },
    });
    throw new Error("Monthly research task budget is exhausted; this queued run was not dispatched");
  }

  const currentPolicy = site.researchPolicy;
  // A queued run is fenced on the policy revision and the tenant's on/off switch.
  // It is not fenced on which providers the run asked for: the policy's provider
  // list is a default, and refusing a supported provider here silently narrowed
  // the analysis for whole tenants.
  if (currentPolicy && (run.policyRevision !== currentPolicy.revision || currentPolicy.enabled === false)) {
    const errorCode = currentPolicy.enabled === false ? "RESEARCH_POLICY_DISABLED" : "RESEARCH_POLICY_CHANGED";
    await db.researchRun.update({ where: { id: run.id }, data: {
      status: "FAILED", errorCode, completedAt: new Date(),
    } });
    throw new Error(currentPolicy.enabled === false
      ? "Research was disabled before this queued run could be dispatched"
      : "Research policy changed before this queued run could be dispatched; create a fresh run");
  }

  const dispatchAllowed = await db.$transaction(async (tx) => {
    if (site.projectId) await tx.$queryRaw`SELECT "id" FROM "Project" WHERE "id" = ${site.projectId} FOR UPDATE`;
    await tx.$queryRaw`SELECT "id" FROM "Site" WHERE "id" = ${site.id} FOR UPDATE`;
    await tx.$queryRaw`SELECT "id" FROM "ResearchPolicy" WHERE "siteId" = ${site.id} FOR UPDATE`;
    const latestPolicy = await tx.researchPolicy.findUnique({ where: { siteId: site.id }, select: { enabled: true } });
    if (latestPolicy?.enabled === false) {
      await tx.researchRun.updateMany({
        where: { id: run.id, status: { in: ["QUEUED", "RUNNING"] } },
        data: { status: "FAILED", errorCode: "RESEARCH_POLICY_DISABLED", completedAt: new Date() },
      });
      return false;
    }
    const claimed = await tx.researchRun.updateMany({
      where: { id: run.id, status: { in: ["QUEUED", "RUNNING"] } },
      data: { status: "RUNNING", startedAt: run.startedAt ?? new Date(), errorCode: null, completedAt: null },
    });
    return claimed.count === 1;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  if (!dispatchAllowed) return (await db.researchRun.findUnique({ where: { id: run.id } })) ?? run;

  try {
    // Business facts are a precondition, not an optional input: without them the
    // synthesis can only produce findings that fit any site in the market. Extract
    // once from the site's own pages when the project has none, and fail the run
    // with a named reason rather than reporting a thin analysis as complete.
    const knowledge = run.projectId
      ? await ensureBusinessKnowledge(db, { projectId: run.projectId, siteId: site.id })
      : null;

    const brief = run.brief as Record<string, unknown>;
    const topics = stringList(run.topics);
    const effectiveTopics = topics.length > 0 ? topics : stringList(brief.topics);
    if (effectiveTopics.length === 0) throw new Error("Research run has no topics");

    const providers = stringList(run.providerSet);
    const useNews = providers.includes("news");
    const useCompetitor = providers.includes("competitor");
    // A retry has the same persisted kind and trigger. The monthly bundle,
    // not a scheduled market run, owns paid competitor acquisition.
    const scheduledMarket = run.kind === "MARKET" && run.trigger === "SCHEDULED";
    // `reddit` and `voice` are accepted names for the buyer-voice provider: a
    // policy written before the replacement must not become an unsupported
    // provider just because the provider behind it got better.
    const unsupportedProviders = providers.filter((provider) =>
      provider !== "reddit" && provider !== "voice" && provider !== "buyer_voice"
      && provider !== "news" && provider !== "competitor");
    const collected = new Map<string, ResearchProviderSource>();
    const addCollected = (source: ResearchProviderSource) => {
      const previous = collected.get(source.contentHash);
      const oldMeta = previous?.metadata ?? {};
      const newMeta = source.metadata ?? {};
      const queryKeys = [...new Set([
        ...(Array.isArray(oldMeta.query_keys) ? oldMeta.query_keys.filter((item): item is string => typeof item === "string") : []),
        ...(typeof oldMeta.query === "string" ? [oldMeta.query] : []),
        ...(Array.isArray(newMeta.query_keys) ? newMeta.query_keys.filter((item): item is string => typeof item === "string") : []),
        ...(typeof newMeta.query === "string" ? [newMeta.query] : []),
      ].map((query) => query.trim().toLowerCase()).filter(Boolean))];
      collected.set(source.contentHash, { ...source, metadata: { ...oldMeta, ...newMeta, query_keys: queryKeys } });
    };
    const sourceErrors: string[] = unsupportedProviders.map((provider) => provider === "web"
      ? "web: general web search is not implemented; Google News RSS is available through the news provider"
      : `${provider}: provider is not implemented; no results were reported for this capability`);
    // The brief may target a market explicitly; otherwise the site's own context
    // answers, and a site with no language fails loudly instead of running in
    // English. One read supplies both the run's locale and the synthesis prompt.
    const siteBrief = await buildSiteBrief(db, site.id);
    const language = typeof brief.language === "string" && brief.language.trim() ? brief.language : siteBrief.language;
    const market = typeof brief.market === "string" && brief.market.trim() ? brief.market : (siteBrief.market ?? "");
    // Keyword and SERP data follow the audience, not the office. A Tulum agency
    // selling to US buyers is measured in en/US even though the business and its
    // market are Mexican.
    const country = siteBrief.audienceCountry ?? countryFromText(market) ?? siteBrief.country;
    const constraints = site.siteProfile?.constraints && typeof site.siteProfile.constraints === "object" && !Array.isArray(site.siteProfile.constraints)
      ? site.siteProfile.constraints as Record<string, unknown> : {};
    const exclusions = stringList(constraints.exclusions ?? constraints.excludedTopics).slice(0, 100);
    const excludedDomains = stringList(constraints.excludedDomains).slice(0, 100);
    // The plan is the run's first stage: it decides the questions and the query
    // set before any paid source is called. It is stored on the run, so a retry
    // reuses it instead of paying for a second plan, and an operator can read
    // what the run intended to learn. A plan that cannot be produced fails the
    // run before collection; there is no topic-expansion fallback.
    const requiredQuestions = stringList(brief.questions);
    const storedPlan = readStoredResearchPlan(run.plan);
    let plan = storedPlan;
    let planModel: string | null = null;
    let planDropped: string[] = [];
    // The signals the plan was built from, kept for the run report: a run whose
    // plan saw no trend or no first-party voice says so instead of reading like a
    // plan that had both.
    let planSignals: ResearchPlanSignals | null = null;
    if (!plan) {
      try {
        const planInput = await loadResearchPlanInput(site.id, {
          brief: siteBrief,
          requiredQuestions,
        });
        planSignals = planInput.signals;
        const planned = await buildResearchPlan(planInput);
        plan = planned.plan;
        planModel = planned.model;
        planDropped = planned.dropped;
        await db.researchRun.update({
          where: { id: run.id },
          data: {
            plan: json(plan),
            planVersion: RESEARCH_PLAN_SCHEMA_VERSION,
            stage: "planned",
            model: planned.model,
          },
        });
      } catch (error) {
        throw new Error(`RESEARCH_PLAN_FAILED: ${error instanceof Error ? error.message : "the plan could not be produced"}`);
      }
    } else {
      await db.researchRun.update({ where: { id: run.id }, data: { stage: "planned" } });
    }

    const planned = plannedQueries(plan, exclusions);
    const queryPlan = planned.queries;
    if (!queryPlan.length) throw new Error("RESEARCH_PLAN_NO_QUERIES: every planned query was removed by an exclusion");
    const voiceQuestions = plan.questions.filter((question) =>
      question.lens === "voice" || question.sources.includes("community"));
    const newsQueries = queryPlan.filter((item) => item.sources.includes("news"));
    const competitorQueries = queryPlan.filter((item) => item.sources.includes("competitor"));
    // The plan decides which questions use which source. A provider the policy
    // enables runs only where the plan asks for it; a skip is recorded rather
    // than spending a call on a question the plan gave to another source.
    const providerNotes: string[] = [];
    // What the plan itself was given, in one line each: the trend comparison it
    // could use and whether the site's own words were there. Both are already
    // counted by the readers; the report repeats the count, not the content.
    if (planSignals) providerNotes.push(...summarisePlanSignals(planSignals));
    if (useNews && newsQueries.length === 0) {
      providerNotes.push("news: no plan question names the news source; no news queries were dispatched");
    }
    if (useCompetitor && competitorQueries.length === 0) {
      providerNotes.push("competitor: no plan question names the competitor source; no competitor queries were dispatched");
    }
    // `web` is explicitly reported unsupported above; never relabel news RSS
    // results as general web research.
    // Only the news feed is dispatched per query; buyer voice and competitor are
    // one collection each for the whole plan.
    const requestCount = useNews ? newsQueries.length : 0;
    // Buyer voice does not need a SERP locale; competitor evidence does.
    // The remote catalog is only needed by the direct collection path.
    const competitorLocale = !scheduledMarket && useCompetitor && competitorQueries.length > 0 && run.projectId
      ? await resolveDataForSeoLocale(run.projectId, language, country).catch(() => null)
      : null;
    const recencyDays = Math.max(1, Math.min(run.recencyDays, site.researchPolicy?.recencyDays ?? run.recencyDays, 730));
    const reuseScope = { siteId: site.id, recencyDays, excludedDomains };
    const reusable = run.projectId && useNews && newsQueries.length > 0
      ? await reusableResearchSources({
          projectId: run.projectId, ...reuseScope, provider: "google_news_rss", queries: newsQueries.map((item) => item.query),
        })
      : [];
    const reusedQueries = new Set(reusable.map((source) => `${source.provider}:${normalizeQuery(String(source.metadata?.query ?? ""))}`));
    for (const source of reusable) addCollected(source);
    const heldClaims: Array<{ provider: string; query: string; owner: string }> = [];
    const dispatchClaimed = async (provider: string, topic: string, fetchSources: () => Promise<ResearchProviderSource[]>) => {
      if (!run.projectId || reusedQueries.has(`${provider}:${normalizeQuery(topic)}`)) return null;
      const deadline = Date.now() + 30_000;
      const cacheInput = { ...reuseScope, projectId: run.projectId, provider, queries: [topic] };
      while (Date.now() < deadline) {
        const owner = await claimResearchDispatch(run.projectId, site.id, provider, topic);
        if (owner) {
          const cachedAfterClaim = await reusableResearchSources(cacheInput);
          if (cachedAfterClaim.length) {
            await releaseResearchDispatch(run.projectId, site.id, provider, topic, owner);
            for (const source of cachedAfterClaim) addCollected(source);
            reusedQueries.add(`${provider}:${normalizeQuery(topic)}`);
            return null;
          }
          heldClaims.push({ provider, query: topic, owner });
          return await fetchSources();
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
        const found = await reusableResearchSources(cacheInput);
        if (found.length) {
          for (const source of found) addCollected(source);
          reusedQueries.add(`${provider}:${normalizeQuery(topic)}`);
          return null;
        }
      }
      throw new Error("Timed out waiting for concurrent research dispatch");
    };
    let requestIndex = 0;
    // A provider that refuses this host (403) or rate-limits it (429) refuses the
    // next query too. Record it once and stop calling it, instead of filling the
    // run report with five copies of the same failure.
    const unavailable = new Set<string>();
    const recordProviderError = (provider: string, error: unknown, fallback: string) => {
      const message = error instanceof Error ? error.message : fallback;
      sourceErrors.push(`${provider}: ${message}`);
      if (/\b(403|429)\b/.test(message)) unavailable.add(provider);
    };

    await db.researchRun.update({ where: { id: run.id }, data: { stage: "collecting" } }).catch(() => undefined);
    for (const item of newsQueries) {
      const topic = item.query;
      if (useNews && !unavailable.has("news") && !reusedQueries.has(`google_news_rss:${normalizeQuery(topic)}`)) {
        try {
          const sources = await dispatchClaimed("google_news_rss", topic, () => fetchGoogleNewsRssSearch({
            query: topic,
            language,
            // The feed needs a `gl` edition; the provider owns that fallback.
            country: country ?? undefined,
            limit: 10,
          }));
          for (const source of sources ?? []) addCollected({ ...source,
            metadata: {
              ...source.metadata,
              query: topic,
              question_id: item.questionId,
              lens: item.lens,
              retrieved_at: new Date().toISOString(),
            } });
        } catch (error) {
          recordProviderError("news", error, "Google News RSS failed");
        }
        requestIndex += 1;
        if (requestIndex < requestCount) await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
    }

    // Buyer voice comes from review sites, Q&A, trade forums and Reddit through
    // the host's DeepSeek research account. A Reddit result is a pointer, never
    // a thread; every other source records whether it was search text or a page
    // read, so the synthesizer can tell a citation from a quote.
    if (voiceQuestions.length > 0) {
      try {
        const voice = await fetchBuyerVoiceSources({
          questions: voiceQuestions.map((question) => ({
            id: question.id,
            lens: question.lens,
            question: question.question,
            sources: question.sources,
            queries: question.queries,
          })),
          language,
          market: market || null,
          ownDomain: site.domain,
          excludedDomains,
        });
        for (const source of voice.sources) addCollected(source);
        providerNotes.push(...voice.notes);
        // Zero is a real answer: no citable buyer voice ranked, not proof that
        // nobody has the problem.
        if (voice.sources.length === 0) {
          providerNotes.push("buyer_voice: no review, Q&A or forum page ranked for these questions");
        }
      } catch (error) {
        recordProviderError("buyer_voice", error, "Buyer-voice search failed");
      }
    }

    let storedCompetitors: Awaited<ReturnType<typeof loadStoredCompetitorSources>> | null = null;
    let competitorReuseIssue: string | null = null;
    if (useCompetitor && competitorQueries.length > 0) {
      if (scheduledMarket) {
        if (!run.projectId || run.projectId !== site.projectId) {
          competitorReuseIssue = "no matching site/project scope for stored evidence";
        } else {
          try {
            storedCompetitors = await loadStoredCompetitorSources(db, {
              projectId: run.projectId,
              siteId: site.id,
              domain: site.domain,
              queries: competitorQueries.map((item) => item.query),
              // Do not substitute the office's country for an unknown audience.
              country: siteBrief.audienceCountry ?? countryFromText(market),
              language,
              recencyDays,
            });
            if (!storedCompetitors.locale) competitorReuseIssue = "no locally mapped audience market and language";
            for (const source of storedCompetitors.sources) addCollected(source);
          } catch {
            competitorReuseIssue = "stored competitor evidence could not be read";
          }
        }
      } else if (!competitorLocale) {
        sourceErrors.push("competitor: DataForSEO locale could not be resolved; no competitor evidence was collected");
      } else {
        try {
          const sources = await fetchDataForSeoCompetitorSources({
            projectId: run.projectId!,
            queries: competitorQueries.map((item) => item.query),
            domain: site.domain,
            languageCode: competitorLocale.languageCode,
            locationCode: competitorLocale.locationCode,
            // Paid calls keep their payload and cost for provenance.
            db: db as never,
          });
          for (const source of sources) addCollected(source);
        } catch (error) {
          sourceErrors.push(`competitor: ${error instanceof Error ? error.message : "DataForSEO competitor lookup failed"}`);
        }
      }
    }

    const maxSources = Math.max(1, Math.min(site.researchPolicy?.maxSources ?? 30, 100));
    const collectedSources = [...collected.values()];
    const qualityFiltered = collectedSources.filter((source) => !excludedUrl(source.url, excludedDomains));
    const policyRecency = site.researchPolicy?.recencyDays ?? run.recencyDays;
    const effectiveRecencyDays = Math.max(1, Math.min(run.recencyDays, policyRecency, 730));
    const recencyIssues = qualityFiltered.map((source) => sourceRecencyIssue(source.publishedAt, effectiveRecencyDays));
    const recencyRejections = { missing_date: 0, invalid_date: 0, future_date: 0, stale: 0 };
    for (const issue of recencyIssues) if (issue) recencyRejections[issue] += 1;
    const freshFiltered = qualityFiltered.filter((_, index) => recencyIssues[index] === null);
    // Preserve competitor evidence ahead of social/news volume at the source cap.
    const PROVIDER_PRIORITY: Record<string, number> = {
      dataforseo_labs: 0,
      dataforseo_serp: 1,
      buyer_voice: 2,
      google_news_rss: 3,
      reddit_serp: 4,
    };
    const prioritised = freshFiltered
      .map((source, index) => ({ source, index }))
      .sort((a, b) => (PROVIDER_PRIORITY[a.source.provider] ?? 9) - (PROVIDER_PRIORITY[b.source.provider] ?? 9) || a.index - b.index)
      .map((entry) => entry.source);
    const boundedSources = prioritised.slice(0, maxSources);
    const competitorCoverage = scheduledMarket && useCompetitor && competitorQueries.length > 0 ? (() => {
      const included = new Set(boundedSources
        .filter((source) => source.provider === "dataforseo_serp")
        .map((source) => normalizeQuery(String(source.metadata?.query ?? ""))));
      const available = new Set((storedCompetitors?.sources ?? [])
        .map((source) => normalizeQuery(String(source.metadata?.query ?? ""))));
      const queries = new Map(competitorQueries.map(({ query }) => [normalizeQuery(query), query]));
      const reused: string[] = [];
      const noCompetitorAhead: Array<{ query: string; evidence_ids: string[] }> = [];
      const deferred: Array<{ query: string; reason: string }> = [];
      for (const [key, query] of queries) {
        const negative = storedCompetitors?.noCompetitorAhead.get(key);
        if (included.has(key)) reused.push(query);
        else if (negative && !available.has(key)) noCompetitorAhead.push({ query, evidence_ids: negative });
        else deferred.push({
          query,
          reason: competitorReuseIssue ?? (available.has(key)
            ? "stored observations were excluded by source policy or cap"
            : "no fresh, attributable site evidence for this query and locale"),
        });
      }
      providerNotes.push(`competitor: ${reused.length} query(s) reused; ${noCompetitorAhead.length} measured with none ahead; ${deferred.length} deferred; no DataForSEO purchase dispatched`);
      if (deferred.length) {
        sourceErrors.push(`competitor: ${deferred.length} of ${queries.size} planned query(s) deferred; no paid acquisition outside the monthly bundle`);
      }
      return { locale: storedCompetitors?.locale ?? null, reused, no_competitor_ahead: noCompetitorAhead, deferred };
    })() : null;
    if (process.env.RESEARCH_SOURCE_DEBUG === "1") {
      const count = (rows: typeof boundedSources) => rows.reduce((acc: Record<string, number>, row) => {
        acc[row.provider] = (acc[row.provider] ?? 0) + 1;
        return acc;
      }, {});
      console.log(`[research] sources collected=${collectedSources.length} fresh=${freshFiltered.length} bounded=${boundedSources.length}`, JSON.stringify(count(boundedSources)), JSON.stringify(recencyRejections));
    }
    const savedSources = await saveResearchSources(
      run.id,
      boundedSources.map((source) => ({
        provider: source.provider,
        url: source.url,
        title: source.title,
        author: source.author,
        community: source.community,
        publishedAt: source.publishedAt,
        excerpt: source.excerpt,
        contentHash: source.contentHash,
        language: source.language,
        metadata: source.metadata,
      })),
    );
    for (const claim of heldClaims) await releaseResearchDispatch(run.projectId!, site.id, claim.provider, claim.query, claim.owner);

    const existingFindings = await db.researchFinding.findMany({
      where: { runId: run.id },
      select: { id: true },
    });

    // A site that handed owner work to an external executor through a sibling
    // site for the same domain must not emit a second set of Actions.
    const supersededByExternalAuthority = await isSupersededByExternalAuthority(site.id);
    let synthesis: Awaited<ReturnType<typeof synthesizeResearch>> | null = null;
    const actionIds: string[] = [];
    // One analysis budget for this run: new findings and existing-finding
    // reassessment share it, so a second lane cannot bypass the ceiling.
    const analysisLedger = new AnalysisLedger();
    if (existingFindings.length === 0 && savedSources.length > 0) {
      const latestCrawl = await db.crawl.findFirst({
        where: { siteId: site.id, status: "COMPLETED" },
        orderBy: { finishedAt: "desc" },
        select: { id: true },
      });
      // Sample by page type, not by content score: a detail-page template always
      // outscores the hub that links to it, so the top-30 by score showed the model
      // one page type and it reported the site's other types as missing.
      const inventory = latestCrawl
        ? buildPageInventory(
            await db.auditPage.findMany({
              where: { crawlId: latestCrawl.id },
              select: { url: true, contentScore: true },
            })
          )
        : null;

      // Every page of the latest crawl, with its text, so a claim about what the
      // site answers can be checked against content rather than a URL sample.
      const coveragePages: CoveragePage[] = latestCrawl
        ? (await db.auditPage.findMany({
            where: { crawlId: latestCrawl.id },
            select: { url: true, title: true, contentText: true, statusCode: true, indexable: true },
          })).map((page) => ({
            url: page.url,
            title: page.title,
            contentText: page.contentText ?? null,
            unavailableReason: page.statusCode !== 200
              ? `HTTP ${page.statusCode}`
              : page.contentText
                ? null
                : "no text extracted",
          }))
        : [];
      const crawlCoverageComplete = await crawlCoversWholeSite(db, site.id, latestCrawl?.id ?? null);
      const coverageCache = new Map<string, CoverageAssessment[]>();
      const coverageFor = (statement: string): CoverageAssessment[] => {
        const cached = coverageCache.get(statement);
        if (cached) return cached;
        const assessed = assessCoverage({ statement }, coveragePages);
        coverageCache.set(statement, assessed);
        return assessed;
      };

      await db.researchRun.update({ where: { id: run.id }, data: { stage: "synthesizing" } }).catch(() => undefined);
      synthesis = await synthesizeResearch({
        // The run may narrow the market or the audience; the facts and goals come
        // from the same site read every other analysis path uses.
        brief: {
          ...siteBrief,
          language,
          market: market || siteBrief.market,
          audience: typeof brief.audience === "string" && brief.audience.trim() ? brief.audience : siteBrief.audience,
          topics: effectiveTopics,
          goals: stringList(brief.goals).length > 0 ? stringList(brief.goals) : siteBrief.goals,
        },
        title: run.title,
        // The plan is the question set. The run's own questions were folded into
        // the plan prompt, so passing them again would give the model two sets.
        questions: plan.questions.map((question) => question.question),
        planQuestions: plan.questions.map((question) => ({
          id: question.id,
          lens: question.lens,
          question: question.question,
          decision: question.decision,
        })),
        sources: savedSources,
        candidatePages: inventory?.sampled ?? [],
        pageTypes: inventory?.groups.map((group) => ({ type: group.type, pages: group.pages, sample: group.samples[0] })) ?? [],
        // Absence is settled by content, and only when the crawl covered the site.
        verifyClaim: (claim) => verifySiteClaim(claim, {
          inventory: inventory?.groups.map((group) => ({ type: group.type, pages: group.pages, sample: group.samples[0] })) ?? [],
          coverage: coverageFor(claim.statement),
          coverageComplete: crawlCoverageComplete,
        }),
        // The model can only avoid false absence claims if it can see what the
        // sampled pages actually say. Titles and headings are enough to tell
        // "this page answers it" from "nothing here addresses it".
        pageSummaries: inventory
          ? (await db.auditPage.findMany({
              where: { crawlId: latestCrawl!.id, url: { in: inventory.sampled.slice(0, 20) } },
              select: { url: true, title: true, h1s: true, description: true },
            })).map((page) => ({
              url: page.url,
              type: inventory.groups.find((group) => group.samples.includes(page.url))?.type ?? "other",
              title: page.title,
              h1s: Array.isArray(page.h1s) ? page.h1s.filter((value): value is string => typeof value === "string").slice(0, 3) : [],
              description: page.description,
            }))
          : [],
      });

      const findingIdByIndex = new Map<number, string>();
      const sourceIdsByFindingIndex = new Map<number, string[]>();
      for (const [index, finding] of synthesis.findings.entries()) {
        const sourceIds = finding.sourceIndexes
          .map((sourceIndex) => savedSources[sourceIndex]?.id)
          .filter((id): id is string => Boolean(id));
        // The model often puts the search phrase on the action rather than the
        // finding; the action is linked by finding_index, so use it as a fallback.
        const actionQuery = synthesis.actions.find((action) => action.findingIndex === index)?.primaryQuery;
        const savedFinding = await createResearchFinding(
          run.id,
          {
            ...finding,
            brief: finding.brief ?? null,
            primaryQuery: finding.primaryQuery ?? actionQuery,
            verification: finding.verification ?? null,
            questionId: finding.questionId,
            lens: finding.lens,
            implication: finding.implication,
          },
          sourceIds
        );
        findingIdByIndex.set(index, savedFinding.id);
        sourceIdsByFindingIndex.set(index, sourceIds);
      }

      // Bridge the findings into funnel evidence so business research reaches
      // the opportunity board (the "why" leg). Additive: the legacy rows above
      // are untouched, so this is safe while the old pipeline still produces.
      if (run.projectId) {
        try {
          await bridgeFindingsToEvidence(db, {
            projectId: run.projectId,
            siteId: site.id,
            runId: run.id,
            ledger: analysisLedger,
          });
        } catch (error) {
          console.error("[research] finding evidence bridge failed", error);
        }
      }

      // Wave 6: the funnel is the single producer of work. Findings are bridged
      // into evidence above and the O13/O14 detectors turn winnable gaps into
      // opportunities, so the runner no longer writes legacy actions by default.
      // Set CRAWLSEO_LEGACY_ACTION_WRITES=on to restore the old behaviour.
      const legacyActionWrites = process.env.CRAWLSEO_LEGACY_ACTION_WRITES === "on";
      for (const action of legacyActionWrites && !supersededByExternalAuthority ? synthesis.actions : []) {
        const findingId = findingIdByIndex.get(action.findingIndex);
        const result = await createResearchAction(
          site.id,
          {
            runId: run.id,
            findingId,
            source: action.source,
            kind: action.kind,
            format: action.format,
            title: action.title,
            primaryQuery: action.primaryQuery,
            targetUrl: action.targetUrl,
            recommendation: action.recommendation,
            priority: action.priority,
            automationMode: action.automationMode,
            evidence: {
              research_run_id: run.id,
              research_title: run.title,
              topics: effectiveTopics,
              source_ids: sourceIdsByFindingIndex.get(action.findingIndex) ?? [],
            },
          },
          run.requestedBy ?? "research-worker",
        );
        actionIds.push(result.action.id);
      }
    }

    // Owner-facing news takes: one bounded pass over the news rows this run
    // links to a finding or a plan question. The model writes one sentence and a
    // kind per item; a row that already has a takeaway is left alone, so a
    // retried run does not pay for the same sentence twice. The cap is named in
    // `news-takes.ts` and the rows it kept out are counted in the run report.
    let newsTakes:
      | (NewsTakesOutcome & { persisted: number; alreadyWritten: number })
      | { error: string }
      | null = null;
    try {
      const newsRows = await db.researchSource.findMany({
        where: { runId: run.id, provider: "google_news_rss" },
        select: { id: true, url: true, title: true, excerpt: true, publishedAt: true, metadata: true, takeaway: true },
      });
      if (newsRows.length > 0) {
        const questionTitles = new Map(plan.questions.map((question) => [question.id, question.question]));
        const runFindings = await db.researchFinding.findMany({
          where: { runId: run.id },
          select: { theme: true, evidenceSourceIds: true },
        });
        const findingsBySource = new Map<string, string[]>();
        for (const finding of runFindings) {
          for (const sourceId of stringList(finding.evidenceSourceIds)) {
            const themes = findingsBySource.get(sourceId) ?? [];
            themes.push(finding.theme);
            findingsBySource.set(sourceId, themes);
          }
        }
        const { candidates, alreadyWritten } = collectNewsTakeCandidates({
          rows: newsRows,
          findingsBySource,
          questionTitles,
          plannedQueries: queryPlan.map((item) => item.query),
        });
        if (candidates.length === 0) {
          newsTakes = null;
          if (alreadyWritten > 0) providerNotes.push(`news takes: ${alreadyWritten} linked item(s) already had a takeaway`);
        } else {
          const outcome = await synthesizeNewsTakes({
            context: {
              domain: siteBrief.domain,
              language,
              audience: siteBrief.audience ?? null,
              market: market || null,
              topics: effectiveTopics,
              goals: siteBrief.goals,
            },
            candidates,
          });
          let persisted = 0;
          for (const take of outcome.takes) {
            await db.researchSource.update({
              where: { id: take.sourceId },
              data: { takeaway: take.takeaway, kind: take.kind },
            });
            persisted += 1;
          }
          newsTakes = { ...outcome, persisted, alreadyWritten };
        }
      }
    } catch (error) {
      // No fallback sentence: the news rows keep a null takeaway and the reason
      // stands in the report.
      newsTakes = { error: error instanceof Error ? error.message : "the news takeaway pass failed" };
      console.error("[research] news takeaway pass failed", error);
    }

    // A run can be resumed after findings were saved but before they were bridged.
    // Repair that state without creating duplicate evidence.
    if (run.projectId && existingFindings.length > 0) {
      try {
        await bridgeFindingsToEvidence(db, {
          projectId: run.projectId,
          siteId: site.id,
          runId: run.id,
          ledger: analysisLedger,
        });
      } catch (error) {
        console.error("[research] finding evidence repair failed", error);
      }
    }

    // Research also feeds the business document, as an advised proposal next to
    // its source. It never overwrites a confirmed fact, and the owner accepts the
    // revision: the working revision is the review queue.
    let knowledgeProposal: KnowledgeProposalResult | null = null;
    if (run.projectId && savedSources.length > 0) {
      try {
        knowledgeProposal = await proposeKnowledgeFromResearch(db, {
          projectId: run.projectId,
          siteId: site.id,
          runId: run.id,
        });
      } catch (error) {
        console.error("[research] knowledge proposal failed", error);
      }
    }

    // Existing findings are not frozen at their first assessment. This runs even
    // when the run created no new findings; reuse is keyed to the sealed packet,
    // so only changed evidence or policy costs a model call.
    if (run.projectId) {
      try {
        await reassessProjectRecommendations(db, {
          projectId: run.projectId,
          siteId: site.id,
          maxAssessments: 6,
          ledger: analysisLedger,
        });
      } catch (error) {
        console.error("[research] recommendation reassessment failed", error);
      }
    }

    const reclassified = await reclassifyUnstableActionTargets(site.id, { runId: run.id });

    const policy = site.researchPolicy;
    const automation = policy && (policy.autoDraft || policy.autoAgent)
      ? await automateRunActions({
          runId: run.id,
          siteDomain: site.domain,
          autoDraft: policy.autoDraft,
          autoAgent: policy.autoAgent,
          hasDelivery: Boolean(site.siteDeliveryConfig?.enabled),
          connectorExecutor: site.connectorBinding
            ? site.connectorBinding.status === "ACTIVE" ? site.connectorBinding.executor : "inactive-connector"
            : null,
        })
      : null;

    if (savedSources.length === 0) sourceErrors.push("quality: no sources passed URL exclusions and the configured freshness window");
    const status = researchCompletionStatus(sourceErrors, savedSources.length);
    const report = {
      schema_version: 1,
      generated_at: new Date().toISOString(),
      // Which business facts the synthesis could actually reason from: a run that
      // extracted nothing is visible instead of looking like a full analysis.
      context: {
        knowledge: knowledge
          ? { source: knowledge.state, document_id: knowledge.documentId, revision: knowledge.revision, extracted: knowledge.extracted }
          : null,
        fact_fields: siteBrief.facts.map((fact) => `${fact.field}:${fact.status}`),
        unconfirmed_fact_fields: siteBrief.unconfirmedFacts.map((fact) => `${fact.field}:${fact.status}`),
        withheld_fact_fields: siteBrief.withheldFields,
      },
      providers: [
        ...(voiceQuestions.length > 0 ? ["buyer_voice"] : []),
        ...(providers.includes("news") ? ["google_news_rss"] : []),
      ],
      requested_providers: providers,
      unsupported_providers: unsupportedProviders,
      provider_notes: providerNotes,
      competitor_coverage: competitorCoverage,
      // A locale that had to give up an axis says so here, so "measured in Spanish
      // for the Mexican market" is a recorded decision and not a silent one.
      locale: competitorLocale
        ? { languageCode: competitorLocale.languageCode, locationCode: competitorLocale.locationCode, fallback: competitorLocale.fallback ?? null }
        : null,
      query_plan: queryPlan,
      plan: {
        version: RESEARCH_PLAN_SCHEMA_VERSION,
        origin: storedPlan ? "stored" : "generated",
        generated_at: plan.generatedAt,
        model: planModel,
        questions: plan.questions.map((question) => ({
          id: question.id,
          lens: question.lens,
          question: question.question,
          decision: question.decision,
          horizon: question.horizon,
        })),
        required_questions: requiredQuestions,
        // Caps and rejections the plan stage applied, counted rather than hidden.
        dropped_by_model: planDropped,
        dropped_queries: planned.dropped,
      },
      exclusions_applied: { topics: exclusions, domains: excludedDomains },
      recency_days: effectiveRecencyDays,
      max_sources: maxSources,
      topics: effectiveTopics,
      source_count: savedSources.length,
      source_quality: {
        collected: collectedSources.length,
        excluded_domains: collectedSources.length - qualityFiltered.length,
        excluded_recency: recencyRejections,
        freshness_eligible: freshFiltered.length,
        capped_by_max_sources: freshFiltered.length - boundedSources.length,
        saved: savedSources.length,
      },
      source_errors: sourceErrors,
      synthesis: synthesis
        ? {
            model: synthesis.model,
            provider: synthesis.provider,
            findings: synthesis.findings,
            actions: synthesis.actions,
            // Demand forms the shape bound discarded, so a silently narrowed
            // keyword plan is visible in the run.
            demand_queries_dropped: synthesis.droppedDemandQueries,
            // What the owner-facing brief bound did: a missing, long or
            // source-numbered brief is counted here, and the finding is kept.
            briefs: synthesis.briefs,
            // Findings that named no plan question or no implication. With a
            // plan, they are out of scope and stand here as a count.
            unplanned_findings: synthesis.unplannedFindings,
            // Claims the crawl contradicted, kept so the overreach is visible in
            // the run rather than disappearing silently.
            rejected_findings: synthesis.rejected,
          }
        : null,
      // The bounded news pass, with its cap and every rejection. Null means the
      // run collected no linked news row to write about.
      news_takes: newsTakes,
      action_ids: actionIds,
      knowledge_proposal: knowledgeProposal,
      reclassified,
      automation,
    };

    return db.researchRun.update({
      where: { id: run.id },
      data: {
        status,
        report: json(report),
        completedAt: new Date(),
        stage: "completed",
        // Name the providers: "PARTIAL_SOURCE_FAILURES" alone sent us reading the
        // database to find out that Reddit had been returning 403 for weeks.
        errorCode: status === "PARTIAL" ? `PARTIAL_SOURCE_FAILURES:${[...new Set(sourceErrors.map((error) => error.split(":")[0]))].join(",")}` : null,
      },
    });
  } catch (error) {
    await db.researchRun.update({
      where: { id: run.id },
      data: {
        status: "FAILED",
        completedAt: new Date(),
        stage: "failed",
        errorCode: error instanceof Error ? error.message.slice(0, 120) : "RESEARCH_RUN_FAILED",
      },
    }).catch(() => undefined);
    throw error;
  }
}
