import { authorizePlatformDashboard, noStore } from "@/lib/platform/internal-auth";
import { separatePlatformWorkspaces } from "@/lib/platform/tenant-provisioning";

/**
 * Fleet run: every live `platform:<customerId>` project into its own workspace.
 * Dashboard caller only. Dry run unless `?apply=1`. Returns one entry per
 * platform project (`moved: false` when it is already in its own workspace) and
 * the projects that could not be moved.
 */
export async function POST(req: Request): Promise<Response> {
  const denied = authorizePlatformDashboard(req);
  if (denied) return denied;
  const apply = new URL(req.url).searchParams.get("apply") === "1";
  try {
    return noStore(await separatePlatformWorkspaces({ apply }));
  } catch (error) {
    console.error("[platform] workspace separation failed:", error instanceof Error ? error.message : "unknown");
    return noStore({ error: "Workspace separation failed" }, 500);
  }
}
