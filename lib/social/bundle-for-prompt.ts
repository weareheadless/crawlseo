/**
 * What the planner is given, in one place.
 *
 * The dry run and the prompt dump both read through this, so what an operator can
 * print is exactly what the model receives — the research, the opportunities, the
 * crawl digest, the brand, the photographs and the recent covers.
 */
import { readFileSync } from "node:fs";

import { db as defaultDb } from "@/lib/db";
import { createCiceroClient } from "@/lib/social/cicero";
import { opportunityOrder } from "@/lib/funnel/opportunity-order";
import { parseSiteBrand, parseSiteRepresentation, readSiteBrand } from "@/lib/site/brand";
import type { PlannerInput } from "@/lib/social/plan";

type Db = typeof defaultDb;

export type PlannerBundle = PlannerInput & { recentCaptions: string[] };

function names(representation: ReturnType<typeof parseSiteRepresentation>): string[] {
  const places = representation.serviceArea.places;
  const entries = representation.entries.flatMap((entry) => [entry.name, ...entry.aliases]);
  return [...new Set([...places, ...entries].filter(Boolean))];
}

function photosCatalog(dir: string): Array<{ file: string; description: string }> {
  const path = `${dir}/photos.json`;
  let entries: Array<{ file: string; description: string; usable?: boolean }> = [];
  try {
    entries = (JSON.parse(readFileSync(path, "utf8")) as { photos?: typeof entries }).photos ?? [];
  } catch {
    throw new Error(`no photo catalogue at ${path}; every photo needs a description before a planner can choose one`);
  }
  return entries
    .filter((entry) => entry.usable !== false && entry.description.trim())
    .map((entry) => ({ file: entry.file, description: entry.description }));
}

export async function bundle(
  db: Db,
  siteId: string,
  tenant: string,
  photoDir: string,
): Promise<PlannerBundle> {
  const profile = await readSiteBrand(db, siteId);
  const brand = parseSiteBrand((await db.siteProfile.findUnique({ where: { siteId }, select: { brand: true } }))?.brand);
  const representation = profile?.representation ?? parseSiteRepresentation({ entries: [], serviceArea: {} });
  const site = await db.site.findUnique({ where: { id: siteId }, select: { projectId: true, domain: true } });
  if (!site?.projectId) throw new Error(`site ${siteId} has no project`);

  const since = new Date(Date.now() - 28 * 86400_000);
  const pages = await db.page.groupBy({
    by: ["url"],
    where: { siteId, date: { gte: since } },
    _sum: { clicks: true, impressions: true },
    _avg: { position: true },
    orderBy: { _sum: { impressions: "desc" } },
    take: 40,
  });
  const crawl = pages.map((row) => ({
    url: row.url,
    clicks: row._sum.clicks ?? 0,
    impressions: row._sum.impressions ?? 0,
    position: Number((row._avg.position ?? 0).toFixed(1)),
  }));

  const opportunities = await db.opportunity.findMany({
    where: { projectId: site.projectId, status: { in: ["detected", "accepted", "in_progress", "delivered"] } },
    orderBy: opportunityOrder(),
    take: 14,
    select: { title: true, summary: true, type: true, status: true, scoreValue: true },
  });

  const findings = await db.researchFinding.findMany({
    where: { run: { projectId: site.projectId } },
    orderBy: { createdAt: "desc" },
    take: 10,
    select: {
      theme: true,
      summary: true,
      confidence: true,
      // The sources this finding was drawn from. Picking "the newest source in the
      // run" instead was a guess that gave a finding about closing costs a Reddit
      // thread about condos as its evidence.
      evidenceSourceIds: true,
    },
  });

  // Read every source the findings name, with the passage each contributes. A
  // summary is the researcher's paraphrase; the excerpt is what the page says,
  // which is what a claim has to be checked against.
  const evidenceIds = [
    ...new Set(
      findings.flatMap((row) =>
        Array.isArray(row.evidenceSourceIds) ? row.evidenceSourceIds.map(String) : [],
      ),
    ),
  ];
  const sources = await db.researchSource.findMany({
    where: { id: { in: evidenceIds } },
    select: { id: true, url: true, title: true, excerpt: true },
  });
  const byId = new Map(sources.map((source) => [source.id, source]));

  const posts = await db.socialPost.findMany({
    where: { projectId: site.projectId },
    orderBy: { createdAt: "desc" },
    take: 10,
    select: { caption: true, publishedAt: true, status: true, opportunityId: true },
  });

  // The pages and photographs the last covers used. Cicero rendered them, so it
  // is the record: the database row only knows what was published, and a draft
  // that a human rejected still used that page and that picture.
  const history = await createCiceroClient({ siteId })
    .history(8)
    .catch(() => ({ items: [], thisWeek: 0 }));

  return {
    recentCaptions: history.items.map((item) => item.caption).filter(Boolean),
    brand: {
      name: brand?.name ?? tenant,
      voiceSample: brand?.voice?.sample ?? "",
      tone: brand?.voice?.tone ?? [],
      services: [],
      topics: [],
      persona: brand?.persona,
    },
    represented: names(representation),
    posts: [
      ...history.items.map((item) => ({
        subject: item.subject,
        headline: item.onImage[1] ?? item.onImage[0] ?? "",
        publishedAt: item.createdAt || null,
        pageUrl: item.pageUrl,
        // A catalogue photo is recorded as content/<name>; the planner names it
        // by its bare file name, so the two have to compare equal.
        image: (item.assets[0] ?? "").replace(/^content\//, ""),
      })),
      ...posts.map((post) => ({
        subject: "",
        headline: post.caption.slice(0, 120),
        publishedAt: post.publishedAt?.toISOString() ?? null,
      })),
    ],
    opportunities: opportunities.map((row) => ({
      title: row.title,
      summary: row.summary,
      type: String(row.type),
      status: String(row.status),
      score: row.scoreValue,
    })),
    crawl,
    research: findings.map((row) => {
      const ids = Array.isArray(row.evidenceSourceIds) ? row.evidenceSourceIds.map(String) : [];
      const cited = ids.map((id) => byId.get(id)).filter(Boolean) as Array<{
        id: string;
        url: string;
        title: string | null;
        excerpt: string | null;
      }>;
      return {
        theme: row.theme,
        summary: row.summary,
        confidence: row.confidence,
        // The first source is the one a claim defaults to; `evidence` carries all
        // of them with the text, so the planner can cite something a claim can be
        // checked against and editorial can verify it.
        sourceUrl: cited[0]?.url ?? "",
        evidence: cited.map((source) => ({
          url: source.url,
          title: source.title ?? "",
          excerpt: (source.excerpt ?? "").slice(0, 600),
        })),
      };
    }),
    photos: photosCatalog(photoDir),
    locales: ["en", "es"],
    today: new Date().toISOString().slice(0, 10),
  };
}


export { photosCatalog };
