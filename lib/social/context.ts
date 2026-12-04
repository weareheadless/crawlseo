/**
 * What a making session is given before it starts.
 *
 * This is the material, not an instruction: the business's own words, its knowledge,
 * the pages it publishes, the pictures it owns, the posts it already made, and how it
 * looks. It is gathered once per run and passed to every session, so the editor and
 * the maker see the same business. Nothing here scores, ranks, filters or summarises —
 * a session that wants the about page opens the about page.
 *
 * The one thing it does not carry is page text. Pages are an index here and their
 * words arrive through read_page, because a prompt full of prose is a prompt a model
 * skims, and because the full text is what the fact check later matches quotes against.
 */
import { db } from "@/lib/db";
import { readSiteBrand } from "@/lib/site/brand";
import { latestCrawl, pageIndex, type PageIndexEntry } from "@/lib/social/crawl";

export type SocialContext = {
  siteId: string;
  tenant: string;
  business: {
    name: string;
    domain: string;
    language: string;
    /** What the business says it is for, from the profile. */
    positioning: string;
    audience: string;
    promise: string;
    /** Its own words: tone labels and one written sample. */
    voice: { tone: string[]; sample: string };
    /** The business's own prose, quoted, so a session can hear how it writes. */
    passages: Array<{ url: string; text: string }>;
  };
  /** What the crawl stored about how this business works. */
  knowledge: Array<{ url: string; teaches: string; steps: string[]; rules: string[] }>;
  brand: {
    colors: Record<string, string>;
    fonts: { display: string; body: string; mono: string };
    logo: boolean;
  };
  /** The pages it publishes. Text via read_page. */
  pages: PageIndexEntry[];
  /** The posts it already made, newest first. */
  recent: Array<{ at: string; caption: string; kind: string; frame: string }>;
  slots: number;
};

const PASSAGE_LIMIT = 4;
const PASSAGE_CHARS = 900;

/**
 * The pages whose prose sounds most like the owner writing rather than a template:
 * the about page first, then the pages with the most words. Chosen by URL and length,
 * not by a model call — this is context assembly, not a judgement.
 */
function voicePages(pages: PageIndexEntry[]): PageIndexEntry[] {
  const scored = pages
    .filter((page) => (page.words ?? 0) > 120)
    .map((page) => {
      const path = page.url.toLowerCase();
      const about = /(about|about-us|qui-sommes|nosotros|histoire|story|team|equipe|philosophy|apropos|a-propos|uber-uns)/.test(
        path,
      );
      return { page, score: (about ? 1000 : 0) + Math.min(page.words ?? 0, 900) };
    })
    .sort((a, b) => b.score - a.score);
  const chosen: PageIndexEntry[] = [];
  for (const { page } of scored) {
    // One page per language keeps the passages from being the same sentence twice.
    const language = page.language ?? "";
    if (chosen.some((entry) => (entry.language ?? "") === language && language)) continue;
    chosen.push(page);
    if (chosen.length >= PASSAGE_LIMIT) break;
  }
  return chosen;
}

export async function socialContext(options: {
  siteId: string;
  tenant: string;
  slots: number;
}): Promise<SocialContext> {
  const site = await db.site.findUnique({
    where: { id: options.siteId },
    select: { domain: true, projectId: true, siteProfile: { select: { language: true, audience: true, brandVoice: true } } },
  });
  if (!site) throw new Error(`site ${options.siteId} does not exist`);
  const profile = site.siteProfile;
  const record = await readSiteBrand(db, options.siteId);
  const brand = record?.brand;

  const crawl = await latestCrawl(options.siteId);
  const pages = crawl ? await pageIndex(crawl.id) : [];

  // The business's own prose, from the crawl, bucket by bucket. A session reads this
  // to hear the owner: the way they name the work, the words they repeat.
  const passages: Array<{ url: string; text: string }> = [];
  for (const page of voicePages(pages)) {
    const row = await db.auditPage.findFirst({
      where: { crawlId: crawl!.id, url: page.url },
      select: { contentText: true },
    });
    const text = (row?.contentText ?? "").replace(/\s+\n/g, "\n").trim();
    if (text) passages.push({ url: page.url, text: text.slice(0, PASSAGE_CHARS) });
  }

  const knowledge = crawl
    ? await db.pageProcedure.findMany({
        where: {
          sourceUrl: { in: pages.map((page) => page.url).slice(0, 400) },
          teaches: { not: null },
        },
        orderBy: { createdAt: "desc" },
        take: 24,
        select: { sourceUrl: true, teaches: true, steps: true, rules: true },
      })
    : [];

  const recent = await recentPosts(options.tenant);

  const audience = profile?.audience as any;
  return {
    siteId: options.siteId,
    tenant: options.tenant,
    business: {
      name: brand?.name || site.domain,
      domain: site.domain.replace(/^https?:\/\//, "").replace(/\/+$/, ""),
      language: profile?.language || "en",
      positioning: brand?.persona?.positioning ?? "",
      audience:
        brand?.persona?.audience ??
        (typeof audience === "string" ? audience : Array.isArray(audience) ? audience.join("; ") : ""),
      promise: brand?.persona?.promise ?? "",
      voice: {
        tone: brand?.voice?.tone ?? [],
        sample: brand?.voice?.sample ?? profile?.brandVoice ?? "",
      },
      passages,
    },
    knowledge: knowledge
      .map((row) => ({
        url: row.sourceUrl,
        teaches: row.teaches ?? "",
        steps: Array.isArray(row.steps) ? row.steps.map(String) : [],
        rules: Array.isArray(row.rules) ? row.rules.map(String) : [],
      }))
      .filter((row) => row.teaches || row.steps.length || row.rules.length),
    brand: {
      colors: brand?.colors ?? {},
      fonts: brand?.fonts ?? { display: "", body: "", mono: "" },
      logo: Boolean(brand?.logo?.path || brand?.logo?.url || brand?.logo?.assetId),
    },
    pages,
    recent,
    slots: options.slots,
  };
}

/** The last posts this tenant made, so a week is not the same idea again. */
async function recentPosts(tenant: string): Promise<SocialContext["recent"]> {
  const { existsSync, readdirSync, readFileSync } = await import("node:fs");
  const root = `/CICERO/brands/${tenant}/social`;
  const out: SocialContext["recent"] = [];
  for (const directory of ["posts", "renders"]) {
    const base = `${root}/${directory}`;
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base).sort().reverse().slice(0, 12)) {
      const path = `${base}/${name}/post.json`;
      const receipt = `${base}/${name}/receipt.json`;
      const file = existsSync(path) ? path : existsSync(receipt) ? receipt : "";
      if (!file) continue;
      try {
        const record = JSON.parse(readFileSync(file, "utf8"));
        out.push({
          at: String(record.created_at ?? record.createdAt ?? name).slice(0, 16),
          caption: String(record.caption ?? "").slice(0, 320),
          kind: String(record.kind ?? ""),
          frame: String((record.images ?? [])[0] ?? record.image ?? ""),
        });
      } catch {
        /* a record that will not parse is not a recent post */
      }
    }
  }
  return out.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 12);
}
