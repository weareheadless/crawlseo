import { db } from "@/lib/db";
import { parsePlatformRef, resolveProjectId, resolveSiteId } from "./platform-ref";
import { opportunitySite } from "./opportunity-site";

export async function planSite(raw: string) {
  const ref = parsePlatformRef(raw);
  if (ref && ref.siteRef === null) {
    const projectId = await resolveProjectId(raw);
    if (!projectId) return null;
    const site = await opportunitySite(projectId, null);
    if (site instanceof Response) return site;
    return { ...site, projectId, retiredAt: null };
  }
  const id = await resolveSiteId(raw);
  if (!id) return null;
  return db.site.findUnique({
    where: { id, retiredAt: null, OR: [{ projectId: null }, { project: { retiredAt: null } }] },
    select: { id: true, domain: true, projectId: true, retiredAt: true },
  });
}
