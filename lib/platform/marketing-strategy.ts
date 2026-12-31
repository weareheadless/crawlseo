import { authorizePlatformDashboard, noStore } from "./internal-auth";
import { PlatformHttpError } from "./http-error";
import { resolveExactPlatformScope } from "./platform-ref";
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
  const params = new URL(req.url).searchParams;
  if (params.size !== 1) {
    return noStore({ error: "Exact project and site references required" }, 409);
  }
  try {
    const scope = await resolveExactPlatformScope(projectRef, params.getAll("siteId"));
    if (read === "scope") return noStore(scope);
    const view = await read(scope);
    if (!view || view.scope.business !== scope.business || view.scope.project !== scope.project || view.scope.site !== scope.site) {
      return noStore({ error: "Strategy not found" }, 404);
    }
    return noStore({ ...view, scope });
  } catch (error) {
    if (error instanceof PlatformHttpError) return noStore({ error: error.message }, error.status);
    return noStore({ error: "Strategy unavailable" }, 503);
  }
}
