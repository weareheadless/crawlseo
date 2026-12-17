import { authorizePlatformDashboard, noStore } from "@/lib/platform/internal-auth";
import { PlatformHttpError } from "@/lib/platform/http-error";
import { connectPlatformSiteGoogle } from "@/lib/platform/google-connect";

/**
 * Platform Google connect (TENANT-FROM-ZERO step 4a). Dashboard caller only.
 *
 * Each requested property is checked through the platform service account:
 * readable, and belonging to the site's domain. A granted provider gets its
 * IntegrationGrant and sync job; a refused one gets a reason and no grant.
 */
function failure(error: unknown): Response {
  if (error instanceof PlatformHttpError) {
    return noStore({ error: error.message }, error.status);
  }
  console.error("[platform] google connect failed:", error instanceof Error ? error.message : "unknown");
  return noStore({ error: "Google connect failed" }, 500);
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ customerId: string; siteRef: string }> }
): Promise<Response> {
  const denied = authorizePlatformDashboard(req);
  if (denied) return denied;
  const { customerId, siteRef } = await params;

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
  if (values.gscProperty !== undefined && typeof values.gscProperty !== "string") {
    return noStore({ error: "gscProperty must be a string" }, 400);
  }
  if (values.ga4Property !== undefined && typeof values.ga4Property !== "string") {
    return noStore({ error: "ga4Property must be a string" }, 400);
  }
  try {
    const result = await connectPlatformSiteGoogle({
      customerId,
      siteRef,
      ...(typeof values.gscProperty === "string" ? { gscProperty: values.gscProperty } : {}),
      ...(typeof values.ga4Property === "string" ? { ga4Property: values.ga4Property } : {}),
    });
    return noStore(result);
  } catch (error) {
    return failure(error);
  }
}
