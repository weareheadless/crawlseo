import { authorizePlatformDashboard, noStore } from "@/lib/platform/internal-auth";
import { PlatformHttpError } from "@/lib/platform/http-error";
import {
  ensurePlatformTenant,
  retirePlatformTenant,
} from "@/lib/platform/tenant-provisioning";

/**
 * Platform tenant provisioning (TENANT-FROM-ZERO step 4a). Dashboard caller only.
 *
 * PUT creates or resolves the CrawlSEO workspace and project for the customer
 * id, returning a new credential only when the project is created or when
 * `?reissue=1` explicitly rotates it. DELETE retires the tenant and reports
 * rows changed, so a repeat returns zeros.
 */
function failure(error: unknown): Response {
  if (error instanceof PlatformHttpError) {
    return noStore({ error: error.message }, error.status);
  }
  console.error("[platform] tenant route failed:", error instanceof Error ? error.message : "unknown");
  return noStore({ error: "Tenant provisioning failed" }, 500);
}

export async function PUT(
  req: Request,
  { params }: { params: Promise<{ customerId: string }> }
): Promise<Response> {
  const denied = authorizePlatformDashboard(req);
  if (denied) return denied;
  const { customerId } = await params;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return noStore({ error: "Body must be JSON" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return noStore({ error: "Body must be a JSON object" }, 400);
  }
  const values = body as Record<string, unknown>;
  const name = values.name;
  if (typeof name !== "string" || !name.trim()) {
    return noStore({ error: "A non-empty name is required" }, 400);
  }
  if (values.adoptProjectId !== undefined && typeof values.adoptProjectId !== "string") {
    return noStore({ error: "adoptProjectId must be a string" }, 400);
  }
  const reissue = new URL(req.url).searchParams.get("reissue") === "1";
  try {
    const result = await ensurePlatformTenant({
      customerId,
      name,
      reissue,
      ...(typeof values.adoptProjectId === "string" ? { adoptProjectId: values.adoptProjectId } : {}),
    });
    return noStore(result);
  } catch (error) {
    return failure(error);
  }
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ customerId: string }> }
): Promise<Response> {
  const denied = authorizePlatformDashboard(req);
  if (denied) return denied;
  const { customerId } = await params;
  try {
    const result = await retirePlatformTenant(customerId);
    return noStore(result);
  } catch (error) {
    return failure(error);
  }
}
