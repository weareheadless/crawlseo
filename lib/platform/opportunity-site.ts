import { db } from "@/lib/db";
import { noStore } from "@/lib/platform/internal-auth";
import { parsePlatformRef, resolveProjectId, resolveSiteId } from "@/lib/platform/platform-ref";

/** A customer reference alone cannot select between two sites in a shared project. */
export async function opportunitySite(projectId: string, requested: string | null) {
  const ref = requested && parsePlatformRef(requested);
  let id: string | null = null;
  if (requested !== null) {
    if (ref && ref.siteRef === null) {
      if (await resolveProjectId(requested) !== projectId) return noStore({ error: "Site not found in this project" }, 404);
    } else {
      id = await resolveSiteId(requested.trim());
      if (!id) return noStore({ error: "Site not found in this project" }, 404);
    }
  }
  const sites = await db.site.findMany({
    where: { projectId, retiredAt: null, ...(id ? { id } : {}) },
    select: { id: true, domain: true },
    take: 2,
  });
  if (!sites.length) return noStore({ error: "Site not found in this project" }, 404);
  if (sites.length > 1) return noStore({ error: "Specify siteId for a project with multiple sites" }, 409);
  return sites[0];
}
