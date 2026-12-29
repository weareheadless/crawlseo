import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { createAgentTaskForAction } from "@/lib/agent-tasks/service";
import { isWixBlogTarget } from "@/lib/agent-tasks/targets";
import { decisionExecutable, taskTarget } from "@/lib/opportunities/decision-view";
import { ResearchServiceError } from "@/lib/research/service";
import { EXTERNAL_EXECUTION_MESSAGE, resolveSiteAuthority } from "@/lib/research/execution-authority";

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

async function localSite(siteId: string) {
  const site = await db.site.findUnique({
    where: { id: siteId, retiredAt: null },
    select: {
      id: true, projectId: true, domain: true,
      connectorBinding: { select: { executor: true, status: true } },
    },
  });
  if (!site?.projectId) throw new ResearchServiceError("Active site not found", 404);
  if ((await resolveSiteAuthority(site)).managed) throw new ResearchServiceError(EXTERNAL_EXECUTION_MESSAGE, 409);
  return { id: site.id, projectId: site.projectId, domain: site.domain };
}

/** Revalidate after dispatch and on recovery, including when the task is already linked. */
export async function linkedTask(
  id: string, siteId: string, projectId: string, dedupeKey: string,
  client: Pick<typeof db, "agentTask" | "site"> = db, funnelTaskId?: string | null,
) {
  const task = await client.agentTask.findUnique({
    where: {
      id, siteId, site: { projectId, retiredAt: null },
      action: { siteId, projectId, dedupeKey, source: dedupeKey.startsWith("opportunity:") ? "opportunity" : "monthly_review" },
    },
    select: {
      id: true, kind: true, status: true, route: true, actionRevision: true,
      site: { select: { id: true, projectId: true, domain: true, connectorBinding: { select: { executor: true, status: true } } } },
      action: { select: { revision: true, status: true, preparationStatus: true, preparationRequestId: true, evidence: true } },
    },
  });
  if (!task) throw new ResearchServiceError("The linked agent task does not belong to this opportunity or initiative", 409);
  if (!task.action || task.action.revision !== task.actionRevision) {
    throw new ResearchServiceError("The linked agent task does not match the current action revision", 409);
  }
  const originalTaskId = record(task.action.evidence).funnelTaskId;
  if (originalTaskId != null && originalTaskId !== funnelTaskId) {
    throw new ResearchServiceError("The linked agent task belongs to a different accepted brief", 409);
  }
  if (["FAILED", "CANCELLED"].includes(task.status) || ["FAILED", "DISMISSED"].includes(task.action.status) ||
      task.action.preparationStatus === "CANCELLED") {
    throw new ResearchServiceError("The previous task cannot be reused; review it before retrying", 409);
  }
  if (task.action.preparationRequestId != null || (await resolveSiteAuthority(task.site, client)).managed) {
    throw new ResearchServiceError(EXTERNAL_EXECUTION_MESSAGE, 409);
  }
  return { id: task.id, kind: task.kind, status: task.status, route: task.route };
}

/** A retry can finish linking the original action, but cannot rewrite its brief or reset its state. */
async function prepareAcceptedAction(input: {
  siteId: string;
  projectId: string;
  source: "opportunity" | "monthly_review";
  dedupeKey: string;
  title: string;
  targetUrl: string | null;
  recommendation: string;
  priority: number;
  evidence: Prisma.InputJsonObject;
  lane: "page" | "article" | "component";
  route: string | null;
  instructions: string;
}) {
  const { lane, route, instructions, evidence, priority, ...identity } = input;
  const fields = {
    ...identity,
    kind: lane === "article" ? "create_article" : "improve_page",
    format: lane === "article" ? "article" : "page_update",
  };
  await db.researchAction.createMany({
    data: [{ ...fields, priority, evidence, status: "APPROVED", preparationStatus: "QUEUED", automationMode: "ASSISTED" }],
    skipDuplicates: true,
  });
  const action = await db.researchAction.findFirst({
    where: {
      ...fields, site: { projectId: input.projectId, retiredAt: null },
      evidence: { equals: evidence },
    },
    select: { id: true, revision: true },
  });
  if (!action) throw new ResearchServiceError("The existing action belongs to a different accepted brief", 409);
  const previous = await db.agentTask.findUnique({
    where: { actionId_actionRevision: { actionId: action.id, actionRevision: action.revision } },
    select: { id: true },
  });
  return previous ?? createAgentTaskForAction(action.id, instructions, { lane, route, expectedRevision: action.revision });
}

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
  const site = await localSite(siteId);
  const owner = { siteId, projectId: site.projectId, site: { projectId: site.projectId, retiredAt: null } };
  const opportunity = await db.opportunity.findUnique({
    where: { id: opportunityId, ...owner },
    include: { tasks: { orderBy: { createdAt: "desc" }, take: 1 } },
  });
  if (!opportunity) throw new ResearchServiceError("Opportunity not found", 404);
  const funnelTask = opportunity.tasks[0];
  if (!funnelTask || !["accepted", "in_progress"].includes(opportunity.status) ||
      !["todo", "in_progress", "awaiting_human"].includes(funnelTask.status)) {
    throw new ResearchServiceError("Accept the opportunity before preparing it", 409);
  }

  const dedupeKey = `opportunity:${opportunity.id}`;
  const plan = record(funnelTask.plan);
  // A later assessment may differ from the work the owner actually accepted.
  const hasSnapshot = plan.kind === "implementation" || plan.kind === "legacy" || plan.kind === "investigation";
  const recommendation = hasSnapshot ? plan : record(opportunity.recommendationDecision);
  if (!decisionExecutable(plan) || (!hasSnapshot && !decisionExecutable(recommendation, opportunity.scoreInputs))) {
    throw new ResearchServiceError("An investigation or non-executable decision cannot be prepared as a page or article", 409);
  }
  if (typeof plan.agentTaskId === "string") {
    return linkedTask(plan.agentTaskId, siteId, site.projectId, dedupeKey, db, funnelTask.id);
  }
  const { pageUrl, newAsset } = taskTarget(recommendation);
  const targetUrl = pageUrl === "/" ? `https://${site.domain}/` : pageUrl ? absolutePageUrl(pageUrl, site.domain) : null;
  if (!targetUrl && (pageUrl || recommendation.intervention === "update_page" || recommendation.intervention === "improve_journey")) {
    throw new ResearchServiceError("The accepted page has no usable target URL", 409);
  }
  const lane: "page" | "article" | "component" = targetUrl && isWixBlogTarget(targetUrl)
    ? "article"
    : newAsset || !targetUrl
      ? "page"
      : "component";

  // A human can correct the route (the page they actually published). That
  // correction wins over the route the model proposed.
  let route: string | null = options.route?.trim() || null;
  if (!route && lane === "page" && targetUrl) {
    route = routeFromPage(targetUrl);
  }
  const effectiveTargetUrl = route
    ? `https://${site.domain.replace(/^https?:\/\//i, "").replace(/\/+$/, "")}${route}`
    : targetUrl;

  const recommendationText = typeof recommendation.action === "string" && recommendation.action.trim()
    ? recommendation.action
    : typeof recommendation.change === "string" && recommendation.change.trim()
      ? recommendation.change : hasSnapshot ? funnelTask.title : opportunity.summary;
  const evidence = {
    opportunityId: opportunity.id,
    funnelTaskId: funnelTask.id,
    opportunityTitle: funnelTask.title,
    recommendationDecision: recommendation,
    ...(!hasSnapshot ? { scoreInputs: opportunity.scoreInputs } : {}),
  };

  const agentTask = await prepareAcceptedAction({
    siteId, projectId: site.projectId, source: "opportunity", dedupeKey, lane, route,
    title: funnelTask.title, recommendation: recommendationText, targetUrl: effectiveTargetUrl,
    priority: Math.max(1, Math.min(100, opportunity.scoreValue ?? 50)),
    evidence: evidence as Prisma.InputJsonObject,
    instructions: options.operatorInstructions?.trim()
      || "Prepared from the accepted opportunity. Review the deliverable, then confirm delivery once.",
  });

  // Draft generation can take minutes. Check both versions after it finishes.
  return db.$transaction(async (tx) => {
    const prepared = await linkedTask(agentTask.id, siteId, site.projectId, dedupeKey, tx, funnelTask.id);
    await tx.task.update({
      where: {
        id: funnelTask.id, opportunityId, opportunity: owner,
        status: funnelTask.status, updatedAt: funnelTask.updatedAt,
      },
      data: {
        status: "in_progress",
        plan: {
          ...plan,
          agentTaskId: prepared.id,
          agentTaskKind: prepared.kind,
          agentTaskStatus: prepared.status,
          preparedAt: new Date().toISOString(),
        } as never,
      },
    });
    await tx.opportunity.update({
      where: { id: opportunityId, ...owner, status: opportunity.status, updatedAt: opportunity.updatedAt },
      data: { status: "in_progress" },
    });
    return prepared;
  }, { isolationLevel: "Serializable" });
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
}): Promise<PreparedOpportunityTask> {
  const site = await localSite(input.siteId);
  if (site.projectId !== input.projectId) {
    throw new ResearchServiceError("This initiative does not belong to the site's project", 409);
  }

  const initiative = await db.monthlyInitiative.findUnique({
    where: {
      id: input.initiative.id, decision: "accepted",
      review: { siteId: site.id, projectId: site.projectId, status: "valid", site: { projectId: site.projectId, retiredAt: null } },
    },
  });
  if (!initiative) throw new ResearchServiceError("Accepted initiative not found for this site", 404);
  const dedupeKey = `monthly-initiative:${initiative.id}`;
  if (initiative.agentTaskId) return linkedTask(initiative.agentTaskId, site.id, site.projectId, dedupeKey);
  const pages = Array.isArray(initiative.pages) ? initiative.pages.filter((p): p is string => typeof p === "string") : [];
  const page = pages.map((entry) => entry.trim()).find(Boolean) ?? null;
  const route = page ? routeFromPage(page) : null;
  const targetUrl = page ? absolutePageUrl(page, site.domain) : null;
  const lane: "page" | "article" = targetUrl && isWixBlogTarget(targetUrl) ? "article" : "page";

  const agentTask = await prepareAcceptedAction({
    siteId: site.id, projectId: site.projectId, source: "monthly_review", dedupeKey, lane, route,
    title: initiative.title, recommendation: initiative.outcome, targetUrl, priority: 50,
    evidence: {
      initiativeId: initiative.id,
      initiativeTitle: initiative.title,
      outcome: initiative.outcome,
      pages,
      doneWhen: initiative.doneWhen,
      successMeasure: initiative.successMeasure,
      reviewDate: initiative.reviewDate.toISOString(),
      size: initiative.size,
    },
    instructions: input.operatorInstructions?.trim()
      || "Prepared from the accepted monthly initiative. Review the deliverable, then confirm delivery once.",
  });

  return linkedTask(agentTask.id, site.id, site.projectId, dedupeKey);
}

/**
 * Close the funnel task that owns this agent task. The human's approval of the
 * delivered page or article is the confirmation; the manual "I shipped this"
 * is not used when an agent task exists.
 */
export async function markOpportunityTaskDelivered(agentTaskId: string, confirmedBy: string | null) {
  await db.$transaction(async (tx) => {
    const agent = await tx.agentTask.findUnique({
      where: { id: agentTaskId, site: { retiredAt: null } },
      select: {
        siteId: true, actionRevision: true, kind: true, status: true, publishedUrl: true,
        site: { select: { id: true, projectId: true, domain: true, connectorBinding: { select: { status: true, executor: true } } } },
        action: { select: { siteId: true, projectId: true, source: true, dedupeKey: true, revision: true, status: true, targetUrl: true, evidence: true } },
      },
    });
    const action = agent?.action;
    if (!action?.projectId || action.source !== "opportunity" || !action.dedupeKey.startsWith("opportunity:") ||
        action.siteId !== agent?.siteId || action.revision !== agent.actionRevision ||
        agent.site.projectId !== action.projectId || (await resolveSiteAuthority(agent.site, tx)).managed) return;
    if (["wix_page", "wix_article"].includes(agent.kind) &&
        (agent.status !== "PUBLISHED" || !agent.publishedUrl || action.status !== "VERIFIED" ||
          action.targetUrl !== agent.publishedUrl || !confirmedBy)) return;
    const opportunityId = action.dedupeKey.slice("opportunity:".length);
    const owner = { projectId: action.projectId, siteId: action.siteId, site: { projectId: action.projectId, retiredAt: null } };
    const where = { opportunityId, opportunity: owner, plan: { path: ["agentTaskId"], equals: agentTaskId } };
    const tasks = await tx.task.findMany({
      where,
      select: { id: true, status: true, updatedAt: true, opportunity: { select: { status: true, updatedAt: true } } },
    });
    if (tasks.length !== 1) return;
    const [task] = tasks;
    const originalTaskId = record(action.evidence).funnelTaskId;
    if (originalTaskId != null && originalTaskId !== task.id) return;
    if (!["in_progress", "awaiting_human"].includes(task.status) ||
        !["accepted", "in_progress"].includes(task.opportunity.status)) return;
    await tx.task.update({
      where: { id: task.id, ...where, status: task.status, updatedAt: task.updatedAt },
      data: { status: "delivered", humanConfirmedBy: confirmedBy, humanConfirmedAt: new Date() },
    });
    await tx.opportunity.update({
      where: { id: opportunityId, ...owner, status: task.opportunity.status, updatedAt: task.opportunity.updatedAt },
      data: { status: "delivered" },
    });
  }, { isolationLevel: "Serializable" });
}
