import { createHash, timingSafeEqual } from "node:crypto";
import { db } from "@/lib/db";
import { readSiteBrand } from "@/lib/site/brand";

/**
 * One site's brand and representation, for another service in this backend.
 *
 * Cicero used to keep its own `brand.json`; the logo was empty in the copy while
 * the real logo existed, so posts shipped without it. It reads this instead.
 *
 * Internal service auth: one named token per caller, no tenant credentials,
 * because these services are one backend. The site id is the only tenant input.
 * The legacy shared names are accepted only while they are still present in the
 * environment, so rollout can add CICERO_BRAND_TOKEN and remove the old names
 * service by service without downtime.
 */
const CALLERS: ReadonlyArray<{ caller: string; env: string }> = [
  { caller: "cicero", env: "CICERO_BRAND_TOKEN" },
  { caller: "legacy-internal-service", env: "INTERNAL_SERVICE_TOKEN" },
  { caller: "legacy-site-intel", env: "SITE_INTEL_INTERNAL_TOKEN" },
];

function authorizedCaller(req: Request): string | null {
  const header = req.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!header) return null;
  for (const { caller, env } of CALLERS) {
    const configured = process.env[env];
    if (!configured) continue;
    const expected = createHash("sha256").update(configured).digest();
    const actual = createHash("sha256").update(header).digest();
    if (timingSafeEqual(expected, actual)) return caller;
  }
  return null;
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ siteId: string }> }
) {
  const caller = authorizedCaller(req);
  if (!caller) return Response.json({ error: "Unauthorized" }, { status: 401 });
  console.info(`[internal/brand] caller=${caller}`);

  const { siteId } = await params;
  const site = await db.site.findUnique({
    where: { id: siteId },
    select: { domain: true, retiredAt: true },
  });
  if (!site || site.retiredAt) return Response.json({ error: "Site not found" }, { status: 404 });

  const record = await readSiteBrand(db, siteId);
  if (!record) return Response.json({ error: "Site profile not found" }, { status: 404 });

  return Response.json(
    {
      schemaVersion: "site-brand/1",
      siteId,
      domain: site.domain,
      revision: record.revision,
      // False means the profile has no brand block. A renderer must refuse the
      // job rather than fall back to a default palette or a nameless post.
      configured: record.configured,
      brand: record.brand,
      representation: record.representation,
      updatedAt: record.updatedAt,
    },
    { headers: { "cache-control": "no-store" } }
  );
}
