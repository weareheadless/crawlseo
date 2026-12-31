import { getUserIdFromCookies } from "@/lib/session-helper";
import { userOwnsAgentTask } from "@/lib/auth/research-action-access";
import { db } from "@/lib/db";
import { approveAndDeliverWixPage } from "@/lib/agent-tasks/wix-page";
import { approveAndPublishWixArticle } from "@/lib/agent-tasks/wix-article";
import { ResearchServiceError } from "@/lib/research/service";

/**
 * One human action: approve the reviewed deliverable and let the agent deliver
 * it. A page whose Wix route does not exist yet returns 202 with the route to
 * create; the worker resumes delivery without another click.
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ taskId: string }> },
) {
  const userId = await getUserIdFromCookies();
  if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const { taskId } = await params;
  if (!(await userOwnsAgentTask(taskId, userId))) {
    return Response.json({ error: "Agent task not found" }, { status: 404 });
  }
  const task = await db.agentTask.findUnique({ where: { id: taskId }, select: { kind: true } });
  if (!task) return Response.json({ error: "Agent task not found" }, { status: 404 });

  try {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return Response.json({ error: "A reviewed version is required" }, { status: 400 });
    }
    const reviewVersion = body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>).reviewVersion
      : null;
    const validDate = (value: unknown) =>
      typeof value === "string" &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
      Number.isFinite(new Date(value).getTime()) &&
      new Date(value).toISOString() === value;
    if (!reviewVersion || typeof reviewVersion !== "object" || Array.isArray(reviewVersion)) {
      return Response.json({ error: "A reviewed version is required" }, { status: 400 });
    }
    const version = reviewVersion as Record<string, unknown>;
    if (!validDate(version.taskUpdatedAt)) {
      return Response.json({ error: "The reviewed task version is invalid" }, { status: 400 });
    }
    if (task.kind === "wix_article") {
      if (!validDate(version.draftUpdatedAt)) {
        return Response.json({ error: "The reviewed article draft version is invalid" }, { status: 400 });
      }
      const published = await approveAndPublishWixArticle(taskId, userId, {
        taskUpdatedAt: version.taskUpdatedAt as string,
        draftUpdatedAt: version.draftUpdatedAt as string,
      });
      const status = typeof published?.status === "string" ? published.status.toLowerCase() : "unknown";
      return Response.json(
        { status, task: published },
        { status: status === "awaiting_target" ? 202 : status === "failed" ? 502 : 200 },
      );
    }
    if (task.kind !== "wix_page") {
      return Response.json({ error: "Reviewed versions are supported only for Wix tasks" }, { status: 409 });
    }
    if (typeof version.pageDigest !== "string" || !/^[a-f0-9]{64}$/i.test(version.pageDigest)) {
      return Response.json({ error: "The reviewed page version is invalid" }, { status: 400 });
    }
    const result = await approveAndDeliverWixPage(taskId, userId, {
      taskUpdatedAt: version.taskUpdatedAt as string,
      pageDigest: version.pageDigest,
    });
    if (result.status === "awaiting_target") {
      return Response.json(result, { status: 202 });
    }
    if (result.status === "failed") {
      const error = typeof result.error === "string" && result.error.trim()
        ? result.error
        : "Wix page delivery failed without a reported reason";
      return Response.json({ ...result, error }, { status: 502 });
    }
    return Response.json(result);
  } catch (error) {
    if (error instanceof ResearchServiceError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    console.error("Wix delivery error:", error);
    return Response.json({ error: error instanceof Error ? error.message : "Delivery failed" }, { status: 500 });
  }
}
