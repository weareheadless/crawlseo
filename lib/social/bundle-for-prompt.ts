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

function describeAudience(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean).join(", ");
  if (value && typeof value === "object") {
    return Object.values(value as Record<string, unknown>)
      .map((item) => String(item).trim())
      .filter(Boolean)
      .join(", ");
  }
  return "";
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item).trim()).filter(Boolean);
}

function names(representation: ReturnType<typeof parseSiteRepresentation>): string[] {
  const places = representation.serviceArea.places;
  const entries = representation.entries.flatMap((entry) => [entry.name, ...entry.aliases]);
  return [...new Set([...places, ...entries].filter(Boolean))];
}

type StoredImage = { url?: string; alt?: string; width?: number; height?: number };

/**
 * The pictures worth offering a post.
 *
 * A page carries its logo, its social buttons and its spacers alongside its
 * photographs, and an image with no description cannot be chosen for anything. This
 * keeps what is described, big enough to be a photograph, and not page furniture.
 */
function imagesOn(value: unknown): Array<{ url: string; alt: string }> {
  const rows = Array.isArray(value) ? (value as StoredImage[]) : [];
  const furniture = /^(whatsapp|facebook|instagram|youtube|linkedin|twitter|x|tiktok|email|phone|logo|arrow|icon)$/i;
  return rows
    .map((row) => ({
      url: String(row.url ?? ""),
      alt: String(row.alt ?? "").trim(),
      width: Number(row.width ?? 0),
      height: Number(row.height ?? 0),
    }))
    .filter((row) => /^https?:/.test(row.url))
    .filter((row) => row.alt.length >= 6 && !furniture.test(row.alt))
    // An author headshot and a byline are not pictures of the subject.
    .filter((row) => !/^(writer|author|by |photo by|image by|staff)\b/i.test(row.alt))
    // Size comes from the attributes when a page sets them, and from the URL when a
    // CDN encodes it there — which is what a Wix site does for every rendition.
    .filter((row) => {
      const fromUrl = Number(/\/w_(\d+)/.exec(row.url)?.[1] ?? 0);
      const width = row.width || fromUrl;
      if (width && width < 400) return false;
      return !/\.(svg|gif)$/i.test(row.url.split("?")[0]);
    })
    .filter((row, index, all) => all.findIndex((other) => other.url === row.url) === index)
    .slice(0, 12)
    .map((row) => ({ url: row.url, alt: row.alt.slice(0, 200) }));
}

function photosCatalog(dir: string): Array<{ file: string; description: string }> {
  const path = `${dir}/photos.json`;
  let entries: Array<{ file: string; description: string; usable?: boolean }> = [];
  try {
    entries = (JSON.parse(readFileSync(path, "utf8")) as { photos?: typeof entries }).photos ?? [];
  } catch {
    // A tenant with no owned photographs is not a broken tenant: its pictures come
    // from its own crawled pages. An owned photo still needs a description to be
    // chosen, which is what this catalogue is for.
    return [];
  }
  return entries
    .filter((entry) => entry.usable !== false && entry.description.trim())
    .map((entry) => ({ file: entry.file, description: entry.description }));
}

/**
 * The passage that makes a source quotable, fetched when the stored one is thin.
 *
 * Most sources arrive as a news-RSS summary — a headline and a sentence, median
 * 107 characters — which is not something a claim can be checked against. The
 * article itself is a normal fetch away. This is not research: it reads the page
 * the research already found, and it is skipped for the links that do not resolve
 * to an article (Google News redirects answer 400 to a plain client).
 */
/**
 * The paragraph on a page that reads like prose, not a menu.
 *
 * Splitting on block tags and keeping the longest sentence-bearing block beats a
 * character offset: a fixed slice of a real-estate page is whatever navigation
 * the designer put near the top.
 */
export function bestPassage(html: string, fallback = ""): string {
  const cleaned = html
    .replace(/<(script|style|nav|footer|header|form|select)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/(p|div|section|article|li|h[1-6]|blockquote)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, " ");

  const blocks = cleaned
    .split("\n")
    .map((block) => block.trim().replace(/\s+/g, " "))
    .filter((block) => block.length >= 120 && /[.!?]/.test(block));

  // Words, not characters: a nav bar is long and has almost no spaces.
  const score = (block: string) => {
    const sentences = (block.match(/[.!?](\s|$)/g) ?? []).length;
    const words = block.split(" ").length;
    return sentences * 40 + Math.min(words, 160);
  };
  const best = blocks.sort((a, b) => score(b) - score(a))[0] ?? "";
  return best.length > fallback.length ? best.slice(0, 1_200) : fallback;
}

async function passageFor(source: {
  url: string;
  excerpt: string | null;
}): Promise<string> {
  const stored = (source.excerpt ?? "").trim();
  if (stored.length >= 400) return stored.slice(0, 1_200);
  if (!/^https?:\/\//.test(source.url)) return stored;
  try {
    const response = await fetch(source.url, {
      redirect: "follow",
      signal: AbortSignal.timeout(8_000),
      headers: { "user-agent": "Mozilla/5.0 (compatible; Cicero/1.0)", accept: "text/html" },
    });
    if (!response.ok) return stored;
    const html = (await response.text()).slice(0, 400_000);
    return bestPassage(html, stored);
  } catch {
    return stored;
  }
}

/**
 * The words a finding has to contain to be about this brand's reader.
 *
 * This is not a scoring model: it is the persona's own vocabulary, so a finding
 * that talks about title, zoning, fees, resale or paperwork ranks above one about
 * a beach club. It cannot rescue a finding with no evidence, and it does not
 * decide the subject — it only orders what the planner reads first.
 */
function audienceKeywords(persona: { positioning?: string; audience?: string; promise?: string } | undefined): string[] {
  const text = [persona?.positioning, persona?.audience, persona?.promise].filter(Boolean).join(" ");
  const stop = new Set(
    ("the a an and or of to in for on with that this those these their they it is are was were be been " +
      "not no as at by from into over under about more most than then so if but what which who whose " +
      "can could may might will would should must do does did have has had").split(" "),
  );
  const words = text
    .toLowerCase()
    .replace(/[^a-z\s-]/g, " ")
    .split(/\s+/)
    .filter((word) => word.length > 4 && !stop.has(word));
  return [...new Set(words)].slice(0, 40);
}

function audienceMatch(text: string, terms: string[]): number {
  if (terms.length === 0) return 0;
  const haystack = text.toLowerCase();
  const hits = terms.filter((term) => haystack.includes(term)).length;
  // Capped: relevance orders the list, it does not outrank having no evidence.
  return Math.min(hits, 3);
}

/** Providers ordered by how much a passage from them is worth as evidence. */
const PROVIDER_RANK: Array<[RegExp, number]> = [
  [/^dataforseo_labs$/, 3],
  [/^dataforseo_serp$/, 2],
  [/google_news_rss/, 1],
  [/reddit/, 0],
];

function providerWeight(url: string): number {
  if (url.includes("news.google.com")) return 1;
  if (url.includes("reddit.com")) return 0;
  return 2;
}

/**
 * How much a finding is worth to a planner that has to cite the promoted page.
 *
 * The synthesizer's own confidence is not used: it is absent on most findings and
 * arrives as 0 or 1, which looks like a judgement and is not one. This counts
 * what is checkable instead — whether the exercise has real prose to quote, how
 * many independent sources wrote it, whether any passage carries a figure, and
 * whether the source is a publication rather than a forum.
 */
function strength(
  sources: Array<{ url: string; excerpt: string | null }>,
  summary: string,
): number {
  let score = 0;
  const usable = sources.filter((source) => (source.excerpt ?? "").trim().length >= 120);
  if (usable.length > 0) score += 2;
  if (usable.length > 1) score += 1;
  if (usable.length > 2) score += 1;
  const withFigures = usable.filter((source) => /\d/.test(source.excerpt ?? ""));
  if (withFigures.length > 0) score += 2;
  const best = usable.reduce((top, source) => Math.max(top, providerWeight(source.url)), 0);
  score += best;
  if (/\d/.test(summary)) score += 1;
  return score;
}

/** Best evidence first: the planner reads the top of the list most carefully. */
function rankFindings<T extends { evidenceStrength: number }>(findings: T[]): T[] {
  return [...findings].sort((a, b) => b.evidenceStrength - a.evidenceStrength);
}

export async function bundle(
  db: Db,
  siteId: string,
  tenant: string,
  photoDir: string,
): Promise<PlannerBundle> {
  const profile = await readSiteBrand(db, siteId);
  // The raw profile row: for a business with no brand record this is the only
  // description of what it sells.
  const profileRecord = (await db.siteProfile.findUnique({
    where: { siteId },
    select: { brandVoice: true, services: true, topics: true, audience: true },
  })) as Record<string, unknown> | null;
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
  // Search data ranks the pages when there is any. A business with little traffic —
  // a new site, a school, an atelier — has search data for one page and a crawl of
  // hundreds, and a feed cannot be planned from a site that appears to have one
  // page. The crawl fills what analytics does not cover.
  // The site's own text, from the crawler's stored copy. It already extracts and
  // keeps body text; reading pages again over HTTP is slower, costs the site a
  // request per page, and sees whatever the renderer outputs rather than what was
  // crawled and scored.
  const latestCrawl = await db.crawl.findFirst({
    where: { siteId, status: "COMPLETED" },
    orderBy: { finishedAt: "desc" },
    select: { id: true },
  });
  const audit = latestCrawl
    ? await db.auditPage.findMany({
        where: { crawlId: latestCrawl.id, statusCode: 200, indexable: true },
        select: { url: true, title: true, description: true, contentText: true, images: true },
        take: 200,
      })
    : [];
  const byUrl = new Map(audit.map((row) => [row.url.replace(/\/$/, ""), row]));

  // What the crawl already read out of each page: the method it describes, the
  // rules it states, the numbers in it. The social lane does not read the site; it
  // reads what the crawl stored, which is the same answer for every consumer.
  const stored = audit.length
    ? await db.pageProcedure.findMany({
        where: { sourceUrl: { in: audit.map((row) => row.url) } },
      })
    : [];
  const procedures = new Map(stored.map((row) => [row.sourceUrl.replace(/\/$/, ""), row]));

  // Ranked pages first, then the crawl's other pages: a page nobody searches for
  // is still a page this business can talk about.
  const ranked = pages.map((row) => row.url.replace(/\/$/, ""));
  const extra = audit
    .map((row) => row.url.replace(/\/$/, ""))
    .filter((url) => !ranked.includes(url))
    // Prefer pages with words, then pages with pictures: furniture-only pages are
    // a contact form, a menu or a thank-you.
    .sort((a, b) => (byUrl.get(b)?.contentText?.length ?? 0) - (byUrl.get(a)?.contentText?.length ?? 0));

  const seen = new Set<string>();
  const crawl = [...ranked, ...extra]
    .filter((url) => (seen.has(url) ? false : (seen.add(url), true)))
    .slice(0, 60)
    .map((url) => {
      const page = byUrl.get(url);
      const measured = pages.find((row) => row.url.replace(/\/$/, "") === url);
      return {
        url,
        clicks: measured?._sum.clicks ?? 0,
        impressions: measured?._sum.impressions ?? 0,
        position: Number((measured?._avg.position ?? 0).toFixed(1)),
        title: page?.title ?? "",
        description: page?.description ?? "",
        text: (page?.contentText ?? "").slice(0, 4000),
        // What the page teaches, as the crawl read it: steps in order, rules, the
        // language, and one sentence on what a reader would learn.
        steps: (procedures.get(url)?.steps as string[] | undefined) ?? [],
        rules: (procedures.get(url)?.rules as string[] | undefined) ?? [],
        language: procedures.get(url)?.language ?? "",
        teaches: procedures.get(url)?.teaches ?? "",
        // The pictures this page shows, described by their alt text. Crawler output,
        // so it is the same for every tenant.
        images: imagesOn(page?.images),
      };
    });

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

  // What this brand is for, as keywords. Research is ranked partly on whether it
  // is about the reader's problem at all: a finding about a trending restaurant is
  // not a story for someone protecting capital in a second home.
  const audienceTerms = audienceKeywords(brand?.persona);
  // One fetch per distinct source, done together: a bundle built from twelve
  // sources should not be twelve round trips in series.
  const passages = new Map(
    await Promise.all(
      sources.map(async (source) => [source.id, await passageFor(source)] as const),
    ),
  );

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
      voiceSample: brand?.voice?.sample ?? (profileRecord?.brandVoice as string | undefined) ?? "",
      tone: brand?.voice?.tone ?? [],
      // A service business often has no brand record but does have services and
      // topics on its profile. Those are the subject matter.
      services: stringList(profileRecord?.services),
      topics: stringList(profileRecord?.topics),
      // Who the business says it serves, when it has no brand persona.
      audience: brand?.persona?.audience ?? describeAudience(profileRecord?.audience),
      persona: brand?.persona,
    },
    represented: names(representation).length
      ? names(representation)
      : stringList(profileRecord?.topics),
    posts: [
      ...history.items.map((item) => ({
        subject: item.subject,
        headline: item.onImage[1] ?? item.onImage[0] ?? "",
        shape: item.shape,
        angle: item.angle || undefined,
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
    research: rankFindings(findings.map((row) => {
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
        // What the synthesizer reported, kept for reference. It is often absent,
        // and an absent field arrives as 0 or 1 — see evidenceStrength for the
        // ranking that is actually used.
        confidence: row.confidence,
        evidenceStrength: strength(cited, row.summary) + audienceMatch(row.summary + " " + row.theme, audienceTerms),
        // The first source is the one a claim defaults to; `evidence` carries all
        // of them with the text, so the planner can cite something a claim can be
        // checked against and editorial can verify it.
        sourceUrl: cited[0]?.url ?? "",
        evidence: cited.map((source) => ({
          url: source.url,
          title: source.title ?? "",
          excerpt: (passages.get(source.id) ?? source.excerpt ?? "").slice(0, 900),
        })),
      };
    })),
    photos: photosCatalog(photoDir),
    locales: ["en", "es"],
    today: new Date().toISOString().slice(0, 10),
  };
}


export { photosCatalog };
