import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { ResearchServiceError } from "@/lib/research/service";
import { assertPreparation, checkPreparationDispatch, verifyPreparation, type PreparationGuard } from "@/lib/research/local-preparation";
import { addAgentMessage } from "@/lib/agent-tasks/chat";
import { enqueueJob } from "@/lib/jobs/queue";
import { JobKind } from "@prisma/client";
import {
  createEditorialPost,
  editorialTerminal,
  getEditorialPost,
  type EditorialArtifact,
} from "@/lib/editorial-service/client";
import { buildEditorialBrief } from "@/lib/editorial-service/brief";

/**
 * The article lane, written by the editorial service.
 *
 * A new article is an async job: the brief goes out, the agent task sits at
 * RUNNING with the editorial post id in its result, and a reconciler turns the
 * verified artifact into the ContentDraft a human reviews. CrawlSEO still owns
 * approval and Wix Blog delivery; editorial never publishes here.
 */

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export async function startEditorialArticleTask(input: PreparationGuard & {
  actionId: string;
  operatorInstructions?: string;
}) {
  const action = await db.researchAction.findUnique({
    where: { id: input.actionId, revision: input.expectedRevision, site: { retiredAt: null } },
    include: { site: { select: { projectId: true } } },
  });
  if (!action) throw new ResearchServiceError("Research action not found", 404);
  assertPreparation(action, input);
  await checkPreparationDispatch(action, input);

  // One task per action revision. A failed attempt on the same revision is
  // reopened rather than duplicated, so a held or errored article can be retried
  // after the human fixes the brief.
  const previous = await db.agentTask.findUnique({
    where: { actionId_actionRevision: { actionId: action.id, actionRevision: action.revision } },
    select: { id: true, status: true, kind: true, siteId: true, updatedAt: true },
  });
  if (previous && (previous.siteId !== action.siteId || previous.kind !== "wix_article" ||
      !["FAILED", "CANCELLED"].includes(previous.status))) {
    throw new ResearchServiceError(`An agent task for revision ${action.revision} already exists`, 409);
  }

  const { brief, tenant, locale } = await buildEditorialBrief({
    actionId: action.id,
    operatorInstructions: input.operatorInstructions,
    retryOf: previous?.updatedAt,
    expectedRevision: action.revision,
  });
  await verifyPreparation(db, action);
  // The brief may take long enough for this dispatch attempt to be superseded.
  // Revalidate at the external boundary, then lock again with task/job creation.
  await checkPreparationDispatch(action, input);
  const created = await createEditorialPost(brief);
  const intent = record(action.evidence).intent;
  const result = {
    editorial: { post_id: created.postId, tenant, locale, state: created.state },
    action_revision: action.revision,
    intent: typeof intent === "string" ? intent : "informational",
  };

  return db.$transaction(async (tx) => {
    await verifyPreparation(tx, action, input);
    const data = {
      siteId: action.siteId,
      actionId: action.id,
      actionRevision: action.revision,
      kind: "wix_article",
      title: action.title,
      goal: action.recommendation,
      prompt: [
        `Article: ${action.title}`,
        "",
        "Editorial is writing and verifying the draft from the site's own pages.",
        "The task moves to review when the verified artifact arrives; the review is the gate.",
        "Approval publishes through Wix Blog. Editorial never publishes.",
      ].join("\n"),
      repoPath: "",
      route: action.targetUrl ?? null,
      branch: null,
      status: "RUNNING" as const,
      startedAt: new Date(),
      result,
    };
    const task = previous
      ? await tx.agentTask.update({
          where: {
            id: previous.id, siteId: action.siteId, actionId: action.id, actionRevision: action.revision,
            kind: previous.kind, status: previous.status, updatedAt: previous.updatedAt,
          },
          data: { ...data, completedAt: null, draftId: null, errorCode: null },
        })
      : await tx.agentTask.create({ data });
    const job = await enqueueJob({
      siteId: action.siteId,
      projectId: action.site.projectId,
      kind: JobKind.EDITORIAL_ARTICLE,
      payload: { agentTaskId: task.id, postId: created.postId },
      idempotencyKey: `editorial:${created.postId}`,
      maxAttempts: 10,
    }, tx);
    if (job.projectId !== action.site.projectId || record(job.payload).agentTaskId !== task.id ||
        record(job.payload).postId !== created.postId || !["PENDING", "RUNNING"].includes(job.status)) {
      throw new ResearchServiceError("Editorial poll job does not match the current task", 409);
    }
    return task;
  }, { isolationLevel: "Serializable" });
}

function claimCounts(artifact: EditorialArtifact) {
  return {
    supported: artifact.claims.filter((claim) => claim.verdict === "supported").length,
    removed: artifact.claims.filter((claim) => claim.verdict === "removed").length,
    unsupported: artifact.claims.filter((claim) => claim.verdict === "unsupported").length,
  };
}

/**
 * Move a running article task to review, failure or "not yet".
 *
 * Returns "waiting" while editorial is still working so the caller can defer
 * the job without spending an attempt.
 */
export async function reconcileEditorialArticleTask(
  agentTaskId: string,
  expected?: { siteId: string; postId: string },
): Promise<"waiting" | "review" | "failed"> {
  const task = await db.agentTask.findUnique({
    where: { id: agentTaskId, siteId: expected?.siteId, site: { retiredAt: null } },
    include: { action: true },
  });
  if (!task || task.kind !== "wix_article" || !task.action) return "failed";
  const action = task.action;
  const editorial = record(record(task.result).editorial);
  const postId = typeof editorial.post_id === "string" ? editorial.post_id : "";
  const locale = typeof editorial.locale === "string" ? editorial.locale : "";
  if ((expected && postId !== expected.postId) || task.siteId !== action.siteId ||
      task.actionRevision !== action.revision || record(task.result).action_revision !== action.revision) return "failed";
  if (task.status !== "RUNNING") return task.status === "AWAITING_REVIEW" ? "review" : "failed";
  if (!["APPROVED", "DRAFTING", "DRAFT_READY", "PROPOSED"].includes(action.status)) return "failed";
  // A fast worker can claim the job before its dispatcher has released the preparation lease.
  if (action.localPreparationUntil && action.localPreparationUntil.getTime() > Date.now()) return "waiting";
  assertPreparation(action, {});
  const storedIntent = record(task.result).intent;
  const intent = typeof storedIntent === "string" ? storedIntent : "informational";
  const post = postId ? await getEditorialPost(postId) : null;
  if (post && (post.id !== postId || post.tenant !== editorial.tenant)) {
    throw new ResearchServiceError("Editorial returned a different post or tenant", 409);
  }
  const where = {
    id: task.id, siteId: task.siteId, kind: task.kind, status: "RUNNING", updatedAt: task.updatedAt,
    actionId: action.id, actionRevision: action.revision, result: { equals: task.result ?? Prisma.DbNull },
  } satisfies Prisma.AgentTaskWhereUniqueInput;
  const outcome = await db.$transaction(async (tx) => {
    await verifyPreparation(tx, action);
    const progress = { ...editorial, state: post?.state ?? "failed" };
    if (post && !editorialTerminal(post.state)) {
      await tx.agentTask.update({
        where, data: { result: { ...record(task.result), editorial: progress } as Prisma.InputJsonValue },
      });
      return { status: "waiting", message: null } as const;
    }
    const artifact = post?.artifacts[locale];
    if (!post || !["ready", "published"].includes(post.state) || !artifact || artifact.locale !== locale ||
        !["verified", "published"].includes(artifact.status) || !artifact.content_hash) {
      const code = !post ? "POST_ID_MISSING" : ["ready", "published"].includes(post.state)
        ? "ARTIFACT_INVALID" : post.state.toUpperCase();
      const reason = post?.error || code;
      await tx.agentTask.update({
        where, data: {
          status: "FAILED", completedAt: new Date(), errorCode: `EDITORIAL_${code}`,
          result: {
            ...record(task.result), editorial: { ...progress, error: reason }, editorialError: reason,
          } as Prisma.InputJsonValue,
        },
      });
      return { status: "failed", message: `Editorial: ${reason}. No verified draft is available for review.` } as const;
    }

    // An interrupted older worker may have stored a draft before linking it.
    const existing = await tx.contentDraft.findFirst({
      where: {
        siteId: task.siteId, actionId: action.id, provider: "editorial", format: "article",
        AND: [
          { brief: { path: ["action", "id"], equals: action.id } },
          { brief: { path: ["action", "revision"], equals: action.revision } },
          { brief: { path: ["editorial", "post_id"], equals: post.id } },
          { brief: { path: ["editorial", "content_hash"], equals: artifact.content_hash } },
        ],
      },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    const draft = existing ?? await tx.contentDraft.create({
        data: {
          siteId: task.siteId,
          actionId: action.id,
          opportunityKey: action.id,
          actionKind: "article",
          format: "article",
          primaryQuery: artifact.primary_keyword,
          targetUrl: null,
          intent,
          title: artifact.title,
          slug: artifact.slug,
          metaTitle: artifact.meta_title,
          metaDescription: artifact.meta_description,
          excerpt: artifact.excerpt,
          markdown: artifact.body_markdown,
          outline: artifact.outline as unknown as Prisma.InputJsonValue,
          assets: artifact.assets?.length
            ? (artifact.assets as unknown as Prisma.InputJsonValue)
            : undefined,
          brief: {
            schema_version: 2,
            source: "editorial",
            action: { id: action.id, revision: action.revision },
            editorial: {
              post_id: post.id,
              content_hash: artifact.content_hash,
              revision: artifact.revision,
              model: String(artifact.editorial?.model ?? ""),
              coverage: artifact.coverage,
              claims: claimCounts(artifact),
              sources: artifact.sources.map((source) => ({
                url: source.url,
                title: source.title,
                sha256: source.sha256,
              })),
            },
          } as Prisma.InputJsonValue,
          model: `editorial/${String(artifact.editorial?.model ?? "unknown")}`,
          provider: "editorial",
        },
      });

    const claims = claimCounts(artifact);
    await tx.agentTask.update({
      where,
      data: {
        draftId: draft.id, title: artifact.title, route: null, status: "AWAITING_REVIEW",
        result: {
          ...record(task.result),
          editorial: {
            ...progress, content_hash: artifact.content_hash, title: artifact.title, slug: artifact.slug,
            claims, sources: artifact.sources.map((source) => source.url),
          },
          draftId: draft.id,
        } as Prisma.InputJsonValue,
      },
    });
    return {
      status: "review",
      message: `Editorial finished at ${post.state}: ${artifact.title}. ` +
        `${claims.supported} supported claim(s), ${claims.removed} removed, ${claims.unsupported} unsupported.`,
    } as const;
  }, { isolationLevel: "Serializable" });
  if (outcome.message) await addAgentMessage(task.id, outcome.message, "SYSTEM").catch(() => undefined);
  return outcome.status;
}
