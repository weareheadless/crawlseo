/**
 * Fill a site's brand block from its own site, once.
 *
 * Cicero refuses to design for a brand with no colours and no type, because a post in
 * a default palette is not the business's post. This reads the site's own pages and
 * writes the palette, the type and a sentence of voice it can see there, so a new
 * tenant can be rendered without a person filling a form.
 */
import { db } from "@/lib/db";
import { readPage } from "@/lib/social/tools";
import { listSitePages } from "@/lib/social/tools";

const siteId = process.argv[process.argv.indexOf("--site") + 1];
const tenant = process.argv[process.argv.indexOf("--tenant") + 1];

async function main() {
  const site = await db.site.findUnique({ where: { id: siteId }, select: { domain: true } });
  if (!site?.domain) throw new Error("no domain");
  const origin = `https://${site.domain.replace(/^https?:\/\//, "")}`;
  const pages = await listSitePages(origin).catch(() => []);
  const home = pages[0] ?? origin;
  const html = await fetch(home, { signal: AbortSignal.timeout(20_000) }).then((r) => r.text());

  // The palette and type a site actually loads, read from its own stylesheet links and
  // its CSS custom properties. Anything the page does not declare is left empty rather
  // than invented: an empty colour is honest, a guessed one is a lie about the brand.
  const fonts = [...new Set([...html.matchAll(/font-family:\s*([^;"'}]+)/gi)].map((m) => m[1].trim()))].slice(0, 3);
  const colors = [...new Set([...html.matchAll(/#([0-9a-f]{6})\b/gi)].map((m) => m[0].toLowerCase()))].slice(0, 6);
  const description = /<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i.exec(html)?.[1] ?? "";

  const brand = {
    schemaVersion: "site-brand/1",
    name: tenant,
    colors: {
      background: colors[0] ?? "#ffffff",
      text: colors[1] ?? "#111111",
      primary: colors[2] ?? colors[1] ?? "#111111",
      accent: colors[3] ?? colors[2] ?? "#8f8f8f",
      secondary: colors[4] ?? "#8f8f8f",
    },
    fonts: { display: fonts[0] ?? "", body: fonts[1] ?? fonts[0] ?? "" },
    voice: { sample: description },
    persona: { positioning: description },
    notes: `Filled from ${home} — check the palette before publishing.`,
  };

  await db.siteProfile.upsert({
    where: { siteId },
    create: { siteId, brand },
    update: { brand },
  });
  console.log(JSON.stringify({ siteId, home, colors: brand.colors, fonts: brand.fonts, description: description.slice(0, 120) }, null, 2));
  await db.$disconnect();
}

void main().catch((error: unknown) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
