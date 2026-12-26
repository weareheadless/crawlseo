/**
 * Fleet backfill: give every live platform tenant the default research (DataForSEO grant on the
 * project, standard research policy on each live site), through the same create-only function new
 * tenants get at provisioning. Never changes an existing grant or policy.
 *
 *   npx tsx scripts/platform-research-defaults.ts           dry run: what would be created
 *   npx tsx scripts/platform-research-defaults.ts --apply   create it
 */
import { db } from "@/lib/db";
import { DATAFORSEO_PROVIDER } from "@/lib/dataforseo/platform-credentials";
import { ensurePlatformResearchDefaults } from "@/lib/platform/research-defaults";

async function main() {
  const apply = process.argv.includes("--apply");
  const projects = await db.project.findMany({
    where: { externalProjectId: { startsWith: "platform:" }, retiredAt: null },
    select: { id: true, externalProjectId: true, sites: { where: { retiredAt: null }, select: { id: true } } },
    orderBy: { createdAt: "asc" },
  });
  const rows = [];
  for (const project of projects) {
    const targets = project.sites.length ? project.sites.map((s) => s.id) : [undefined];
    for (const siteId of targets) {
      if (apply) {
        const result = await db.$transaction((tx) => ensurePlatformResearchDefaults(tx, { projectId: project.id, siteId }));
        rows.push({ tenant: project.externalProjectId, siteId: siteId ?? null, ...result });
      } else {
        const grant = await db.projectApiKeyGrant.findUnique({
          where: { projectId_provider: { projectId: project.id, provider: DATAFORSEO_PROVIDER } },
          select: { id: true },
        });
        const policy = siteId ? await db.seoResearchPolicy.findUnique({ where: { siteId }, select: { id: true } }) : null;
        rows.push({ tenant: project.externalProjectId, siteId: siteId ?? null, wouldGrant: !grant, wouldPolicy: Boolean(siteId) && !policy });
      }
    }
  }
  console.log(JSON.stringify({ apply, projects: projects.length, rows }, null, 2));
  await db.$disconnect();
}

main().catch(async (error) => {
  console.error(error instanceof Error ? error.message : error);
  await db.$disconnect();
  process.exit(1);
});
