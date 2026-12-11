/**
 * Manual all-site research backfill.
 *
 * The site cycle (`lib/jobs/site-cycle.ts`, run by the worker) is the only
 * scheduler: it creates each site's research run at the owner's cadence. This
 * script exists for an operator who wants to fill the current window for every
 * site by hand, after an outage or when a new policy was just enabled. It is not
 * on a timer and must not be put on one: a second scheduler would race the cycle
 * for the same schedule key.
 */
import { loadEnvConfig } from "@next/env";
import { db } from "@/lib/db";
import { createResearchRun } from "@/lib/research/service";
import { normalizeResearchCadence } from "@/lib/research/policy";
import { researchCadenceWindow } from "@/lib/research/schedule";
import { isSupersededByExternalAuthority } from "@/lib/research/execution-authority";
import { resolveSiteContext } from "@/lib/site/context";

loadEnvConfig(process.cwd());

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
    : [];
}

async function main() {
  const sites = await db.site.findMany({
    where: {
      researchPolicy: { enabled: true },
      siteProfile: { isNot: null },
    },
    select: {
      id: true,
      domain: true,
      userId: true,
      project: { select: { researchBudgetTimeZone: true } },
      researchPolicy: true,
      siteProfile: true,
    },
  });

  const results = [];
  for (const site of sites) {
    const policy = site.researchPolicy;
    const profile = site.siteProfile;
    if (!policy || !profile) continue;
    if (await isSupersededByExternalAuthority(site.id)) {
      results.push({ site: site.domain, status: "skipped", reason: "superseded_by_external_authority" });
      continue;
    }
    const cadence = normalizeResearchCadence(policy.cadence);
    const topics = stringList(profile.topics);
    if (cadence === "manual" || topics.length === 0) {
      results.push({ site: site.domain, status: "skipped", reason: "manual cadence or no topics" });
      continue;
    }
    const context = await resolveSiteContext(db, site.id);
    const timeZone = site.project?.researchBudgetTimeZone ?? "UTC";
    const window = researchCadenceWindow(cadence, new Date(), timeZone);
    const latest = await db.researchRun.findFirst({
      where: { siteId: site.id, createdAt: { gte: window.start, lt: window.end } },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    });
    if (latest) {
      results.push({ site: site.domain, status: "skipped", reason: "within cadence" });
      continue;
    }
    try {
      const run = await createResearchRun(
        site.id,
        {
          title: "Scheduled market research",
          kind: "MARKET",
          trigger: "SCHEDULED",
          topics,
          audience: typeof profile.audience === "string" ? profile.audience : undefined,
          // The same site context the pipeline and the runner use: the audience's
          // market decides the locale, and the provider list is not a policy gate.
          market: context.market ?? undefined,
          language: context.language,
          questions: [],
          recencyDays: policy.recencyDays ?? 90,
          providers: ["reddit", "news", "competitor"],
        },
        site.userId ?? "research-scheduler",
        window.key,
      );
      results.push({ site: site.domain, status: run.status.toLowerCase(), runId: run.id });
    } catch (error) {
      results.push({ site: site.domain, status: "failed", error: error instanceof Error ? error.message : "failed" });
    }
  }
  console.log(JSON.stringify(results, null, 2));
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
