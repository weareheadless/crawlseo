import { db } from "@/lib/db";
import { parsePlatformRef, resolveProjectId } from "./platform-ref";
import { PlatformHttpError } from "./http-error";
import { noStore } from "./internal-auth";

export async function planSite(raw: string) {
  const ref = parsePlatformRef(raw);
  if (ref) {
    if (!ref.customerId) return null;
    const projectId = await resolveProjectId(`platform:${ref.customerId}`).catch(error => {
      if (error instanceof PlatformHttpError) return noStore({ error: error.message }, error.status);
      throw error;
    });
    if (projectId instanceof Response) return projectId;
    if (!projectId) return null;
    const sites = await db.site.findMany({
      where: { projectId, retiredAt: null, project: { retiredAt: null },
        ...(ref.siteRef === null ? {} : { siteRef: ref.siteRef }) },
      select: { id: true, domain: true, projectId: true, retiredAt: true },
      take: 2,
    });
    if (sites.length > 1) return noStore({ error: "Ambiguous site reference" }, 409);
    return sites[0] ?? null;
  }
  const id = raw;
  if (!id) return null;
  return db.site.findUnique({
    where: { id, retiredAt: null, OR: [{ projectId: null }, { project: { retiredAt: null } }] },
    select: { id: true, domain: true, projectId: true, retiredAt: true },
  });
}
