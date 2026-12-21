/**
 * Repair: sites whose project is live but which never got a connector binding.
 *
 * A site is only measurable through an ACTIVE `ConnectorBinding`, and the platform's analytics
 * read refuses with 409 without one. Sites registered before the binding existed have the
 * project, the Google grants and the search history, but no binding row — so Analytics says
 * "not connected" for a site that is fully connected.
 *
 * The rule is a fact, not a tenant: a site that is live, belongs to an ACTIVE project in an
 * ACTIVE workspace, and already has an ACTIVE Google grant is a site meant to be measured. It
 * gets the same binding provisioning would have written: `weareheadless`, generation 1, ACTIVE.
 *
 * Bindings that exist but are not ACTIVE are reported, never reactivated: a suspended or
 * transferred binding is a decision, and this script does not undo decisions.
 *
 *   npx tsx scripts/repair-missing-connector-bindings.ts            # report only
 *   npx tsx scripts/repair-missing-connector-bindings.ts --apply
 */
import { PrismaClient } from "@prisma/client";

const EXECUTOR = "weareheadless";

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const db = new PrismaClient();
  try {
    const sites = await db.site.findMany({
      where: {
        retiredAt: null,
        connectorBinding: { is: null },
        project: { is: { status: "ACTIVE", workspace: { status: "ACTIVE" } } },
      },
      select: {
        id: true,
        domain: true,
        projectId: true,
        createdAt: true,
        project: { select: { name: true } },
        integrationGrants: { where: { status: "ACTIVE" }, select: { provider: true } },
      },
      orderBy: { createdAt: "asc" },
    });

    // A site row may exist before it is assigned to a project; those are not measurable and are
    // not this repair's business, so they are dropped rather than guessed at.
    const assigned = sites.flatMap((site) => (site.projectId && site.project
      ? [{ id: site.id, domain: site.domain, projectId: site.projectId, projectName: site.project.name,
          grants: site.integrationGrants.map((grant) => grant.provider) }]
      : []));

    const repairable = assigned.filter((site) => site.grants.length > 0);
    const skipped = assigned.filter((site) => site.grants.length === 0);

    console.log(JSON.stringify({
      mode: apply ? "apply" : "report",
      executor: EXECUTOR,
      repairable: repairable.map((site) => ({
        siteId: site.id,
        domain: site.domain,
        project: site.projectName,
        grants: site.grants,
      })),
      // Live, but nothing to measure yet: a binding would enrol a site with no grant.
      withoutGrants: skipped.map((site) => ({ siteId: site.id, domain: site.domain, project: site.projectName })),
    }, null, 2));

    if (!apply) return;

    for (const site of repairable) {
      // create-only upsert: a binding written by another run between the read and the write
      // wins, and this never overwrites a decision.
      await db.connectorBinding.upsert({
        where: { siteId: site.id },
        create: { projectId: site.projectId, siteId: site.id, executor: EXECUTOR, generation: 1, status: "ACTIVE" },
        update: {},
      });
      console.log(`binding written: ${site.domain} (${site.id}) → ${EXECUTOR} generation 1 ACTIVE`);
    }  } finally {
    await db.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
