/**
 * The editor, run against one tenant, printing the briefs it wrote.
 *
 *   tsx scripts/editor-run.ts --site <id> --tenant <name> [--slots 3]
 *
 * Nothing is rendered or published: this is the decision, with the transcript of what
 * the editor actually read to reach it.
 */
import { db } from "@/lib/db";
import { editorTools, runEditor } from "@/lib/social/editor-agent";
import { createCiceroClient } from "@/lib/social/cicero";
import { readSiteBrand } from "@/lib/site/brand";

function arg(name: string, fallback = ""): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? (process.argv[index + 1] ?? fallback) : fallback;
}

const siteId = arg("site");
const tenant = arg("tenant");
const slots = Number(arg("slots", "3"));

async function main() {
  const site = await db.site.findUnique({ where: { id: siteId }, select: { projectId: true, domain: true } });
  if (!site?.projectId) throw new Error(`site ${siteId} has no project`);
  const brand = await readSiteBrand(db, siteId);

  const history = await createCiceroClient({ siteId }).history(10).catch(() => ({ items: [], thisWeek: 0 }));
  const tools = await editorTools({ siteId, tenant, projectId: site.projectId, photoDir: `/CICERO/brands/${tenant}/content` });

  const { result, dropped, transcript } = await runEditor({
    business: [
      brand?.brand?.name ?? tenant,
      brand?.brand?.persona?.positioning ?? "",
      (brand?.brand?.persona as any)?.audience ?? "",
    ].filter(Boolean).join(" — "),
    audience: (brand?.brand?.persona as any)?.audience ?? "",
    voice: (brand?.brand?.voice as any)?.sample ?? "",
    feed: history.items.map((item) => ({
      when: item.createdAt?.slice(0, 10) ?? "",
      shape: item.shape,
      subject: item.subject,
      angle: item.angle,
    })),
    queued: [],
    slots,
    tools,
  });

  console.log("== TRANSCRIPT");
  transcript.forEach((line) => console.log("  " + line));
  console.log("\n== BRIEFS");
  if (result.hold) {
    console.log("HOLD:", result.reason);
  } else {
    for (const brief of result.briefs) {
      console.log(`\n• ${brief.subject}`);
      console.log(`  medium: ${brief.medium}  (${brief.assets} asset(s), ${brief.ratio})`);
      console.log(`  audience: ${brief.audience}`);
      console.log(`  caption: ${brief.caption}`);
      console.log(`  link: ${brief.link || "none"}`);
      console.log(`  why: ${brief.reason}`);
      if (brief.sources.length) console.log(`  sources: ${brief.sources.map((s) => s.slice(0, 60)).join(" | ")}`);
    }
    if (result.needs.length) console.log("\nNEEDS:\n" + result.needs.map((n) => "  - " + n.slice(0, 120)).join("\n"));
  }
  if (dropped.length) console.log("\nDROPPED:\n" + dropped.map((d) => "  - " + d).join("\n"));
  await db.$disconnect();
}

void main().catch((error: unknown) => {
  console.error(`stopped: ${(error as Error).message}`);
  process.exitCode = 1;
});
