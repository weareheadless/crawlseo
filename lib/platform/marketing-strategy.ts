import { authorizePlatformDashboard, noStore } from "./internal-auth";
import { PlatformHttpError } from "./http-error";
import { opportunitySite } from "./opportunity-site";
import { parsePlatformRef, resolveProjectId } from "./platform-ref";
import type { strategyView } from "@/lib/research/marketing-runtime";
import type { Scope } from "@/lib/research/marketing-team";

/** The server resolves owner identity independently. Neither a dashboard
 * token nor a customer ID identifies the human who may approve a plan. */
export async function readMarketingStrategy(req: Request, projectRef: string,
  read: (target: Omit<Scope, "owner">) => Promise<ReturnType<typeof strategyView> | null>) {
  const denied = authorizePlatformDashboard(req);
  if (denied) return denied;
  if (req.method !== "GET") return noStore({ error: "Read only" }, 405);
  const business = parsePlatformRef(projectRef)?.customerId;
  const params = new URL(req.url).searchParams;
  const ids = params.getAll("siteId");
  const target = parsePlatformRef(ids[0] ?? "");
  if (!business || projectRef !== `platform:${business}` || params.size !== 1 ||
      !target?.siteRef || target.customerId !== business || ids[0] !== `${projectRef}:${target.siteRef}`) {
    return noStore({ error: "Exact project and site references required" }, 409);
  }
  try {
    const project = await resolveProjectId(projectRef);
    if (!project) return noStore({ error: "Project not found" }, 404);
    const site = await opportunitySite(project, ids[0]);
    if (site instanceof Response) return site;
    const view = await read({ business, project, site: site.id });
    if (!view || view.scope.business !== business || view.scope.project !== project || view.scope.site !== site.id) {
      return noStore({ error: "Strategy not found" }, 404);
    }
    return noStore({ ...view, scope: { business, project, site: site.id } });
  } catch (error) {
    if (error instanceof PlatformHttpError) return noStore({ error: error.message }, error.status);
    return noStore({ error: "Strategy unavailable" }, 503);
  }
}
