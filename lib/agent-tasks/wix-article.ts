import { db } from "@/lib/db";
import { ResearchServiceError } from "@/lib/research/service";
import { generateDraftForAction, generateWixBlogUpdateDraftForAction } from "@/lib/research/content";
import { isWixBlogTarget } from "@/lib/agent-tasks/targets";
import { taskTarget } from "@/lib/opportunities/decision-view";
import { approveAndPublishWixBlogDraft } from "@/lib/delivery/wix-blog";
import { markOpportunityTaskDelivered } from "@/lib/agent-tasks/opportunity-task";
import { resolveSiteAuthority } from "@/lib/research/execution-authority";
import { editorialEnabled } from "@/lib/editorial-service/client";
import { startEditorialArticleTask } from "@/lib/editorial-service/article-task";
import {
  assertPreparation, checkPreparationDispatch, draftMatchesAction, latestReadyDraft, preparationGuard, savePreparedTask, type PreparationGuard,
} from "@/lib/research/local-preparation";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

/**
 * The article lane. There is no page and no embed: the reviewed draft is the
 * deliverable, and approval publishes it through Wix Blog in one step.
 */
export async function createWixArticleTaskForAction(input: PreparationGuard & {
  actionId: string;
  operatorInstructions?: string;
}) {
  const action = await db.researchAction.findUnique({
    where: { id: input.actionId, revision: input.expectedRevision, site: { retiredAt: null } },
    include: {
      site: { select: { id: true, domain: true, connectorBinding: { select: { executor: true, status: true } } } },
      agentTasks: {
        where: { status: { notIn: ["CLOSED", "COMPLETED", "FAILED", "CANCELLED"] } },
        select: { actionRevision: true },
      },
    },
  });
  if (!action) throw new ResearchServiceError("Research action not found", 404);
  assertPreparation(action, input);
  await checkPreparationDispatch(action, input);
  const guard = { ...preparationGuard(action), dispatch: input.dispatch };
  if (action.site.connectorBinding?.status === "ACTIVE" && action.site.connectorBinding.executor !== "crawlseo-agent") {
    throw new ResearchServiceError("This site is owned by another execution connector", 409);
  }
  if (action.agentTasks.some((task) => task.actionRevision === action.revision)) {
    throw new ResearchServiceError("An open agent task already exists for this action", 409);
  }

  // A blog URL is only an existing post when the recommendation did not ask for
  // a new asset: a new guide is proposed at the URL it will occupy, which does
  // not exist yet. Old actions carry no newAsset flag and keep the update path.
  const { newAsset } = taskTarget(record(action.evidence).recommendationDecision);
  const existingPost = Boolean(action.targetUrl && isWixBlogTarget(action.targetUrl)) && newAsset !== true;

  // A new article is written by the editorial service: quote-first, verified,
  // async. An existing post keeps the synchronous update path, which needs the
  // post's current body. Without an editorial service the old generator runs,
  // so this switch is safe to deploy before the service is configured.
  if (!existingPost && editorialEnabled()) {
    return startEditorialArticleTask({
      actionId: action.id,
      ...guard,
      operatorInstructions: input.operatorInstructions,
    });
  }

  const reusable = await latestReadyDraft(action, "article");
  let draft = reusable;
  if (!draft) {
    // An existing post is updated from its current body; a new article is
    // written from the action evidence. Both produce an article draft.
    draft = existingPost
      ? await generateWixBlogUpdateDraftForAction(action.id, input.operatorInstructions, guard)
      : await generateDraftForAction(action.id, input.operatorInstructions, {
          ...guard,
          requireApproval: false,
          forceArticle: true,
        });
  }
  if (!draft) throw new ResearchServiceError("The article draft could not be prepared", 502);

  return savePreparedTask({ ...action, status: reusable ? action.status : "DRAFT_READY" }, {
      siteId: action.siteId,
      actionId: action.id,
      actionRevision: action.revision,
      draftId: draft.id,
      kind: "wix_article",
      title: draft.title,
      goal: action.recommendation,
      prompt: [
        `Article: ${draft.title}`,
        `Slug: ${draft.slug}`,
        `Meta title: ${draft.metaTitle}`,
        `Meta description: ${draft.metaDescription}`,
        "",
        "The draft is the deliverable. Review it, then approve to publish through Wix Blog.",
      ].join("\n"),
      repoPath: "",
      route: draft.targetUrl ?? null,
      branch: null,
      status: "AWAITING_REVIEW",
  }, input);
}

export async function approveAndPublishWixArticle(
  taskId: string,
  userId: string,
  reviewVersion?: { taskUpdatedAt: string; draftUpdatedAt: string },
) {
  const originalOwner = typeof userId === "string" && userId.trim() ? userId : "";
  if (!originalOwner) throw new ResearchServiceError("The original owner is required to approve publication", 409);
  const versionDate = (value: string | undefined) => {
    if (value === undefined) return null;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date : null;
  };
  const reviewedTaskAt = reviewVersion ? versionDate(reviewVersion.taskUpdatedAt) : null;
  const reviewedDraftAt = reviewVersion ? versionDate(reviewVersion.draftUpdatedAt) : null;
  if (reviewVersion && (!reviewedTaskAt || !reviewedDraftAt)) {
    throw new ResearchServiceError("The review version is invalid; refresh the article before approving", 409);
  }
  const task = await db.agentTask.findUnique({
    where: { id: taskId, site: { retiredAt: null } },
    select: {
      id: true, kind: true, status: true, draftId: true, siteId: true, actionId: true, actionRevision: true, updatedAt: true,
      site: { select: { id: true, projectId: true, domain: true, retiredAt: true, connectorBinding: { select: { status: true, executor: true } } } },
      action: { select: { id: true, siteId: true, projectId: true, revision: true, status: true, targetUrl: true } },
      draft: { select: { id: true, siteId: true, actionId: true, updatedAt: true, brief: true } },
    },
  });
  if (!task) throw new ResearchServiceError("Agent task not found", 404);
  if (task.kind !== "wix_article") throw new ResearchServiceError("This task is not an article task", 409);
  if (task.status !== "AWAITING_REVIEW") {
    throw new ResearchServiceError(`Approve a task in AWAITING_REVIEW, not ${task.status}`, 409);
  }
  if (!task.draftId) throw new ResearchServiceError("The task has no draft", 409);
  if (!task.site || !task.site.projectId || task.site.retiredAt !== null || task.site.id !== task.siteId ||
      !task.action || task.action.id !== task.actionId || task.action.siteId !== task.siteId ||
      task.action.projectId !== task.site.projectId || task.action.revision !== task.actionRevision ||
      !["DRAFT_READY", "APPROVED"].includes(task.action.status) ||
      !task.draft || task.draft.id !== task.draftId || task.draft.siteId !== task.siteId ||
      task.draft.actionId !== task.action.id || !draftMatchesAction(task.draft, task.action) ||
      (reviewedTaskAt && task.updatedAt.getTime() !== reviewedTaskAt.getTime()) ||
      (reviewedDraftAt && task.draft.updatedAt.getTime() !== reviewedDraftAt.getTime())) {
    throw new ResearchServiceError("This draft no longer matches the article task", 409);
  }
  if ((await resolveSiteAuthority(task.site)).managed) {
    throw new ResearchServiceError("This site is owned by another execution connector", 409);
  }

  const claimed = await db.agentTask.updateMany({
    where: {
      id: task.id,
      siteId: task.siteId,
      actionId: task.action.id,
      actionRevision: task.actionRevision,
      draftId: task.draftId,
      status: "AWAITING_REVIEW",
      site: { is: { retiredAt: null, projectId: task.site.projectId } },
      action: {
        is: {
          id: task.action.id,
          siteId: task.siteId,
          projectId: task.site.projectId,
          revision: task.actionRevision,
          status: task.action.status,
          targetUrl: task.action.targetUrl,
        },
      },
      updatedAt: task.updatedAt,
      draft: { is: { id: task.draftId, siteId: task.siteId, actionId: task.action.id, updatedAt: task.draft.updatedAt } },
    },
    data: { status: "PUBLISHING", errorCode: null },
  });
  if (claimed.count !== 1) {
    throw new ResearchServiceError("Another owner action changed this article task; refresh and retry", 409);
  }
  try {
    const claimedTask = await db.agentTask.findUnique({
      where: { id: task.id },
      select: { updatedAt: true, status: true, siteId: true, actionId: true, actionRevision: true, draftId: true },
    });
    if (!claimedTask || claimedTask.status !== "PUBLISHING" || claimedTask.siteId !== task.siteId ||
        claimedTask.actionId !== task.action.id || claimedTask.actionRevision !== task.actionRevision ||
        claimedTask.draftId !== task.draftId) {
      throw new ResearchServiceError("The claimed article task changed before publication", 409);
    }
    const deliveryGuard = {
      taskId: task.id,
      siteId: task.siteId,
      projectId: task.site.projectId,
      actionId: task.action.id,
      actionRevision: task.actionRevision,
      actionStatus: task.action.status,
      targetUrl: task.action.targetUrl,
      draftId: task.draftId,
      taskUpdatedAt: claimedTask.updatedAt,
    };
    const delivery = await approveAndPublishWixBlogDraft(
      task.draftId,
      originalOwner,
      task.draft.updatedAt,
      deliveryGuard,
    );
    const payload = (delivery.payload ?? {}) as Record<string, unknown>;
    const liveUrl = typeof payload.live_url === "string" ? payload.live_url : null;
    const receiptConfirmed = delivery.status === "PUBLISHED" &&
      typeof delivery.externalId === "string" && delivery.externalId.length > 0 &&
      liveUrl !== null && liveUrl.length > 0 &&
      payload.readback_verified === true;
    if (!receiptConfirmed) throw new ResearchServiceError("Wix Blog publication receipt was not confirmed", 502);
    const result = {
      delivery: {
        platform: "wix_blog",
        externalId: delivery.externalId,
        status: delivery.status,
        liveUrl,
        recorded: delivery.recorded,
        payload,
      },
    } as never;
    const published = await db.agentTask.updateMany({
      where: {
        id: task.id,
        siteId: task.siteId,
        actionId: task.action.id,
        actionRevision: task.actionRevision,
        draftId: task.draftId,
        status: "PUBLISHING",
      },
      data: { status: "PUBLISHED", publishedUrl: liveUrl, result, errorCode: null },
    });
    if (published.count !== 1) {
      // The external receipt is still useful even when a newer action superseded this task.
      await db.agentTask.updateMany({
        where: { id: task.id, siteId: task.siteId, actionId: task.action.id, actionRevision: task.actionRevision, draftId: task.draftId, status: "PUBLISHING" },
        data: { result },
      });
      return db.agentTask.findUnique({ where: { id: task.id } });
    }
    const saved = await db.agentTask.findUnique({ where: { id: task.id } });
    if (delivery.recorded && liveUrl) {
      await markOpportunityTaskDelivered(task.id, originalOwner).catch(() => undefined);
    }
    return saved;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Publishing failed";
    await db.agentTask.updateMany({
      where: {
        id: task.id,
        siteId: task.siteId,
        actionId: task.action.id,
        actionRevision: task.actionRevision,
        draftId: task.draftId,
        status: "PUBLISHING",
      },
      data: { status: "FAILED", errorCode: message.slice(0, 120), result: { deliveryError: message.slice(0, 1_000) } as never },
    });
    throw error;
  }
}
