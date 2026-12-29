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
  saveResearchSources,
  reusableResearchSources,
  claimResearchDispatch,
  releaseResearchDispatch,
} from "@/lib/research/service";
import { researchTaskBudgetWhere } from "@/lib/research/schedule";
import { createAgentTaskForAction } from "@/lib/agent-tasks/service";
import { isSupersededByExternalAuthority } from "@/lib/research/execution-authority";
import { generateDraftForAction, generateWixBlogUpdateDraftForAction } from "@/lib/research/content";
import { latestReadyDraft, preparationGuard } from "@/lib/research/local-preparation";
import { isWixBlogTarget } from "@/lib/agent-tasks/targets";
import { autoAgentDecision } from "@/lib/research/automation";
import { reclassifyUnstableActionTargets } from "@/lib/editorial/action-policy";
import { synthesizeResearch } from "@/lib/research/synthesizer";
import { synthesisSourceSelect } from "@/lib/research/evidence";
import { synthesizeNewsTakes, collectNewsTakeCandidates, type NewsTakesOutcome } from "@/lib/research/news-takes";
import {
  buildResearchPlan,
  planSignalTruncations,
  plannedQueries,
  readStoredResearchPlan,
  RESEARCH_PLAN_SCHEMA_VERSION,
} from "@/lib/research/plan";
import { openInvestigation } from "./investigation";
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
import {
  activeResearchWhere, lockResearchDispatch, requireResearchDispatch, researchJobWhere, rethrowDispatchLoss,
  ResearchDispatchError, type ResearchDispatch, type ResearchLease,
} from "@/lib/research/dispatch-authority";

function json(value: unknown): Prisma.InputJsonValue {
  return value as Prisma.InputJsonValue;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
    : [];
}

function reportFields(value: Prisma.JsonValue | undefined): Prisma.JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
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
  siteId: string;
  projectId: string | null;
  autoDraft: boolean;
  autoAgent: boolean;
  hasDelivery: boolean;
  connectorExecutor?: string | null;
  connectorGeneration?: number;
  dispatch?: ResearchDispatch;
}) {
  const scope = {
    runId: input.runId, siteId: input.siteId, projectId: input.projectId,
    site: {
      retiredAt: null, projectId: input.projectId,
      connectorBinding: input.connectorExecutor
        ? { is: { status: "ACTIVE", executor: input.connectorExecutor, generation: input.connectorGeneration } }
        : null,
    },
  } satisfies Prisma.ResearchActionWhereInput;
  const actions = await db.researchAction.findMany({
    where: {
      ...scope,
      status: { in: ["PROPOSED", "APPROVED", "DRAFTING", "DRAFT_READY"] },
    },
    orderBy: [{ priority: "desc" }, { createdAt: "asc" }],
    include: {
      agentTasks: { select: { actionRevision: true } },
    },
  });

  const drafts: Array<{ actionId: string; status: string; draftId?: string; reason?: string; error?: string }> = [];
  const agentTasks: Array<{ actionId: string; status: string; taskId?: string; reason?: string; error?: string }> = [];
  const skipped: Array<{ actionId: string; reason: string }> = [];

  for (const action of actions) {
    if (input.dispatch) await requireResearchDispatch(db, input.dispatch);
    let status = action.status;
    const external = input.connectorExecutor === "weareheadless";
    if (input.connectorExecutor && input.connectorExecutor !== "crawlseo-agent" && !external) {
      skipped.push({ actionId: action.id, reason: "site_has_another_active_executor" });
      continue;
    }
    const eligibilityOnly = external || (status === "PROPOSED" && action.automationMode === "AUTOMATIC");
    if (action.preparationStatus !== "NONE" && (eligibilityOnly || action.preparationStatus !== "ELIGIBLE")) {
      skipped.push({ actionId: action.id, reason: `preparation_already_${action.preparationStatus.toLowerCase()}` });
      continue;
    }
    if (action.preparationRequestId != null || action.localPreparationUntil != null) {
      skipped.push({ actionId: action.id, reason: "preparation_already_claimed" });
      continue;
    }
    // Even a failed task occupies the revision. Only an explicit retry may reopen it.
    if (action.agentTasks.some((task) => task.actionRevision === action.revision)) {
      skipped.push({ actionId: action.id, reason: "task_exists" });
      continue;
    }
    const guard = {
      ...scope, id: action.id, revision: action.revision, status, automationMode: action.automationMode,
      preparationStatus: action.preparationStatus, preparationRequestId: null, localPreparationUntil: null,
      agentTasks: { none: { actionRevision: action.revision } },
    };

    // AUTOMATIC authorizes bounded preparation eligibility only. It never
    // substitutes for the owner's approval of the exact candidate/effect.
    if (eligibilityOnly) {
      const becameEligible = await db.$transaction(async (tx) => {
        if (input.dispatch) await lockResearchDispatch(tx, input.runId, input.dispatch);
        const updated = await tx.researchAction.updateMany({
          where: { ...guard, ...(input.dispatch && { run: activeResearchWhere(input.dispatch) }) },
          data: { preparationStatus: "ELIGIBLE" },
        });
        if (updated.count !== 1) return false;
        if (action.projectId) await emitConnectorEvent(tx, { projectId: action.projectId, siteId: action.siteId,
          actionId: action.id, actionRevision: action.revision, type: "preparation.eligible",
          payload: { actionId: action.id, revision: action.revision, source: external ? "research-policy" : "automatic-research-policy" } });
        return true;
      });
      if (!becameEligible) skipped.push({ actionId: action.id, reason: "preparation_state_changed" });
      else if (!external) skipped.push({ actionId: action.id, reason: "eligible_for_connector_preparation_owner_approval_required" });
      continue;
    }

    if (input.autoDraft) {
      if (await latestReadyDraft(action)) {
        drafts.push({ actionId: action.id, status: "skipped", reason: "draft_exists" });
      } else if (!["PROPOSED", "APPROVED", "DRAFTING"].includes(status)) {
        drafts.push({ actionId: action.id, status: "skipped", reason: "not_ready" });
      } else {
        try {
          if (input.dispatch) await requireResearchDispatch(db, input.dispatch);
          const draft = isWixBlogTarget(action.targetUrl)
            ? await generateWixBlogUpdateDraftForAction(
                action.id,
                "Generated automatically from the site research policy. Review the draft and its evidence before publishing.",
                { ...preparationGuard(action), dispatch: input.dispatch },
              )
            : await generateDraftForAction(
                action.id,
                "Generated automatically from the site research policy. Review the draft and its evidence before publishing.",
                // A new page has no body to diagnose, so write page copy rather
                // than a page_update brief.
                { ...preparationGuard(action), dispatch: input.dispatch, requireApproval: false, forceArticle: !action.targetUrl },
              );
          drafts.push({ actionId: action.id, status: "created", draftId: draft.id });
          status = "DRAFT_READY";
        } catch (error) {
          rethrowDispatchLoss(error);
          if (input.dispatch) await requireResearchDispatch(db, input.dispatch);
          drafts.push({
            actionId: action.id,
            status: "failed",
            error: error instanceof Error ? error.message.slice(0, 240) : "draft generation failed",
          });
          continue;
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
      hasOpenTask: false,
      hasDelivery: input.hasDelivery,
    });
    if (!decision.eligible) {
      skipped.push({ actionId: action.id, reason: decision.reason });
      continue;
    }

    try {
      const claim = await db.$transaction(async (tx) => {
        if (input.dispatch) await lockResearchDispatch(tx, input.runId, input.dispatch);
        return tx.researchAction.updateMany({
          where: { ...guard, status, ...(input.dispatch && { run: activeResearchWhere(input.dispatch) }) },
          data: { preparationStatus: "QUEUED" },
        });
      });
      if (!claim.count) {
        skipped.push({ actionId: action.id, reason: "preparation_state_changed" });
        continue;
      }
      const task = await createAgentTaskForAction(
        action.id,
        "Created automatically by the site research policy. Review the evidence and run the agent when ready.",
        { ...preparationGuard({ ...action, status, preparationStatus: "QUEUED" }), dispatch: input.dispatch },
      );
      agentTasks.push({ actionId: action.id, status: "created", taskId: task.id });
    } catch (error) {
      rethrowDispatchLoss(error);
      if (input.dispatch) await requireResearchDispatch(db, input.dispatch);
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

// PostgreSQL can abort a serializable transaction even for distinct runs of
// the same project. Retry only the rolled-back claim, before any provider I/O.
async function claimResearchRun<T>(claim: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.$transaction(claim, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (attempt >= 3 || (error as { code?: string })?.code !== "P2034") throw error;
    }
  }
}

export async function runResearchRun(runId: string, expected?: { siteId?: string; projectId?: string; lease?: ResearchLease }) {
  const run = await db.researchRun.findUnique({
    where: { id: runId },
    include: {
      site: {
        select: {
          id: true,
          domain: true,
          projectId: true,
          retiredAt: true,
          project: { select: { researchBudgetTimeZone: true } },
          connectorBinding: { select: { executor: true, status: true, generation: true } },
          researchPolicy: { select: { autoDraft: true, autoAgent: true, maxSources: true, monthlyBudget: true,
            goals: true, recencyDays: true, revision: true, enabled: true, providers: true } },
          siteProfile: { select: { constraints: true } },
          siteDeliveryConfig: { select: { enabled: true } },
        },
      },
    },
  });
  if (!run) throw new Error("Research run not found");
  // Project-scoped runs (prelaunch) have no site and use their own runner.
  if (!run.site) throw new Error("RESEARCH_RUN_SITE_REQUIRED");
  const site = run.site;
  if (run.promptVersion !== "research-v1" || (run.kind !== "MARKET" && run.kind !== "SEO" && run.kind !== "MIXED")) {
    throw new Error("RESEARCH_RUN_TYPE_NOT_SUPPORTED");
  }
  if (run.siteId !== site.id || (expected?.siteId && run.siteId !== expected.siteId)) {
    throw new Error("RESEARCH_RUN_SITE_MISMATCH");
  }
  if (expected?.projectId && (run.projectId !== expected.projectId || site.projectId !== expected.projectId)) {
    throw new Error("RESEARCH_RUN_PROJECT_MISMATCH");
  }
  if (site.retiredAt || run.projectId !== site.projectId) {
    throw new Error(site.retiredAt ? "RESEARCH_RUN_SITE_RETIRED" : "RESEARCH_RUN_PROJECT_MISMATCH");
  }
  if (run.status !== "QUEUED" && run.status !== "RUNNING") return run;
  const lease = expected?.lease;
  if (lease && (!lease.jobId || !lease.workerId || !Number.isSafeInteger(lease.attempt) || lease.attempt < 1)) {
    throw new Error("RESEARCH_RUN_INVALID_LEASE");
  }
  // A direct call has no queue lease to reclaim. Null is a pre-migration
  // attempt: require at least the second claim of the canonical job.
  if (run.status === "RUNNING" && (!lease || run.dispatchAttempt === 0 || lease.attempt <= (run.dispatchAttempt ?? 1))) {
    return run;
  }
  const canonicalKey = `research-run:${runId}`;
  const scheduledRetry = run.dispatchJobKey === `${canonicalKey}:retry` &&
    run.trigger === "SCHEDULED" && run.kind === "MARKET" && !!run.scheduleKey;
  if (run.dispatchJobKey != null && run.dispatchJobKey !== canonicalKey && !scheduledRetry) {
    throw new Error("RESEARCH_RUN_DISPATCH_MISMATCH");
  }
  if (!lease && run.dispatchJobKey != null) return run;
  if (scheduledRetry && lease?.attempt !== 1) throw new Error("RESEARCH_RUN_INVALID_LEASE");
  const dispatch: ResearchDispatch = { runId, siteId: site.id, projectId: run.projectId, lease, scheduledRetry };
  const checkDispatch = () => requireResearchDispatch(db, dispatch);
  const checkAfterError = async (error: unknown) => {
    rethrowDispatchLoss(error);
    await checkDispatch();
  };

  // The queued job's owner and authority are checked again under locks. A
  // deployment-time change between the initial read and this transaction must
  // not claim work for a retired/moved site or a stale/disabled policy.
  const dispatchResult = await claimResearchRun(async (tx) => {
    const originalRun = {
      id: run.id,
      siteId: run.siteId,
      projectId: run.projectId,
      kind: run.kind,
      promptVersion: run.promptVersion,
      createdAt: run.createdAt,
      trigger: run.trigger,
      policyRevision: run.policyRevision,
      status: { equals: run.status, in: ["QUEUED", "RUNNING"] },
      dispatchAttempt: run.dispatchAttempt,
      dispatchJobKey: run.dispatchJobKey,
      scheduleKey: run.scheduleKey,
      updatedAt: run.updatedAt,
    } satisfies Prisma.ResearchRunWhereInput;
    if (site.projectId) await tx.$queryRaw`SELECT "id" FROM "Project" WHERE "id" = ${site.projectId} FOR UPDATE`;
    await tx.$queryRaw`SELECT "id" FROM "Site" WHERE "id" = ${site.id} FOR UPDATE`;
    await tx.$queryRaw`SELECT "id" FROM "ResearchPolicy" WHERE "siteId" = ${site.id} FOR UPDATE`;
    if (lease) {
      await tx.$queryRaw`SELECT id FROM "Job" WHERE id = ${lease.jobId} FOR UPDATE`;
      const job = await tx.job.findUnique({ where: researchJobWhere(dispatch, lease), select: { id: true } });
      if (!job) throw new ResearchDispatchError();
    }
    const latestSite = await tx.site.findUnique({
      where: { id: site.id },
      select: { projectId: true, retiredAt: true, project: { select: { retiredAt: true, researchBudgetTimeZone: true } } },
    });
    if (!latestSite || latestSite.retiredAt || latestSite.project?.retiredAt) {
      await tx.researchRun.updateMany({
        where: originalRun,
        data: { status: "FAILED", errorCode: "RESEARCH_RUN_SITE_RETIRED", completedAt: new Date() },
      });
      return "site-invalid" as const;
    }
    if (latestSite.projectId !== run.projectId ||
        (expected?.siteId && expected.siteId !== site.id) ||
        (expected?.projectId && expected.projectId !== latestSite.projectId)) {
      await tx.researchRun.updateMany({
        where: originalRun,
        data: { status: "FAILED", errorCode: "RESEARCH_RUN_PROJECT_MISMATCH", completedAt: new Date() },
      });
      return "project-invalid" as const;
    }
    const latestPolicy = await tx.researchPolicy.findUnique({
      where: { siteId: site.id }, select: { enabled: true, revision: true, monthlyBudget: true },
    });
    if (
      latestPolicy?.enabled === false ||
      (latestPolicy
        ? run.policyRevision !== latestPolicy.revision
        : run.policyRevision !== 0 || (run.trigger !== "MANUAL" && run.trigger !== "API"))
    ) {
      const disabled = latestPolicy?.enabled === false;
      await tx.researchRun.updateMany({
        where: originalRun,
        data: {
          status: "FAILED",
          errorCode: disabled ? "RESEARCH_POLICY_DISABLED" : "RESEARCH_POLICY_CHANGED",
          completedAt: new Date(),
        },
      });
      return disabled ? "policy-disabled" as const : "policy-changed" as const;
    }
    const slot = await tx.researchRun.count({
      where: researchTaskBudgetWhere(site.id, run.projectId, run.createdAt,
        latestSite.project?.researchBudgetTimeZone ?? "UTC", run.id),
    });
    if (slot > Math.max(0, latestPolicy?.monthlyBudget ?? 9)) {
      const failed = await tx.researchRun.updateMany({
        where: originalRun,
        data: { status: "FAILED", errorCode: "MONTHLY_RESEARCH_BUDGET_EXCEEDED", completedAt: new Date() },
      });
      return failed.count === 1 ? "budget-exhausted" as const : "not-claimed" as const;
    }
    const claimed = await tx.researchRun.updateMany({
      where: originalRun,
      data: { status: "RUNNING", dispatchAttempt: lease?.attempt ?? 0,
        dispatchJobKey: lease ? (scheduledRetry ? `${canonicalKey}:retry` : canonicalKey) : null,
        startedAt: run.startedAt ?? new Date(), errorCode: null, completedAt: null },
    });
    if (claimed.count !== 1) return "not-claimed" as const;
    if (run.status === "QUEUED" && !scheduledRetry) return run;
    // A takeover must see the checkpoint at claim time, even if two updates
    // shared the same millisecond in the initial updatedAt comparison.
    const saved = await tx.researchRun.findUnique({
      where: activeResearchWhere(dispatch),
      select: { plan: true, model: true, report: true },
    });
    if (!saved) throw new ResearchDispatchError();
    return saved;
  });
  if (dispatchResult === "policy-disabled") {
    throw new Error("Research was disabled before this queued run could be dispatched");
  }
  if (dispatchResult === "policy-changed") {
    throw new Error("Research policy changed before this queued run could be dispatched; create a fresh run");
  }
  if (dispatchResult === "site-invalid") throw new Error("Research run site is retired or unavailable");
  if (dispatchResult === "project-invalid") throw new Error("Research run project does not own the active site");
  if (dispatchResult === "budget-exhausted") {
    throw new Error("Monthly research task budget is exhausted; this queued run was not dispatched");
  }
  if (dispatchResult === "not-claimed") return (await db.researchRun.findUnique({ where: { id: run.id } })) ?? run;

  let failedPlanningReport: Prisma.InputJsonValue | undefined;
  const updateRun = (data: Prisma.ResearchRunUpdateInput) => db.$transaction(async (tx) => {
    await lockResearchDispatch(tx, run.id, dispatch);
    return tx.researchRun.update({ where: activeResearchWhere(dispatch), data });
  });

  const heldClaims: Array<{ provider: string; query: string; owner: string }> = [];
  const releaseClaims = async () => {
    for (const claim of heldClaims.splice(0)) {
      await releaseResearchDispatch(run.projectId!, site.id, claim.provider, claim.query, claim.owner)
        .catch((error) => console.error("[research] dispatch claim release failed", error));
    }
  };
  try {
    // Business facts are a precondition, not an optional input: without them the
    // synthesis can only produce findings that fit any site in the market. Extract
    // once from the site's own pages when the project has none, and fail the run
    // with a named reason rather than reporting a thin analysis as complete.
    await checkDispatch();
    const knowledge = run.projectId
      ? await ensureBusinessKnowledge(db, { projectId: run.projectId, siteId: site.id, dispatch })
      : null;

    await checkDispatch();
    const brief = run.brief as Record<string, unknown>;
    const topics = stringList(run.topics);
    const effectiveTopics = topics.length > 0 ? topics : stringList(brief.topics);
    if (effectiveTopics.length === 0) throw new Error("Research run has no topics");

    const providers = stringList(run.providerSet);
    const useNews = providers.includes("news");
    const useCompetitor = providers.includes("competitor");
    const useVoice = providers.some(provider => ["reddit", "voice", "buyer_voice"].includes(provider));
    // A retry has the same persisted kind and trigger. The monthly bundle,
    // not a scheduled market run, owns paid competitor acquisition.
    const scheduledMarket = run.kind === "MARKET" && run.trigger === "SCHEDULED";
    // `reddit` and `voice` are accepted names for the buyer-voice provider: a
    // policy written before the replacement must not become an unsupported
    // provider just because the provider behind it got better.
    const unsupportedProviders = providers.filter((provider) =>
      !["reddit", "voice", "buyer_voice", "news", "competitor"].includes(provider));
    const collected = new Map<string, ResearchProviderSource>();
    const truncations: Record<string, number> = {};
    const onTruncation = (kind: string, count: number) => {
      truncations[kind] = (truncations[kind] ?? 0) + count;
    };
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
    // Keyword and SERP data follow the audience when that market is known.
    const country = siteBrief.audienceCountry ?? countryFromText(market) ?? siteBrief.country;
    const constraints = site.siteProfile?.constraints && typeof site.siteProfile.constraints === "object" && !Array.isArray(site.siteProfile.constraints)
      ? site.siteProfile.constraints as Record<string, unknown> : {};
    const exclusions = stringList(constraints.exclusions ?? constraints.excludedTopics);
    const excludedDomains = stringList(constraints.excludedDomains);
    // The plan is the run's first stage: it decides the questions and the query
    // set before any paid source is called. It is stored on the run, so a retry
    // reuses it instead of paying for a second plan, and an operator can read
    // what the run intended to learn. A plan that cannot be produced fails the
    // run before collection; there is no topic-expansion fallback.
    const requiredQuestions = stringList(brief.questions);
    const storedPlan = readStoredResearchPlan(dispatchResult.plan);
    const prior = reportFields(dispatchResult.report);
    const priorPlan = reportFields(prior.plan);
    let plan = storedPlan;
    // Keep the original input coverage with the plan itself. A later worker
    // cannot reconstruct what the model saw by reading today's evidence.
    let planning = {
      failedInvestigations: priorPlan.failedInvestigations,
      investigation: priorPlan.investigation,
      model: typeof priorPlan.model === "string" ? priorPlan.model : dispatchResult.model ?? null,
      dropped_by_model: stringList(priorPlan.dropped_by_model),
      coverage: stringList(priorPlan.coverage),
    };
    if (storedPlan) {
      for (const [key, count] of Object.entries(reportFields(prior.truncations))) {
        if (key.startsWith("plan_") && typeof count === "number" && count > 0) truncations[key] = count;
      }
    }
    if (!plan) {
      let session: Awaited<ReturnType<typeof openInvestigation>> | undefined;
      try {
        const planInput = await loadResearchPlanInput(site.id, {
          brief: siteBrief,
          requiredQuestions,
        });
        await checkDispatch();
        const projectId = run.projectId;
        const planned = await buildResearchPlan(planInput, checkDispatch, projectId
          ? async () => {
            session = await openInvestigation(db, { siteId: site.id, projectId, cutoff: planInput.signals.now });
            return session;
          }
          : undefined);
        plan = planned.plan;
        planning = {
          failedInvestigations: priorPlan.failedInvestigations,
          investigation: planned.investigation,
          model: planned.model,
          dropped_by_model: planned.dropped,
          coverage: summarisePlanSignals(planInput.signals),
        };
        Object.assign(truncations, planSignalTruncations(planInput.signals));
        for (const [key, count] of Object.entries(planned.omissions ?? {})) {
          if (count > 0) truncations[key] = count;
        }
        await updateRun({
          plan: json(plan),
          planVersion: RESEARCH_PLAN_SCHEMA_VERSION,
          stage: "planned",
          model: planned.model,
          report: json({ checkpoint: "planned", plan: planning, truncations: { ...truncations } }),
        });
      } catch (error) {
        rethrowDispatchLoss(error);
        if (session) {
          const previous = Array.isArray(priorPlan.failedInvestigations) ? priorPlan.failedInvestigations : [];
          failedPlanningReport = json({ ...prior, plan: { ...priorPlan,
            failedInvestigations: [...previous, { ...session.finish({}), omissions: session.omissions() }],
          } });
        }
        throw new Error(`RESEARCH_PLAN_FAILED: ${error instanceof Error ? error.message : "the plan could not be produced"}`);
      }
    }

    const planned = plannedQueries(plan, exclusions);
    const queryPlan = planned.queries;
    if (!queryPlan.length) throw new Error("RESEARCH_PLAN_NO_QUERIES: every planned query was removed by an exclusion");
    // Read after claiming: a previous worker can finish a write between the
    // initial lookup and the claim. Saved sources are one atomic collection.
    const existingFindings = await db.researchFinding.findMany({
      where: { runId: run.id }, select: { id: true },
    });
    const checkpoint = prior.checkpoint === "collected" || prior.checkpoint === "synthesized";
    const previousSources = run.status === "RUNNING" || scheduledRetry || checkpoint || existingFindings.length > 0
      ? await db.researchSource.findMany({
          where: { runId: run.id },
          select: synthesisSourceSelect,
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        })
      : [];
    const resume = checkpoint || previousSources.length > 0 || existingFindings.length > 0;
    const voiceQuestions = plan.questions.filter((question) =>
      question.lens === "voice" || question.sources.includes("community"));
    const newsQueries = queryPlan.filter((item) => item.sources.includes("news"));
    const competitorQueries = queryPlan.filter((item) => item.sources.includes("competitor"));
    // The plan decides which questions use which source. A provider the policy
    // enables runs only where the plan asks for it; a skip is recorded rather
    // than spending a call on a question the plan gave to another source.
    const providerNotes = [...planning.coverage];
    if (resume) {
      for (const note of stringList(prior.provider_notes)) {
        if (!providerNotes.includes(note) && !note.startsWith("Recovery reused ")) providerNotes.push(note);
      }
      providerNotes.push(`Recovery reused ${previousSources.length} stored source(s) and ${existingFindings.length} finding(s); no providers contacted.`);
      const missingCoverage = "Original collection coverage unavailable for this older run.";
      if (!checkpoint && !providerNotes.includes(missingCoverage)) providerNotes.push(missingCoverage);
      for (const error of stringList(prior.source_errors)) {
        if (!sourceErrors.includes(error)) sourceErrors.push(error);
      }
    }
    if (!resume && useNews && newsQueries.length === 0) {
      providerNotes.push("news: no plan question names the news source; no news queries were dispatched");
    }
    if (!resume && useCompetitor && competitorQueries.length === 0) {
      providerNotes.push("competitor: no plan question names the competitor source; no competitor queries were dispatched");
    }
    if (!resume && !useVoice && voiceQuestions.length > 0) {
      providerNotes.push("buyer_voice: the run did not request this provider; no buyer-voice searches were dispatched");
    }
    // `web` is explicitly reported unsupported above; never relabel news RSS
    // results as general web research.
    // Only the news feed is dispatched per query; buyer voice and competitor are
    // one collection each for the whole plan.
    const requestCount = useNews ? newsQueries.length : 0;
    // Buyer voice does not need a SERP locale; competitor evidence does.
    // The remote catalog is only needed by the direct collection path.
    await checkDispatch();
    const competitorLocale = !resume && !scheduledMarket && useCompetitor && competitorQueries.length > 0 && run.projectId
      ? await resolveDataForSeoLocale(run.projectId, language, country, checkDispatch).catch((error) => {
          rethrowDispatchLoss(error);
          return null;
        })
      : null;
    const recencyDays = Math.max(1, Math.min(run.recencyDays, site.researchPolicy?.recencyDays ?? run.recencyDays, 730));
    const reuseScope = { siteId: site.id, recencyDays, excludedDomains };
    const reusable = !resume && run.projectId && useNews && newsQueries.length > 0
      ? await reusableResearchSources({
          projectId: run.projectId, ...reuseScope, provider: "google_news_rss", queries: newsQueries.map((item) => item.query),
        })
      : [];
    const reusedQueries = new Set(reusable.map((source) => `${source.provider}:${normalizeQuery(String(source.metadata?.query ?? ""))}`));
    for (const source of reusable) addCollected(source);
    const dispatchClaimed = async (provider: string, topic: string, fetchSources: () => Promise<ResearchProviderSource[]>) => {
      if (!run.projectId || reusedQueries.has(`${provider}:${normalizeQuery(topic)}`)) return null;
      const deadline = Date.now() + 30_000;
      const cacheInput = { ...reuseScope, projectId: run.projectId, provider, queries: [topic] };
      while (Date.now() < deadline) {
        await checkDispatch();
        const owner = await claimResearchDispatch(run.projectId, site.id, provider, topic);
        if (owner) {
          heldClaims.push({ provider, query: topic, owner });
          const cachedAfterClaim = await reusableResearchSources(cacheInput);
          if (cachedAfterClaim.length) {
            await releaseResearchDispatch(run.projectId, site.id, provider, topic, owner);
            heldClaims.pop();
            for (const source of cachedAfterClaim) addCollected(source);
            reusedQueries.add(`${provider}:${normalizeQuery(topic)}`);
            return null;
          }
          await checkDispatch();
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

    if (!resume) await updateRun({ stage: "collecting" });
    for (const item of resume ? [] : newsQueries) {
      const topic = item.query;
      if (useNews && !unavailable.has("news") && !reusedQueries.has(`google_news_rss:${normalizeQuery(topic)}`)) {
        try {
          const sources = await dispatchClaimed("google_news_rss", topic, () => fetchGoogleNewsRssSearch({
            onTruncation,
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
          await checkAfterError(error);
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
    if (!resume && useVoice && voiceQuestions.length > 0) {
      await checkDispatch();
      try {
        const voice = await fetchBuyerVoiceSources({
          beforeDispatch: checkDispatch,
          onTruncation,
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
        await checkAfterError(error);
        recordProviderError("buyer_voice", error, "Buyer-voice search failed");
      }
    }

    let storedCompetitors: Awaited<ReturnType<typeof loadStoredCompetitorSources>> | null = null;
    let competitorReuseIssue: string | null = null;
    if (!resume && useCompetitor && competitorQueries.length > 0) {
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
        await checkDispatch();
        const errorsBeforeCollection = sourceErrors.length;
        try {
          const sources = await fetchDataForSeoCompetitorSources({
            beforeDispatch: checkDispatch,
            onTruncation,
            onFailure: (message) => sourceErrors.push(`competitor: ${message}`),
            projectId: run.projectId!,
            queries: competitorQueries.map((item) => item.query),
            domain: site.domain,
            languageCode: competitorLocale.languageCode,
            locationCode: competitorLocale.locationCode,
            // Paid calls keep their payload and cost for provenance.
            db,
          });
          for (const source of sources) addCollected(source);
        } catch (error) {
          await checkAfterError(error);
          // The callback already names each failed operation. Transport errors
          // can include the private request and must never enter a run report.
          if (sourceErrors.length === errorsBeforeCollection) {
            sourceErrors.push("competitor: DataForSEO competitor lookup failed");
          }
        }
      }
    }

    const maxSources = Math.max(1, site.researchPolicy?.maxSources ?? 30);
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
    const competitorCoverage = !resume && scheduledMarket && useCompetitor && competitorQueries.length > 0 ? (() => {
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
    if (!resume && process.env.RESEARCH_SOURCE_DEBUG === "1") {
      const count = (rows: typeof boundedSources) => rows.reduce((acc: Record<string, number>, row) => {
        acc[row.provider] = (acc[row.provider] ?? 0) + 1;
        return acc;
      }, {});
      console.log(`[research] sources collected=${collectedSources.length} fresh=${freshFiltered.length} bounded=${boundedSources.length}`, JSON.stringify(count(boundedSources)), JSON.stringify(recencyRejections));
    }
    const collection = {
      checkpoint: "collected",
      plan: planning,
      providers: resume ? (Array.isArray(prior.providers)
        ? stringList(prior.providers)
        : [...new Set(previousSources.map((source) => source.provider))]) : [
        ...(useVoice && voiceQuestions.length > 0 ? ["buyer_voice"] : []),
        ...(useNews && newsQueries.length > 0 ? ["google_news_rss"] : []),
        ...new Set(collectedSources.map(source => source.provider).filter(provider =>
          provider === "dataforseo_serp" || provider === "dataforseo_labs")),
      ],
      provider_notes: providerNotes,
      source_errors: sourceErrors,
      truncations: resume ? reportFields(prior.truncations) : truncations,
      competitor_coverage: resume ? prior.competitor_coverage ?? null : competitorCoverage,
      locale: resume ? prior.locale ?? null : competitorLocale
        ? { languageCode: competitorLocale.languageCode, locationCode: competitorLocale.locationCode, fallback: competitorLocale.fallback ?? null }
        : null,
      source_quality: resume ? prior.source_quality ?? null : {
        collected: collectedSources.length,
        excluded_domains: collectedSources.length - qualityFiltered.length,
        excluded_recency: recencyRejections,
        freshness_eligible: freshFiltered.length,
        capped_by_max_sources: freshFiltered.length - boundedSources.length,
        saved: boundedSources.length,
      },
    };
    const savedSources = resume ? previousSources : await saveResearchSources(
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
      dispatch,
      collection,
    );
    await releaseClaims();

    // A site that handed owner work to an external executor through a sibling
    // site for the same domain must not emit a second set of Actions.
    const supersededByExternalAuthority = await isSupersededByExternalAuthority(site.id);
    let synthesis: Awaited<ReturnType<typeof synthesizeResearch>> | null = null;
    let synthesisReport: Prisma.InputJsonValue | Prisma.JsonValue = prior.synthesis ?? null;
    const actionIds: string[] = [];
    // One analysis budget for this run: new findings and existing-finding
    // reassessment share it, so a second lane cannot bypass the ceiling.
    const analysisLedger = new AnalysisLedger();
    let bridge: Awaited<ReturnType<typeof bridgeFindingsToEvidence>> | null = null;
    let reassessment: Awaited<ReturnType<typeof reassessProjectRecommendations>> | null = null;
    // Keep the last committed collection/synthesis receipt intact. A worker can
    // lose its lease after one of these failures and before terminal reporting.
    let recoveryReport: Record<string, unknown> = resume ? prior : collection;
    const recordFindingError = async (message: string) => {
      if (sourceErrors.includes(message)) return;
      sourceErrors.push(message);
      await updateRun({ report: json({ ...recoveryReport, source_errors: [...sourceErrors] }) });
    };
    const publishFindings = async (stage: "bridge" | "repair") => {
      if (!run.projectId) return null;
      let result;
      try {
        result = await bridgeFindingsToEvidence(db, {
          dispatch, projectId: run.projectId, siteId: site.id, runId: run.id, market, language, ledger: analysisLedger,
        });
      } catch (error) {
        await checkAfterError(error);
        await recordFindingError(`findings: evidence ${stage} failed`);
        console.error(`[research] finding evidence ${stage} failed`, error);
        return null;
      }
      if (result?.assessmentFailures.length) {
        await recordFindingError(`findings: ${result.assessmentFailures.length} incomplete assessment(s) during evidence ${stage}`);
      }
      return result;
    };
    if (existingFindings.length === 0 && prior.checkpoint !== "synthesized" && savedSources.length > 0) {
      const latestCrawl = await db.crawl.findFirst({
        where: { siteId: site.id, status: "COMPLETED" },
        orderBy: { finishedAt: "desc" },
        select: { id: true },
      });
      // Keep the breadth-first inventory order. Only the synthesizer bounds
      // the payload, so it can count all omitted pages and summaries.
      const inventory = latestCrawl
        ? buildPageInventory(
            await db.auditPage.findMany({
              where: { crawlId: latestCrawl.id },
              select: { url: true, contentScore: true },
            }),
            Infinity,
          )
        : null;

      // Every page of the latest crawl, with its text, so a claim about what the
      // site answers can be checked against content rather than a URL sample.
      const pages = latestCrawl
        ? await db.auditPage.findMany({
            where: { crawlId: latestCrawl.id },
            select: { url: true, title: true, contentText: true, statusCode: true, h1s: true, description: true },
          })
        : [];
      const byUrl = new Map(pages.map((page) => [page.url, page]));
      const typeByUrl = new Map(inventory?.groups.flatMap((group) => group.samples.map((url) => [url, group.type] as const)));
      const coveragePages: CoveragePage[] = pages.map((page) => ({
            url: page.url,
            title: page.title,
            contentText: page.contentText ?? null,
            unavailableReason: page.statusCode !== 200
              ? `HTTP ${page.statusCode}`
              : page.contentText
                ? null
                : "no text extracted",
          }));
      const crawlCoverageComplete = await crawlCoversWholeSite(db, site.id, latestCrawl?.id ?? null);
      const coverageCache = new Map<string, CoverageAssessment[]>();
      const coverageFor = (statement: string): CoverageAssessment[] => {
        const cached = coverageCache.get(statement);
        if (cached) return cached;
        const assessed = assessCoverage({ statement }, coveragePages);
        coverageCache.set(statement, assessed);
        return assessed;
      };

      await updateRun({ stage: "synthesizing" });
      synthesis = await synthesizeResearch({
        beforeAttempt: checkDispatch,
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
        pageSummaries: (inventory?.sampled ?? []).map((url) => {
          const page = byUrl.get(url);
          return {
            url, type: typeByUrl.get(url)!, title: page?.title ?? null,
            h1s: stringList(page?.h1s), description: page?.description ?? null,
          };
        }),
      });

      const findingIdByIndex = new Map<number, string>();
      const sourceIdsByFindingIndex = new Map<number, string[]>();
      const result = synthesis;
      synthesisReport = json({
        model: result.model, provider: result.provider, findings: result.findings, actions: result.actions,
        demand_queries_dropped: result.droppedDemandQueries, briefs: result.briefs,
        unplanned_findings: result.unplannedFindings, rejected_findings: result.rejected,
      });
      // Never let a takeover mistake the first finding for the complete set.
      // A valid empty result also records that synthesis finished.
      recoveryReport = {
        ...collection, checkpoint: "synthesized", synthesis: synthesisReport,
        truncations: { ...collection.truncations, ...result.truncations },
      };
      await db.$transaction(async (tx) => {
        await lockResearchDispatch(tx, run.id, dispatch);
        for (const [index, finding] of result.findings.entries()) {
          const sourceIds = finding.sourceIndexes
            .map((sourceIndex) => savedSources[sourceIndex]?.id)
            .filter((id): id is string => Boolean(id));
          const actionQuery = result.actions.find((action) => action.findingIndex === index)?.primaryQuery;
          const savedFinding = await createResearchFinding(run.id, {
            ...finding,
            brief: finding.brief ?? null,
            primaryQuery: finding.primaryQuery ?? actionQuery,
            verification: finding.verification ?? null,
          }, sourceIds, dispatch, tx);
          findingIdByIndex.set(index, savedFinding.id);
          sourceIdsByFindingIndex.set(index, sourceIds);
        }
        await tx.researchRun.update({
          where: activeResearchWhere(dispatch),
          data: { report: json(recoveryReport) },
        });
      });

      // Bridge the findings into funnel evidence so business research reaches
      // the opportunity board (the "why" leg). Additive: the legacy rows above
      // are untouched, so this is safe while the old pipeline still produces.
      bridge = await publishFindings("bridge");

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
          dispatch,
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
          await checkDispatch();
          const outcome = await synthesizeNewsTakes({
            beforeAttempt: checkDispatch,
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
          const persisted = outcome.takes.length ? await db.$transaction(async (tx) => {
            await lockResearchDispatch(tx, run.id, dispatch);
            let count = 0;
            for (const take of outcome.takes) {
              const write = await tx.researchSource.updateMany({
                where: { id: take.sourceId, runId: run.id, takeaway: null },
                data: { takeaway: take.takeaway, kind: take.kind },
              });
              count += write.count;
            }
            return count;
          }) : 0;
          newsTakes = { ...outcome, persisted, alreadyWritten };
        }
      }
    } catch (error) {
      await checkAfterError(error);
      // No fallback sentence: the news rows keep a null takeaway and the reason
      // stands in the report.
      newsTakes = { error: error instanceof Error ? error.message : "the news takeaway pass failed" };
      console.error("[research] news takeaway pass failed", error);
    }

    // A run can be resumed after findings were saved but before they were bridged.
    // Repair that state without creating duplicate evidence.
    if (existingFindings.length > 0) bridge = await publishFindings("repair");

    // Research also feeds the business document, as an advised proposal next to
    // its source. It never overwrites a confirmed fact, and the owner accepts the
    // revision: the working revision is the review queue.
    let knowledgeProposal: KnowledgeProposalResult | null = null;
    if (run.projectId && savedSources.length > 0) {
      try {
        knowledgeProposal = await proposeKnowledgeFromResearch(db, {
          dispatch,
          projectId: run.projectId,
          siteId: site.id,
          runId: run.id,
        });
      } catch (error) {
        await checkAfterError(error);
        console.error("[research] knowledge proposal failed", error);
      }
    }

    // Existing findings are not frozen at their first assessment. This runs even
    // when the run created no new findings; reuse is keyed to the sealed packet,
    // so only changed evidence or policy costs a model call.
    if (run.projectId) {
      try {
        reassessment = await reassessProjectRecommendations(db, {
          dispatch,
          projectId: run.projectId,
          siteId: site.id,
          maxAssessments: 6,
          ledger: analysisLedger,
        });
      } catch (error) {
        await checkAfterError(error);
        await recordFindingError("findings: recommendation reassessment failed");
        console.error("[research] recommendation reassessment failed", error);
      }
      if (reassessment?.failed) {
        await recordFindingError(`findings: ${reassessment.failed} recommendation reassessment(s) failed`);
      }
    }

    await checkDispatch();
    const reclassified = await reclassifyUnstableActionTargets(site.id, { runId: run.id, dispatch });

    const policy = site.researchPolicy;
    const automation = policy && (policy.autoDraft || policy.autoAgent)
      ? await automateRunActions({
          dispatch,
          runId: run.id,
          siteId: site.id,
          projectId: site.projectId,
          connectorGeneration: site.connectorBinding?.generation,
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
          ? { source: knowledge.state, document_id: knowledge.documentId, revision: knowledge.revision,
              extracted: knowledge.extracted, coverage: knowledge.coverage }
          : null,
        fact_fields: siteBrief.facts.map((fact) => `${fact.field}:${fact.status}`),
        unconfirmed_fact_fields: siteBrief.unconfirmedFacts.map((fact) => `${fact.field}:${fact.status}`),
        withheld_fact_fields: siteBrief.withheldFields,
      },
      providers: collection.providers,
      requested_providers: providers,
      unsupported_providers: unsupportedProviders,
      provider_notes: providerNotes,
      truncations: { ...collection.truncations, ...synthesis?.truncations },
      competitor_coverage: collection.competitor_coverage,
      // A locale that had to give up an axis says so here, so "measured in Spanish
      // for the Mexican market" is a recorded decision and not a silent one.
      locale: collection.locale,
      query_plan: queryPlan,
      plan: {
        version: RESEARCH_PLAN_SCHEMA_VERSION,
        origin: storedPlan ? "stored" : "generated",
        generated_at: plan.generatedAt,
        ...planning,
        questions: plan.questions.map((question) => ({
          id: question.id,
          lens: question.lens,
          question: question.question,
          decision: question.decision,
          horizon: question.horizon,
        })),
        required_questions: requiredQuestions,
        // Caps and rejections the plan stage applied, counted rather than hidden.
        dropped_queries: planned.dropped,
      },
      exclusions_applied: { topics: exclusions, domains: excludedDomains },
      recency_days: effectiveRecencyDays,
      max_sources: maxSources,
      topics: effectiveTopics,
      source_count: savedSources.length,
      source_quality: collection.source_quality,
      source_errors: sourceErrors,
      synthesis: synthesisReport,
      // The bounded news pass, with its cap and every rejection. Null means the
      // run collected no linked news row to write about.
      news_takes: newsTakes,
      action_ids: actionIds,
      knowledge_proposal: knowledgeProposal,
      finding_bridge: bridge,
      reassessment: reassessment && {
        findings: reassessment.findings, assessed: reassessment.assessed, reused: reassessment.reused,
        failed: reassessment.failed, skipped: reassessment.skipped,
      },
      reclassified,
      automation,
    };

    return await updateRun({
      status,
      report: json(report),
      completedAt: new Date(),
      stage: "completed",
      errorCode: status === "PARTIAL" ? `PARTIAL_SOURCE_FAILURES:${[...new Set(sourceErrors.map((error) => error.split(":")[0]))].join(",")}` : null,
    });
  } catch (error) {
    // Even a transient failure to verify ownership ends this attempt. A later
    // successful read must not let it mark a still-recoverable run as failed.
    rethrowDispatchLoss(error);
    await updateRun({
      status: "FAILED",
      ...(failedPlanningReport && { report: failedPlanningReport }),
      completedAt: new Date(),
      stage: "failed",
      errorCode: error instanceof Error ? error.message.slice(0, 120) : "RESEARCH_RUN_FAILED",
    }).catch(rethrowDispatchLoss);
    throw error;
  } finally {
    await releaseClaims();
  }
}
