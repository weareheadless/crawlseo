import { authorizePlatformDashboard, noStore } from "@/lib/platform/internal-auth";
import { PlatformHttpError } from "@/lib/platform/http-error";
import { moveTenantToOwnWorkspace } from "@/lib/platform/tenant-provisioning";

/**
 * Move the customer's `platform:<customerId>` project into its own workspace.
 * Dashboard caller only. Dry run unless `?apply=1`; a repeat is a no-op
 * (`moved: false`). The response names the new workspace id, which the
 * dashboard stores with the project credential.
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ customerId: string }> },
): Promise<Response> {
  const denied = authorizePlatformDashboard(req);
  if (denied) return denied;
  const { customerId } = await params;
  const apply = new URL(req.url).searchParams.get("apply") === "1";
  try {
    return noStore(await moveTenantToOwnWorkspace(customerId, { apply }));
  } catch (error) {
    if (error instanceof PlatformHttpError) return noStore({ error: error.message }, error.status);
    console.error("[platform] workspace move failed:", error instanceof Error ? error.message : "unknown");
    return noStore({ error: "Workspace move failed" }, 500);
  }
}
