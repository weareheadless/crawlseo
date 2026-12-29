/**
 * Manual all-site research backfill. The site cycle is the normal scheduler;
 * this entry point is only for operator-triggered recovery/backfill.
 */
import { loadEnvConfig } from "@next/env";
import { pathToFileURL } from "node:url";
import { db } from "@/lib/db";
import { createResearchRun } from "@/lib/research/service";
import { normalizeResearchCadence } from "@/lib/research/policy";
import { researchCadenceWindow } from "@/lib/research/schedule";
import { isSupersededByExternalAuthority } from "@/lib/research/execution-authority";
import { resolveSiteContext } from "@/lib/site/context";
import type { Prisma, ResearchRun } from "@prisma/client";
import type { CreateResearchRunInput } from "@/lib/research/types";

loadEnvConfig(process.cwd());

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
    : [];
}

const syncSiteSelect = {
  id: true,
  projectId: true,
  domain: true,
  userId: true,
  project: { select: { id: true, retiredAt: true, researchBudgetTimeZone: true } },
  researchPolicy: { select: { enabled: true, cadence: true, revision: true, recencyDays: true } },
  siteProfile: { select: { projectId: true, topics: true, audience: true } },
} satisfies Prisma.SiteSelect;

const existingRunSelect = {
  id: true,
  siteId: true,
  projectId: true,
  kind: true,
  trigger: true,
  policyRevision: true,
} satisfies Prisma.ResearchRunSelect;

export type SyncResearchSite = Prisma.SiteGetPayload<{ select: typeof syncSiteSelect }>;
export type SyncExistingScheduleRun = Prisma.ResearchRunGetPayload<{ select: typeof existingRunSelect }>;
type SyncResearchDb = {
  site: {
    findMany(args: { where: Prisma.SiteWhereInput; select: typeof syncSiteSelect }): Promise<SyncResearchSite[]>;
  };
  researchRun: {
    findUnique(args: { where: Prisma.ResearchRunWhereUniqueInput; select: typeof existingRunSelect }): Promise<SyncExistingScheduleRun | null>;
  };
};
type SyncRun = Pick<ResearchRun, "id" | "status">;

export async function syncResearch(deps: {
  db: SyncResearchDb;
  createResearchRun: (
    siteId: string,
    input: CreateResearchRunInput,
    userId: string,
    scheduleKey: string,
    expectedSite: { projectId: string; domain: string },
  ) => Promise<SyncRun>;
  isSupersededByExternalAuthority: typeof isSupersededByExternalAuthority;
  resolveSiteContext: (siteId: string) => Promise<Pick<Awaited<ReturnType<typeof resolveSiteContext>>,
    "siteId" | "projectId" | "domain" | "market" | "language">>;
  now?: Date;
}) {
  const sites = await deps.db.site.findMany({
    where: {
      retiredAt: null,
      project: { is: { retiredAt: null } },
      researchPolicy: { is: { enabled: true } },
      siteProfile: { isNot: null },
    },
    select: syncSiteSelect,
  });

  const results: Array<Record<string, unknown>> = [];
  for (const site of sites) {
    try {
      const policy = site.researchPolicy;
      const profile = site.siteProfile;
      if (!site.projectId || !site.project || site.project.retiredAt ||
        site.project.id !== site.projectId || !policy?.enabled || !profile ||
        (profile.projectId != null && profile.projectId !== site.projectId)) {
        results.push({ site: site.domain, status: "skipped", reason: "inactive or mismatched site ownership" });
        continue;
      }
      if (await deps.isSupersededByExternalAuthority(site.id)) {
        results.push({ site: site.domain, status: "skipped", reason: "superseded_by_external_authority" });
        continue;
      }
      const cadence = normalizeResearchCadence(policy.cadence);
      const topics = stringList(profile.topics);
      if (cadence === "manual" || topics.length === 0) {
        results.push({ site: site.domain, status: "skipped", reason: "manual cadence or no topics" });
        continue;
      }
      const context = await deps.resolveSiteContext(site.id);
      if (context.siteId !== site.id || context.projectId !== site.projectId || context.domain !== site.domain) {
        throw new Error("Resolved site context does not match the active site ownership");
      }
      const window = researchCadenceWindow(cadence, deps.now ?? new Date(),
        site.project.researchBudgetTimeZone ?? "UTC");
      const existing = await deps.db.researchRun.findUnique({
        where: { siteId_scheduleKey: { siteId: site.id, scheduleKey: window.key } },
        select: existingRunSelect,
      });
      if (existing && (existing.siteId !== site.id || existing.projectId !== site.projectId ||
        existing.kind !== "MARKET" || existing.trigger !== "SCHEDULED" ||
        existing.policyRevision !== policy.revision)) {
        throw new Error("Schedule key is occupied by a run with different ownership or policy");
      }
      const run = await deps.createResearchRun(site.id, {
        title: "Scheduled market research",
        kind: "MARKET",
        trigger: "SCHEDULED",
        topics,
        audience: typeof profile.audience === "string" ? profile.audience : undefined,
        market: context.market ?? undefined,
        language: context.language,
        questions: [],
        recencyDays: policy.recencyDays ?? 90,
        providers: ["reddit", "news", "competitor"],
      }, site.userId ?? "research-scheduler", window.key, { projectId: site.projectId, domain: site.domain });
      results.push({ site: site.domain, status: run.status.toLowerCase(), runId: run.id });
    } catch (error) {
      results.push({ site: site.domain, status: "failed", error: error instanceof Error ? error.message : "failed" });
    }
  }
  return results;
}

async function main() {
  const results = await syncResearch({
    db: {
      site: { findMany: (args) => db.site.findMany(args) },
      researchRun: { findUnique: (args) => db.researchRun.findUnique(args) },
    },
    createResearchRun, isSupersededByExternalAuthority,
    resolveSiteContext: (siteId) => resolveSiteContext(db, siteId),
  });
  console.log(JSON.stringify(results, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    })
    .finally(() => db.$disconnect());
}
