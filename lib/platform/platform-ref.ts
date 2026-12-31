import { db } from "@/lib/db";
import { PlatformHttpError } from "@/lib/platform/http-error";

/**
 * The platform names its tenants by its own ids, not by CrawlSEO's.
 *
 * A project is `platform:<customerId>`: the external id CrawlSEO already stores on every
 * project the platform registered. A site is `platform:<customerId>:<siteRef>`, where the
 * siteRef is the platform's own site id; `platform:<customerId>` alone, used where a site is
 * expected, means the project's oldest live site, exactly as the board and brief routes pick
 * one. A customer that has no site of its own on the platform has no siteRef yet and is still
 * reachable at project level.
 *
 * Anything that does not start with `platform:` is CrawlSEO's own id and is returned as-is,
 * so existing callers keep working while the platform moves over.
 */
const PREFIX = "platform:";

export type PlatformRef = { customerId: string; siteRef: string | null };

export function parsePlatformRef(raw: string): PlatformRef | null {
  const value = raw.trim();
  if (!value.startsWith(PREFIX)) return null;
  const rest = value.slice(PREFIX.length);
  const colon = rest.indexOf(":");
  const customerId = colon === -1 ? rest : rest.slice(0, colon);
  const siteRef = colon === -1 ? null : rest.slice(colon + 1);
  // A malformed reference names nothing; the caller answers 404 rather than guessing.
  if (!customerId || (siteRef !== null && !siteRef)) return { customerId: "", siteRef: null };
  return { customerId, siteRef };
}

async function projectFor(customerId: string): Promise<{ id: string } | null> {
  const projects = await db.project.findMany({
    where: { externalProjectId: `${PREFIX}${customerId}`, retiredAt: null },
    select: { id: true },
    orderBy: { createdAt: "asc" },
    take: 2,
  });
  // Moving a project between workspaces keeps one row; two live rows for one customer is a
  // registry fault the caller must see, not a choice this resolver makes.
  if (projects.length > 1) throw new PlatformHttpError(409, "More than one project for this customer");
  return projects[0] ?? null;
}

/** CrawlSEO's project id for `raw`, or null when the platform names a customer CrawlSEO does not hold. */
export async function resolveProjectId(raw: string): Promise<string | null> {
  const ref = parsePlatformRef(raw);
  if (!ref) return raw;
  if (!ref.customerId || ref.siteRef !== null) return null;
  return (await projectFor(ref.customerId))?.id ?? null;
}

/** Resolve the exact registry mapping used by platform scope reads, with no legacy fallback. */
export async function resolveExactPlatformScope(projectRef: string, siteRefs: readonly string[]) {
  const business = parsePlatformRef(projectRef)?.customerId;
  const target = parsePlatformRef(siteRefs[0] ?? "");
  if (!business || projectRef !== `platform:${business}` || siteRefs.length !== 1 ||
      !target?.siteRef || /[:\s]/.test(target.siteRef) || /\s/.test(business) ||
      target.customerId !== business || siteRefs[0] !== `${projectRef}:${target.siteRef}`) {
    throw new PlatformHttpError(409, "Exact project and site references required");
  }
  const project = await resolveProjectId(projectRef);
  if (!project) throw new PlatformHttpError(404, "Project not found");
  const sites = await db.site.findMany({
    where: { projectId: project, siteRef: target.siteRef, retiredAt: null },
    select: { id: true }, take: 2,
  });
  if (sites.length !== 1) throw new PlatformHttpError(sites.length ? 409 : 404, "Unique active site required");
  return { business, project, site: sites[0].id };
}

/** CrawlSEO's site id for `raw`, or null when no such site exists. */
export async function resolveSiteId(raw: string): Promise<string | null> {
  const ref = parsePlatformRef(raw);
  if (!ref) return raw;
  if (!ref.customerId) return null;
  const project = await projectFor(ref.customerId);
  if (!project) return null;
  const site = await db.site.findFirst({
    where: ref.siteRef === null ? { projectId: project.id, retiredAt: null } : { projectId: project.id, siteRef: ref.siteRef },
    select: { id: true },
    orderBy: { createdAt: "asc" },
  });
  return site?.id ?? null;
}

/**
 * The CrawlSEO ids a workspace-gateway assertion for `customerId` may name.
 *
 * The assertion's subject is the platform customer; its project and sites are the ones
 * registered under `platform:<customerId>`. The platform therefore no longer has to copy
 * CrawlSEO's ids into the assertion for membership to hold.
 */
export async function idsOwnedBy(customerId: string): Promise<{ projects: string[]; sites: string[] }> {
  if (!customerId) return { projects: [], sites: [] };
  const projects = await db.project.findMany({
    where: { externalProjectId: `${PREFIX}${customerId}` },
    select: { id: true, sites: { select: { id: true, siteRef: true } } },
  });
  const projectIds = projects.flatMap((project) => [project.id, `${PREFIX}${customerId}`]);
  const siteIds = projects.flatMap((project) =>
    project.sites.flatMap((site) => [site.id, ...(site.siteRef ? [`${PREFIX}${customerId}:${site.siteRef}`] : [])]),
  );
  return { projects: [...new Set(projectIds)], sites: [...new Set(siteIds)] };
}
