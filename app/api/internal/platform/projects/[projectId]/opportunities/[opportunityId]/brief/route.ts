import { db } from "@/lib/db";
import { resolveProjectId } from "@/lib/platform/platform-ref";
import { readWorkBrief } from "@/lib/opportunities/board";
import { readInitiativeWorkBrief } from "@/lib/opportunities/monthly-initiative-platform";
import { authorizedPlatformRequest, noStore, unauthorized } from "@/lib/platform/internal-auth";

/**
 * One opportunity as the work brief the platform renders into an agent prompt.
 *
 * Returned unchanged from `readWorkBrief`: that function already decides which fields it can
 * honestly fill, and a second interpretation here would drift from the product's own brief.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ projectId: string; opportunityId: string }> },
): Promise<Response> {
  if (!authorizedPlatformRequest(req)) return unauthorized();

  const { projectId: rawProjectId, opportunityId } = await params;
  const projectId = await resolveProjectId(rawProjectId);
  if (!projectId) return noStore({ error: "Project not found" }, 404);
  try {
    const brief = await readWorkBrief(db, projectId, opportunityId);
    return noStore(brief);
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === 404) {
      // An accepted monthly initiative is served by the same endpoint under its own id.
      const initiative = await readInitiativeWorkBrief(db, projectId, opportunityId);
      if (initiative) return noStore(initiative);
      return noStore({ error: "Opportunity not found in this project" }, 404);
    }
    throw error;
  }
}
