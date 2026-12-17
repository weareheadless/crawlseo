import { authorizePlatformDashboard, noStore } from "@/lib/platform/internal-auth";
import { PlatformHttpError } from "@/lib/platform/http-error";
import {
  retirePlatformSite,
  upsertPlatformSite,
} from "@/lib/platform/tenant-provisioning";

/**
 * Platform site provisioning (TENANT-FROM-ZERO step 4a). Dashboard caller only.
 *
 * PUT creates or updates the CrawlSEO site mapped to the dashboard's site ref;
 * a new site or changed host queues the first crawl and a vitals run. DELETE
 * retires that site.
 */
function failure(error: unknown): Response {
  if (error instanceof PlatformHttpError) {
    return noStore({ error: error.message }, error.status);
  }
  console.error("[platform] site route failed:", error instanceof Error ? error.message : "unknown");
  return noStore({ error: "Site provisioning failed" }, 500);
}

export async function PUT(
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
  if (typeof values.url !== "string" || !values.url.trim()) {
    return noStore({ error: "A url is required" }, 400);
  }
  if (values.name !== undefined && typeof values.name !== "string") {
    return noStore({ error: "name must be a string" }, 400);
  }
  try {
    const result = await upsertPlatformSite({
      customerId,
      siteRef,
      url: values.url,
      ...(typeof values.name === "string" ? { name: values.name } : {}),
    });
    return noStore(result);
  } catch (error) {
    return failure(error);
  }
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ customerId: string; siteRef: string }> }
): Promise<Response> {
  const denied = authorizePlatformDashboard(req);
  if (denied) return denied;
  const { customerId, siteRef } = await params;
  try {
    const result = await retirePlatformSite({ customerId, siteRef });
    return noStore(result);
  } catch (error) {
    return failure(error);
  }
}
