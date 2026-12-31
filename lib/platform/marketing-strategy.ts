import { authorizePlatformDashboard, noStore } from "./internal-auth";
import { PlatformHttpError } from "./http-error";
import { db } from "@/lib/db";
import { parsePlatformRef, resolveProjectId } from "./platform-ref";
import type { strategyView } from "@/lib/research/marketing-runtime";
import type { Scope } from "@/lib/research/marketing-team";

/** The server resolves owner identity independently. Neither a dashboard
 * token nor a customer ID identifies the human who may approve a plan. */
export async function readMarketingStrategy(req: Request, projectRef: string,
  read: ((target: Omit<Scope, "owner">) => Promise<ReturnType<typeof strategyView> | null>) | "scope") {
  return readMarketingScope(req, projectRef, read);
}

export async function readMarketingScope(req: Request, projectRef: string,
  read: ((target: Omit<Scope, "owner">) => Promise<{ scope: Omit<Scope, "owner"> } | null>) | "scope") {
  const denied = authorizePlatformDashboard(req);
  if (denied) return denied;
  if (req.method !== "GET") return noStore({ error: "Read only" }, 405);
  const business = parsePlatformRef(projectRef)?.customerId;
  const params = new URL(req.url).searchParams;
  const ids = params.getAll("siteId");
  const target = parsePlatformRef(ids[0] ?? "");
  if (!business || projectRef !== `platform:${business}` || params.size !== 1 ||
      !target?.siteRef || /[:\s]/.test(target.siteRef) || /\s/.test(business) ||
      target.customerId !== business || ids[0] !== `${projectRef}:${target.siteRef}`) {
    return noStore({ error: "Exact project and site references required" }, 409);
  }
  try {
    const project = await resolveProjectId(projectRef);
    if (!project) return noStore({ error: "Project not found" }, 404);
    const sites = await db.site.findMany({ where: { projectId: project, siteRef: target.siteRef, retiredAt: null },
      select: { id: true }, take: 2 });
    if (sites.length !== 1) return noStore({ error: "Unique active site required" }, sites.length ? 409 : 404);
    const site = sites[0];
    const scope = { business, project, site: site.id };
    if (read === "scope") return noStore(scope);
    const view = await read(scope);
    if (!view || view.scope.business !== business || view.scope.project !== project || view.scope.site !== site.id) {
      return noStore({ error: "Strategy not found" }, 404);
    }
    return noStore({ ...view, scope: { business, project, site: site.id } });
  } catch (error) {
    if (error instanceof PlatformHttpError) return noStore({ error: error.message }, error.status);
    return noStore({ error: "Strategy unavailable" }, 503);
  }
}
