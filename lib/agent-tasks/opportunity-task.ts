import { db } from "@/lib/db";
import { createAgentTaskForAction } from "@/lib/agent-tasks/service";
import { isWixBlogTarget } from "@/lib/agent-tasks/targets";
import { ResearchServiceError } from "@/lib/research/service";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export type PreparedOpportunityTask = {
  id: string;
  kind: string;
  status: string;
  route: string | null;
};

/** A site-relative path for a page an initiative names, or null when it names none. */
function routeFromPage(page: string): string | null {
  const value = page.trim();
  if (!value) return null;
  if (value.startsWith("/")) {
    return value === "/" ? null : value.replace(/\/+$/, "");
  }
  try {
    const pathname = new URL(value).pathname;
    return pathname && pathname !== "/" ? pathname.replace(/\/+$/, "") : null;
  } catch {
    return null;
  }
}

function absolutePageUrl(page: string, domain: string): string | null {
  if (/^https?:\/\//i.test(page.trim())) return page.trim();
  const route = routeFromPage(page);
  if (!route) return null;
  return `https://${domain.replace(/^https?:\/\//i, "").replace(/\/+$/, "")}${route}`;
}

/**
 * Connect an accepted funnel opportunity to the delivery loop.
 *
 * The funnel task is the human's record; the research action and agent task
 * are what actually prepare and deliver the page or article. One opportunity
 * maps to one action, keyed by `opportunity:<id>`, so pressing prepare twice
 * returns the same task.
 *
 * The lane is read from the recommendation's target, not from its `kind`:
 * a blog URL is an article, a new asset (or no target) is a page, and an
 * existing page is a component update. `kind: "article"` only says the work is
 * content; it does not say it is a blog post.
 */
export async function prepareOpportunityWithAgent(
  opportunityId: string,
  siteId: string,
  options: { route?: string | null; operatorInstructions?: string } = {},
): Promise<PreparedOpportunityTask> {
  const site = await db.site.findUnique({
    where: { id: siteId },
    select: { id: true, projectId: true, domain: true },
  });
  if (!site) throw new ResearchServiceError("Site not found", 404);
  const opportunity = await db.opportunity.findUnique({
    where: { id: opportunityId },
    include: { tasks: { orderBy: { createdAt: "desc" }, take: 1 } },
  });
  if (!opportunity) throw new ResearchServiceError("Opportunity not found", 404);
  if (opportunity.projectId !== site.projectId) {
    throw new ResearchServiceError("This opportunity does not belong to the site's project", 409);
  }
  const funnelTask = opportunity.tasks[0];
  if (!funnelTask) {
    throw new ResearchServiceError("Accept the opportunity before preparing it", 409);
  }

  const plan = record(funnelTask.plan);
  if (typeof plan.agentTaskId === "string") {
    const existing = await db.agentTask.findUnique({
      where: { id: plan.agentTaskId },
      select: { id: true, kind: true, status: true, route: true },
    });
    if (existing) return existing;
  }

  const recommendation = record(opportunity.recommendationDecision);
  const target = record(recommendation.target);
  const targetUrl = typeof target.url === "string" && target.url.trim() ? target.url.trim() : null;
  const newAsset = target.newAsset === true;
  const lane: "page" | "article" | "component" = targetUrl && isWixBlogTarget(targetUrl)
    ? "article"
    : newAsset || !targetUrl
      ? "page"
      : "component";

  // A human can correct the route (the page they actually published). That
  // correction wins over the route the model proposed.
  let route: string | null = options.route?.trim() || null;
  if (!route && lane === "page" && targetUrl) {
    try {
      route = new URL(targetUrl).pathname.replace(/\/+$/, "") || null;
    } catch {
      route = null;
    }
  }
  const effectiveTargetUrl = route
    ? `https://${site.domain.replace(/^https?:\/\//i, "").replace(/\/+$/, "")}${route}`
    : targetUrl;

  const dedupeKey = `opportunity:${opportunity.id}`;
  const recommendationText = typeof recommendation.action === "string" && recommendation.action.trim()
    ? recommendation.action
    : opportunity.summary;
  const evidence = {
    opportunityId: opportunity.id,
    opportunityTitle: opportunity.title,
    recommendationDecision: recommendation,
    scoreInputs: opportunity.scoreInputs,
  };

  const action = await db.researchAction.upsert({
    where: { siteId_dedupeKey: { siteId: site.id, dedupeKey } },
    create: {
      siteId: site.id,
      projectId: opportunity.projectId,
      source: "opportunity",
      kind: lane === "article" ? "create_article" : "improve_page",
      format: lane === "article" ? "article" : "page_update",
      title: opportunity.title,
      recommendation: recommendationText,
      targetUrl: effectiveTargetUrl,
      priority: Math.max(1, Math.min(100, opportunity.scoreValue ?? 50)),
      evidence: evidence as never,
      status: "APPROVED",
      preparationStatus: "QUEUED",
      automationMode: "ASSISTED",
      dedupeKey,
    },
    update: {
      status: "APPROVED",
      preparationStatus: "QUEUED",
      targetUrl: effectiveTargetUrl,
      recommendation: recommendationText,
      priority: Math.max(1, Math.min(100, opportunity.scoreValue ?? 50)),
      evidence: evidence as never,
    },
  });

  const agentTask = await createAgentTaskForAction(
    action.id,
    options.operatorInstructions?.trim()
      || "Prepared from the accepted opportunity. Review the deliverable, then confirm delivery once.",
    { lane, route },
  );

  await db.task.update({
    where: { id: funnelTask.id },
    data: {
      status: "in_progress",
      plan: {
        ...plan,
        agentTaskId: agentTask.id,
        agentTaskKind: agentTask.kind,
        agentTaskStatus: agentTask.status,
        preparedAt: new Date().toISOString(),
      } as never,
    },
  });

  return { id: agentTask.id, kind: agentTask.kind, status: agentTask.status, route: agentTask.route };
}

/**
 * Connect an accepted monthly initiative to the delivery loop when no card
 * represented it.
 *
 * An initiative is approved work, so it takes the same action shape an
 * accepted opportunity does: `monthly-initiative:<id>` is its identity, and the
 * first page it names is the route. A blog page takes the article lane; every
 * other page takes the page lane, exactly as an accepted card would.
 */
export async function prepareInitiativeWithAgent(input: {
  siteId: string;
  projectId: string;
  initiative: {
    id: string;
    title: string;
    outcome: string;
    pages: string[];
    doneWhen: string;
    successMeasure: string;
    reviewDate: Date | string;
    size: string;
  };
  operatorInstructions?: string;
  /** Plan items reuse this same dispatch with their own action identity. */
  dedupeKey?: string;
  source?: string;
  kind?: string;
  format?: string | null;
  lane?: "page" | "article" | "component";
  evidence?: Record<string, unknown>;
}): Promise<PreparedOpportunityTask> {
  const site = await db.site.findUnique({
    where: { id: input.siteId },
    select: { id: true, projectId: true, domain: true },
  });
  if (!site) throw new ResearchServiceError("Site not found", 404);
  if (site.projectId !== input.projectId) {
    throw new ResearchServiceError("This initiative does not belong to the site's project", 409);
  }

  const page = input.initiative.pages.map((entry) => entry.trim()).find(Boolean) ?? null;
  const route = page ? routeFromPage(page) : null;
  const targetUrl = page ? absolutePageUrl(page, site.domain) : null;
  const lane = input.lane ?? (targetUrl && isWixBlogTarget(targetUrl) ? "article" : "page");
  const dedupeKey = input.dedupeKey ?? `monthly-initiative:${input.initiative.id}`;
  const source = input.source ?? "monthly_review";
  const kind = input.kind ?? (lane === "article" ? "create_article" : "improve_page");
  const format = input.format === undefined ? (lane === "article" ? "article" : "page_update") : input.format;

  const action = await db.researchAction.upsert({
    where: { siteId_dedupeKey: { siteId: site.id, dedupeKey } },
    create: {
      siteId: site.id,
      projectId: input.projectId,
      source,
      kind,
      format,
      title: input.initiative.title,
      recommendation: input.initiative.outcome,
      targetUrl,
      priority: 50,
      evidence: {
        initiativeId: input.initiative.id,
        initiativeTitle: input.initiative.title,
        outcome: input.initiative.outcome,
        pages: input.initiative.pages,
        doneWhen: input.initiative.doneWhen,
        successMeasure: input.initiative.successMeasure,
        reviewDate: new Date(input.initiative.reviewDate).toISOString(),
        size: input.initiative.size,
        ...(input.evidence ?? {}),
      } as never,
      status: "APPROVED",
      preparationStatus: "QUEUED",
      automationMode: "ASSISTED",
      dedupeKey,
    },
    update: {
      status: "APPROVED",
      preparationStatus: "QUEUED",
      targetUrl,
      recommendation: input.initiative.outcome,
      title: input.initiative.title,
    },
  });

  const agentTask = await createAgentTaskForAction(
    action.id,
    input.operatorInstructions?.trim()
      || "Prepared from the accepted monthly initiative. Review the deliverable, then confirm delivery once.",
    { lane, route },
  );

  return { id: agentTask.id, kind: agentTask.kind, status: agentTask.status, route: agentTask.route };
}

/**
 * Close the funnel task that owns this agent task. The human's approval of the
 * delivered page or article is the confirmation; the manual "I shipped this"
 * is not used when an agent task exists.
 */
export async function markOpportunityTaskDelivered(agentTaskId: string, confirmedBy: string | null) {
  const tasks = await db.task.findMany({
    where: { plan: { path: ["agentTaskId"], equals: agentTaskId } },
    select: { id: true, opportunityId: true },
  });
  if (tasks.length === 0) return;
  await db.task.updateMany({
    where: { id: { in: tasks.map((task) => task.id) } },
    data: {
      status: "delivered",
      humanConfirmedBy: confirmedBy,
      humanConfirmedAt: new Date(),
    },
  });
  // Delivered work is no longer a to-do: it moves out of the open list.
  await db.opportunity.updateMany({
    where: { id: { in: [...new Set(tasks.map((task) => task.opportunityId))] }, status: { in: ["accepted", "in_progress"] } },
    data: { status: "delivered" },
  });
}
