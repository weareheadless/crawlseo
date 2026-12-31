import { authorizePlatformDashboard, noStore } from "./internal-auth";
import { PlatformHttpError } from "./http-error";
import { resolveExactPlatformScope } from "./platform-ref";
import type { DashboardStrategy } from "./marketing-history";
import type { Scope } from "@/lib/research/marketing-team";

/** The server resolves owner identity independently. Neither a dashboard
 * token nor a customer ID identifies the human who may approve a plan. */
export async function readMarketingStrategy(req: Request, projectRef: string,
  read: ((target: Omit<Scope, "owner">, siteRef: string) => Promise<DashboardStrategy | null>) | "scope") {
  return readMarketingScope(req, projectRef, read);
}

export async function readMarketingScope(req: Request, projectRef: string,
  read: ((target: Omit<Scope, "owner">, siteRef: string) => Promise<{ scope: Omit<Scope, "owner"> } | null>) | "scope") {
  const denied = authorizePlatformDashboard(req);
  if (denied) return denied;
  if (req.method !== "GET") return noStore({ error: "Read only" }, 405);
  const params = new URL(req.url).searchParams;
  if (params.size !== 1) {
    return noStore({ error: "Exact project and site references required" }, 409);
  }
  try {
    const siteRefs = params.getAll("siteId");
    const scope = await resolveExactPlatformScope(projectRef, siteRefs);
    if (read === "scope") return noStore(scope);
    // The registry resolver just verified this exact canonical reference.
    const view = await read(scope, siteRefs[0].slice(projectRef.length + 1));
    if (!view || view.scope.business !== scope.business || view.scope.project !== scope.project || view.scope.site !== scope.site) {
      return noStore({ error: "Strategy not found" }, 404);
    }
    return noStore({ ...view, scope });
  } catch (error) {
    if (error instanceof PlatformHttpError) return noStore({ error: error.message }, error.status);
    return noStore({ error: "Strategy unavailable" }, 503);
  }
}
