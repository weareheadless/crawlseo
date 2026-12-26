import { resolveProjectId } from "@/lib/platform/platform-ref";
import { authorizePlatformCaller, noStore } from "@/lib/platform/internal-auth";
import { getArticleKeywordResearch } from "@/lib/dataforseo/article-research";
import { researchError } from "@/lib/platform/keyword-research-http";

/** One keyword research run of a platform tenant: status, normalized keywords and provider receipt. */
export async function GET(req: Request, { params }: { params: Promise<{ projectId: string; runId: string }> }) {
  const caller = await authorizePlatformCaller(req);
  if (caller instanceof Response) return caller;
  const { projectId: raw, runId } = await params;
  const projectId = await resolveProjectId(raw);
  if (!projectId) return noStore({ error: "Project not found" }, 404);
  if (caller.actor === "workspace-gateway" && !caller.claims.crawlseo_projects.includes(projectId)) {
    return noStore({ error: "Forbidden" }, 403);
  }
  try {
    return noStore(await getArticleKeywordResearch(projectId, runId));
  } catch (error) {
    return researchError(error);
  }
}
