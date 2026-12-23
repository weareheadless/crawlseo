import { db } from "@/lib/db";
import { resolveProjectId, resolveSiteId as resolveSite } from "@/lib/platform/platform-ref";
import { authorizedPlatformRequest, noStore, unauthorized } from "@/lib/platform/internal-auth";
import {
  ExecutionError,
  reportOpportunityWork,
  type DeliveryStatus,
  type ExecutionWorkKind,
} from "@/lib/opportunities/external-execution";

/**
 * The platform reports work it implemented on its own site, through the same
 * execution intake as MCP and the local CLI.
 *
 * The platform holds the owner's site editor, so it is the executor here: it
 * reports only what it did (executor, work kind, status, note and the page) and
 * CrawlSEO decides what that means for the opportunity or monthly initiative.
 * The id is either an opportunity id or a monthly initiative id, exactly as the
 * brief read accepts either.
 *
 * Same bearer token and app-to-app contract as every other /api/internal/platform
 * route; the platform never holds a per-tenant credential for this.
 */
const FIELDS = [
  "siteId",
  "executorId",
  "workKind",
  "status",
  "note",
  "commitSha",
  "pullRequestUrl",
  "deployedUrl",
  "idempotencyKey",
] as const;

function optionalString(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new ExecutionError(`${field} must be a string`, 400);
  const trimmed = value.trim();
  return trimmed || null;
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new ExecutionError(`${field} is required`, 400);
  return value.trim();
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ projectId: string; opportunityId: string }> },
): Promise<Response> {
  if (!authorizedPlatformRequest(req)) return unauthorized();

  const { projectId: rawProjectId, opportunityId } = await params;
  const projectId = await resolveProjectId(rawProjectId);
  if (!projectId) return noStore({ error: "Project not found" }, 404);

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return noStore({ error: "Body must be JSON" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return noStore({ error: "Body must be a JSON object" }, 400);
  }
  const input = body as Record<string, unknown>;
  const unknown = Object.keys(input).filter((key) => !(FIELDS as readonly string[]).includes(key));
  if (unknown.length) return noStore({ error: `Unsupported field(s): ${unknown.join(", ")}` }, 400);

  try {
    const project = await db.project.findUnique({ where: { id: projectId }, select: { id: true } });
    if (!project) return noStore({ error: "Project not found" }, 404);

    const requestedRef = optionalString(input.siteId, "siteId");
    const requestedSiteId = requestedRef ? ((await resolveSite(requestedRef)) ?? requestedRef) : null;
    const site = requestedSiteId
      ? await db.site.findFirst({ where: { id: requestedSiteId, projectId }, select: { id: true } })
      : await db.site.findFirst({ where: { projectId }, orderBy: { createdAt: "asc" }, select: { id: true } });
    if (!site) {
      return noStore(
        { error: requestedSiteId ? "Site not found in this project" : "Project has no site" },
        requestedSiteId ? 404 : 409,
      );
    }

    const workKind = requiredString(input.workKind, "workKind") as ExecutionWorkKind;
    if (!["code_change", "content", "configuration", "external"].includes(workKind)) {
      return noStore({ error: "workKind must be one of code_change, content, configuration, external" }, 400);
    }
    const statusValue = optionalString(input.status, "status");
    if (statusValue && statusValue !== "delivered" && statusValue !== "in_progress") {
      return noStore({ error: "status must be delivered or in_progress" }, 400);
    }

    const result = await reportOpportunityWork(db, projectId, {
      siteId: site.id,
      opportunityId,
      executorId: requiredString(input.executorId, "executorId"),
      workKind,
      status: (statusValue as DeliveryStatus | null) ?? "delivered",
      note: requiredString(input.note, "note"),
      commitSha: optionalString(input.commitSha, "commitSha"),
      pullRequestUrl: optionalString(input.pullRequestUrl, "pullRequestUrl"),
      deployedUrl: optionalString(input.deployedUrl, "deployedUrl"),
      idempotencyKey: optionalString(input.idempotencyKey, "idempotencyKey"),
    });
    return noStore(result);
  } catch (error) {
    if (error instanceof ExecutionError) return noStore({ error: error.message }, error.status);
    console.error("[platform] report work failed", error instanceof Error ? error.message : "unknown");
    return noStore({ error: "Could not report the work" }, 500);
  }
}
