import type { PrismaClient } from "@prisma/client";
import { researchCadenceWindow } from "@/lib/research/schedule";

export function manualMarketWindow(now: Date) {
  return {
    trigger: "MANUAL" as const,
    scheduleKey: null,
    createdAt: {
      gte: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
      lt: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
    },
  };
}

/** A queued approval can outlive the site, policy or research window that earned it. */
export async function bundleStillEligible(
  db: PrismaClient, siteId: string, projectId: string, payload: Record<string, unknown>, now = new Date(),
) {
  const { month, domain, policyRevision, marketRunId } = payload;
  if (month !== now.toISOString().slice(0, 7) || typeof domain !== "string" || !domain ||
    typeof policyRevision !== "number" || !Number.isSafeInteger(policyRevision)) return false;
  const activeSite = {
    id: siteId, domain, projectId, retiredAt: null, project: { is: { retiredAt: null } },
    researchPolicy: { is: { revision: policyRevision } },
  };
  const site = await db.site.findUnique({
    where: activeSite,
    select: {
      researchPolicy: { select: { enabled: true, cadence: true } },
      project: { select: { researchBudgetTimeZone: true } },
    },
  });
  if (!site?.researchPolicy || !site.project) return false;
  const { enabled, cadence } = site.researchPolicy;
  if (!enabled) return marketRunId === null;
  if (typeof marketRunId !== "string" || !marketRunId ||
    (cadence !== "daily" && cadence !== "weekly" && cadence !== "monthly" && cadence !== "manual")) return false;
  const window = cadence === "manual" ? manualMarketWindow(now) : {
    trigger: "SCHEDULED" as const,
    scheduleKey: researchCadenceWindow(cadence, now, site.project.researchBudgetTimeZone).key,
  };
  const run = await db.researchRun.findFirst({
    where: {
      projectId, siteId, kind: "MARKET", policyRevision, ...window,
      site: { is: { ...activeSite, researchPolicy: { is: { revision: policyRevision, enabled, cadence } } } },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, status: true },
  });
  return run?.id === marketRunId && (run.status === "COMPLETED" || run.status === "PARTIAL");
}
