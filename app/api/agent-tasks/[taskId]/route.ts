import { getUserIdFromCookies } from "@/lib/session-helper";
import { db } from "@/lib/db";
import { updateAgentTask } from "@/lib/agent-tasks/service";
import { ResearchServiceError } from "@/lib/research/service";
import { z } from "zod";
import { ZodError } from "zod";
import { userOwnsAgentTask } from "@/lib/auth/research-action-access";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ taskId: string }> },
) {
  const userId = await getUserIdFromCookies();
  if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const { taskId } = await params;
  if (!(await userOwnsAgentTask(taskId, userId))) {
    return Response.json({ error: "Agent task not found" }, { status: 404 });
  }
  const task = await db.agentTask.findUnique({
    where: { id: taskId },
    select: {
      id: true,
      status: true,
      startedAt: true,
      completedAt: true,
      closedAt: true,
      errorCode: true,
      result: true,
      publishedUrl: true,
      commitSha: true,
    },
  });
  if (!task) return Response.json({ error: "Agent task not found" }, { status: 404 });
  return Response.json({ task });
}

const schema = z.object({
  status: z.enum(["READY", "RUNNING", "AWAITING_REVIEW", "AWAITING_TARGET", "CHANGES_REQUESTED", "APPROVED", "COMMITTED", "PUBLISHING", "PUBLISHED", "CLOSED", "COMPLETED", "FAILED", "CANCELLED"]).optional(),
  result: z.unknown().optional(),
  errorCode: z.string().trim().max(120).nullable().optional(),
  branch: z.string().trim().max(200).nullable().optional(),
  worktreePath: z.string().trim().max(500).nullable().optional(),
  commitSha: z.string().trim().max(80).nullable().optional(),
  publishedUrl: z.string().trim().max(2_000).nullable().optional(),
  bridgeReceiptId: z.string().trim().max(200).nullable().optional(),
  route: z.string().trim().max(500).nullable().optional(),
});

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ taskId: string }> },
) {
  const userId = await getUserIdFromCookies();
  if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const { taskId } = await params;
  if (!(await userOwnsAgentTask(taskId, userId))) return Response.json({ error: "Agent task not found" }, { status: 404 });
  try {
    const input = schema.parse(await req.json());
    const current = await db.agentTask.findUnique({
      where: { id: taskId },
      select: { kind: true, status: true, updatedAt: true },
    });
    if (!current) return Response.json({ error: "Agent task not found" }, { status: 404 });
    if (current.kind === "wix_page" || current.kind === "wix_article") {
      const fields = Object.keys(input);
      if (current.status === "PUBLISHING") {
        throw new ResearchServiceError("A Wix task cannot be edited while publication is in progress", 409);
      }
      if (fields.length === 1 && fields[0] === "route") {
        if (current.kind !== "wix_page" || current.status !== "AWAITING_REVIEW") {
          throw new ResearchServiceError("Only a page awaiting review can have its route edited", 409);
        }
      } else if (fields.length === 1 && fields[0] === "status") {
        const next = input.status;
        const valid =
          (next === "CHANGES_REQUESTED" && current.kind === "wix_page" && current.status === "AWAITING_REVIEW") ||
          ((next === "READY" || next === "AWAITING_REVIEW") && current.status === "FAILED") ||
          (next === "CLOSED" && current.status === "PUBLISHED") ||
          (next === "CANCELLED" && ["READY", "RUNNING", "AWAITING_REVIEW", "AWAITING_TARGET", "CHANGES_REQUESTED"].includes(current.status));
        if (!valid) {
          throw new ResearchServiceError("That Wix task status change is not an available human review action", 409);
        }
      } else {
        throw new ResearchServiceError("Wix task updates may only change a review route or an available human status", 409);
      }
    }
    return Response.json({
      task: await updateAgentTask(taskId, input, {
        kind: current.kind,
        status: current.status,
        updatedAt: current.updatedAt,
      }),
    });
  } catch (error) {
    if (error instanceof ZodError) {
      return Response.json({ error: error.issues[0]?.message ?? "Invalid update" }, { status: 400 });
    }
    if (error instanceof ResearchServiceError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    console.error("Agent task update error:", error);
    return Response.json({ error: "Failed to update agent task" }, { status: 500 });
  }
}
