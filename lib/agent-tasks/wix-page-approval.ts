import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { db } from "@/lib/db";
import { pageReview } from "@/lib/agent-tasks/wix-page-review";
import { pageProblems } from "@/lib/agent-tasks/wix-page-prompt";
import { resolveSiteAuthority } from "@/lib/research/execution-authority";
import { draftMatchesAction } from "@/lib/research/local-preparation";
import { ResearchServiceError } from "@/lib/research/service";
import { getSiteDeliveryConfig } from "@/lib/site-delivery/config";

export type PageReviewVersion = { taskUpdatedAt: string; pageDigest: string };

// Only the approval and worker paths write this column. Result is for display.
const packetSchema = z.object({ id: z.string().min(1), htmlSha256: z.string().regex(/^[a-f0-9]{64}$/) });
const approvalSchema = z.object({
  confirmedBy: z.string().trim().min(1),
  taskUpdatedAt: z.string().datetime(),
  pageDigest: z.string().regex(/^[a-f0-9]{64}$/),
  destination: z.string().regex(/^[a-f0-9]{64}$/),
  claimId: z.string().uuid(),
  attempts: z.number().int().nonnegative(),
  components: z.array(z.object({
    tag: z.string().min(1), packetKey: z.string().min(1), packets: z.array(packetSchema).min(1),
  })),
  navigationPackets: z.array(packetSchema),
});

function stale(): never {
  throw new ResearchServiceError("The reviewed page or its approval was superseded. Refresh before delivering.", 409);
}

function loadPage(taskId: string) {
  return db.agentTask.findUnique({
    where: { id: taskId },
    select: {
      id: true, siteId: true, kind: true, status: true, title: true, updatedAt: true,
      actionId: true, actionRevision: true, route: true, draftId: true, result: true, pageApproval: true,
      action: { select: {
        id: true, siteId: true, projectId: true, revision: true, status: true, targetUrl: true,
        preparationStatus: true, preparationRequestId: true,
      } },
      site: { select: {
        id: true, domain: true, projectId: true, retiredAt: true, siteProfile: { select: { language: true } },
        connectorBinding: { select: { executor: true, status: true, generation: true } },
      } },
      draft: { select: { id: true, updatedAt: true, status: true, actionId: true, siteId: true, brief: true } },
      artifacts: {
        where: { OR: [{ kind: { startsWith: "page_html" } }, { kind: "navigation_edits" }] },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { kind: true, content: true },
      },
    },
  });
}

async function snapshot(task: NonNullable<Awaited<ReturnType<typeof loadPage>>>) {
  const { site, action, draft, route } = task;
  if (task.kind !== "wix_page" || !site.projectId || site.retiredAt || site.id !== task.siteId ||
      !action || action.id !== task.actionId || action.siteId !== task.siteId ||
      action.projectId !== site.projectId || action.revision !== task.actionRevision ||
      !["APPROVED", "DRAFT_READY", "PROPOSED"].includes(action.status) ||
      action.preparationStatus === "CANCELLED" || action.preparationRequestId != null ||
      (task.draftId && (!draft || draft.id !== task.draftId || draft.status !== "READY" ||
        !draftMatchesAction(draft, action)))) stale();
  if (!route || !route.startsWith("/") || route === "/" || /[?#\\\s]/.test(route) ||
      route.includes("//") || route.split("/").some((part) => part === "." || part === "..")) {
    throw new ResearchServiceError("Set an exact non-root page route before delivery", 409);
  }
  if ((site.connectorBinding && site.connectorBinding.status !== "ACTIVE") || (await resolveSiteAuthority(site)).managed) {
    throw new ResearchServiceError("This site is no longer available for local delivery", 409);
  }
  const config = await getSiteDeliveryConfig(task.siteId);
  if (!config?.enabled || !config.bridgeAlias.trim()) throw new ResearchServiceError("Wix delivery is disabled", 409);
  const destination = createHash("sha256").update(JSON.stringify([
    config.bridgeAlias, config.repoPath, config.adapters, site.connectorBinding?.generation,
  ])).digest("hex");
  const review = await pageReview(task);
  const variants = review.variants.map((variant) => {
    if (!variant.html || pageProblems(variant.html, task.id).length) {
      throw new ResearchServiceError(`The reviewed page is incomplete for ${variant.code}`, 409);
    }
    return { ...variant, html: variant.html };
  });
  const navigation = review.navigation?.trim() === "null" ? null : review.navigation;
  if (!variants.length || (!config.repoPath && (variants.length > 1 || navigation !== null))) {
    throw new ResearchServiceError("Check the published locales and connected repository before delivery", 409);
  }
  return { task, site, action, route, config, destination, variants, navigation, pageDigest: review.pageDigest };
}

/** One claimant may publish these bytes. A resume inherits the original human and destination. */
export async function claimPage(
  taskId: string,
  request: { confirmedBy: string; version: PageReviewVersion } | { siteId?: string; claimId?: string },
) {
  const task = await loadPage(taskId);
  if (!task) throw new ResearchServiceError("Agent task not found", 404);
  const approving = "confirmedBy" in request;
  if (!approving && request.siteId !== undefined && task.siteId !== request.siteId) stale();
  if (!approving && (task.kind !== "wix_page" || task.status !== "AWAITING_TARGET")) return null;
  if (approving && (task.status !== "AWAITING_REVIEW" || request.version?.taskUpdatedAt !== task.updatedAt.toISOString())) stale();
  const page = await snapshot(task);
  const { action, site, destination, pageDigest } = page;
  const parsed = approvalSchema.safeParse(approving ? {
    confirmedBy: request.confirmedBy, taskUpdatedAt: request.version.taskUpdatedAt, pageDigest: request.version.pageDigest,
    destination, claimId: randomUUID(), attempts: 0, components: [], navigationPackets: [],
  } : task.pageApproval);
  if (!parsed.success || parsed.data.pageDigest !== pageDigest || parsed.data.destination !== destination ||
      (parsed.data.components.length && parsed.data.components.length !== page.variants.length) ||
      Boolean(parsed.data.navigationPackets.length) !== Boolean(parsed.data.components.length && page.navigation !== null)) stale();
  if (!approving && request.claimId !== undefined && parsed.data.claimId !== request.claimId) return null;
  const approval = approving ? parsed.data : { ...parsed.data, claimId: randomUUID() };
  const identity = {
    id: task.id, siteId: task.siteId, kind: task.kind, actionId: action.id,
    actionRevision: action.revision, draftId: task.draftId, route: page.route,
  };
  const claimed = await db.agentTask.updateMany({
    where: {
      ...identity, status: task.status, updatedAt: task.updatedAt,
      ...(!approving ? { pageApproval: { equals: parsed.data } } : {}),
      site: { is: { projectId: site.projectId, retiredAt: null, domain: site.domain } },
      action: { is: {
        id: action.id, siteId: task.siteId, projectId: site.projectId, revision: action.revision,
        targetUrl: action.targetUrl, status: action.status, preparationRequestId: null,
      } },
      ...(task.draft ? { draft: { is: {
        id: task.draft.id, actionId: action.id, siteId: task.siteId, updatedAt: task.draft.updatedAt, status: "READY",
      } } } : {}),
    },
    data: {
      status: "PUBLISHING", pageApproval: approval, errorCode: null, publishedUrl: null,
      bridgeReceiptId: null, completedAt: null,
    },
  });
  if (claimed.count !== 1) stale();
  const where = { ...identity, status: "PUBLISHING" as const, pageApproval: { equals: approval } };
  const beforeWrite = async () => {
    const current = await loadPage(task.id);
    if (!current || current.status !== "PUBLISHING") stale();
    const saved = approvalSchema.safeParse(current.pageApproval);
    if (!saved.success || saved.data.claimId !== approval.claimId || saved.data.confirmedBy !== approval.confirmedBy ||
        saved.data.pageDigest !== pageDigest || saved.data.destination !== destination) stale();
    const live = await snapshot(current);
    if (live.pageDigest !== pageDigest || live.destination !== destination) stale();
  };
  return { ...page, approval, where, beforeWrite, approving };
}

export type PageClaim = NonNullable<Awaited<ReturnType<typeof claimPage>>>;
