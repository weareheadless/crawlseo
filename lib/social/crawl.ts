/**
 * The crawl, as a thing a session can read.
 *
 * The crawl already fetched every page this business publishes and kept its text.
 * Asking the live site again would be slower, would read a version nobody reviewed,
 * and would fail whenever a page moves. Everything a session reads about the business
 * comes from here; research is the only thing from outside it.
 */
import { db } from "@/lib/db";

export type PageIndexEntry = {
  url: string;
  title: string;
  language: string;
  words: number;
};

export async function latestCrawl(siteId: string): Promise<{ id: string; finishedAt: string | null } | null> {
  const crawl = await db.crawl.findFirst({
    where: { siteId, status: "COMPLETED" },
    orderBy: { startedAt: "desc" },
    select: { id: true, finishedAt: true },
  });
  return crawl ? { id: crawl.id, finishedAt: crawl.finishedAt?.toISOString() ?? null } : null;
}

export async function pageIndex(crawlId: string): Promise<PageIndexEntry[]> {
  const rows = await db.auditPage.findMany({
    where: { crawlId, indexable: true, statusCode: { lt: 400 } },
    orderBy: { wordCount: "desc" },
    take: 400,
    select: { url: true, title: true, wordCount: true, hreflangTags: true },
  });
  return rows.map((row) => ({
    url: row.url,
    title: row.title ?? "",
    language: languageOf(row.url, row.hreflangTags),
    words: row.wordCount ?? 0,
  }));
}

/**
 * The page's language as its URL and hreflang tags state it. A site with /fr/ and /en/
 * paths says which is which; one with neither is its profile's language.
 */
export function languageOf(url: string, hreflang?: unknown): string {
  const tags = Array.isArray(hreflang) ? hreflang.map(String) : [];
  for (const tag of tags) {
    const found = tag.match(/^[a-z]{2}(?:-[a-z]{2})?/i);
    if (found && found[0].toLowerCase() !== "x-default") return found[0].toLowerCase();
  }
  const path = url.replace(/^https?:\/\/[^/]+/i, "");
  const found = path.match(/^\/([a-z]{2})(?:[-/]|$)/i);
  return found ? found[1].toLowerCase() : "";
}

export type PageText = {
  url: string;
  title: string;
  /** The page as a reader sees it: the crawl's extracted body text. */
  text: string;
  /** The pictures the page shows, as the crawl recorded them. */
  images: Array<{ url: string; alt: string; width?: number; height?: number }>;
  /** Set when the page is not in the crawl at all. */
  note?: string;
};

export async function pageText(siteId: string, url: string): Promise<PageText> {
  const crawl = await latestCrawl(siteId);
  if (!crawl) return { url, title: "", text: "", images: [], note: "this site has no crawl yet" };
  const row = await db.auditPage.findFirst({
    where: { crawlId: crawl.id, url },
    select: { title: true, contentText: true, images: true, description: true },
  });
  if (!row) {
    const near = await db.auditPage.findFirst({
      where: { crawlId: crawl.id, url: { endsWith: url.replace(/^https?:\/\/[^/]+/i, "") } },
      select: { title: true, contentText: true, images: true, description: true },
    });
    if (!near) return { url, title: "", text: "", images: [], note: "not in the crawl" };
    return fromRow(url, near);
  }
  return fromRow(url, row);
}

const NAMED: Record<string, string> = {
  nbsp: " ",
  amp: "&",
  quot: '"',
  apos: "'",
  lt: "<",
  gt: ">",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  laquo: "«",
  raquo: "»",
  eacute: "é",
  egrave: "è",
  agrave: "à",
  ccedil: "ç",
  ecirc: "ê",
  ocirc: "ô",
  icirc: "î",
  ugrave: "ù",
  uuml: "ü",
  ouml: "ö",
  auml: "ä",
  ntilde: "ñ",
  copy: "©",
  middot: "·",
  deg: "°",
};

/**
 * The page's text as a reader sees it. The crawl stored the HTML's character
 * references, so an apostrophe arrives as `&#x27;`; a quote copied by a model reads
 * `I've`, and comparing the two without this failed true quotes and made a model
 * rewrite a post that was already right.
 */
export function decode(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&([a-z]+);/gi, (whole, name) => NAMED[name.toLowerCase()] ?? whole);
}

function fromRow(
  url: string,
  row: { title: string | null; contentText: string | null; images: unknown; description?: string | null },
): PageText {
  const images = Array.isArray(row.images)
    ? (row.images as any[])
        .map((image) => ({
          url: String(image?.url ?? ""),
          alt: String(image?.alt ?? ""),
          width: Number(image?.width ?? 0) || undefined,
          height: Number(image?.height ?? 0) || undefined,
        }))
        .filter((image) => image.url)
    : [];
  // The crawl stored the page's text with its entities intact; a reader gets the
  // page, so "&amp;" is "&". Without this a true quote fails the fact check over an
  // escape the model could not have known to write.
  const text = decode(row.contentText ?? "").trim();
  return {
    url,
    title: row.title ?? "",
    text: text || String(row.description ?? ""),
    images,
    note: text ? undefined : "the crawl stored no body text for this page",
  };
}

/**
 * A page as the old lane's tools expect it, read from the crawl first.
 *
 * The crawl is the reviewed copy of the site, with every picture resolved to an
 * absolute URL and its alt text. A page the crawl does not have yet (a post published
 * since) is fetched live, so a new page is never invisible.
 */
export async function readCrawledPage(
  siteId: string,
  url: string,
  live: (url: string) => Promise<import("@/lib/social/tools").PageRead>,
): Promise<import("@/lib/social/tools").PageRead> {
  const page = await pageText(siteId, url);
  if (page.text.trim()) {
    return {
      url,
      title: page.title,
      description: "",
      text: page.text,
      images: page.images.map((image) => ({ url: image.url, width: image.width ?? 0, alt: image.alt })),
      status: 200,
    };
  }
  return live(url);
}

/** Every picture the crawl saw on the site, with its alt text, largest first. */
export async function crawledPhotos(siteId: string, limit = 120): Promise<Array<{ url: string; shows: string; page: string }>> {
  const crawl = await latestCrawl(siteId);
  if (!crawl) return [];
  const rows = await db.auditPage.findMany({
    where: { crawlId: crawl.id },
    select: { url: true, images: true },
  });
  const seen = new Map<string, { url: string; shows: string; page: string; width: number }>();
  for (const row of rows) {
    if (!Array.isArray(row.images)) continue;
    for (const image of row.images as any[]) {
      const src = String(image?.url ?? "");
      if (!src || /\.svg(\?|$)/i.test(src)) continue;
      const width = Number(image?.width ?? 0) || 0;
      const existing = seen.get(src);
      if (!existing || (!existing.shows && image?.alt)) {
        seen.set(src, { url: src, shows: decode(String(image?.alt ?? "")).trim(), page: row.url, width });
      }
    }
  }
  return [...seen.values()]
    .sort((a, b) => b.width - a.width)
    .slice(0, limit)
    .map(({ url, shows, page }) => ({ url, shows, page }));
}

/**
 * What CrawlSEO knows about the business, as plain lines for a prompt: voice, market,
 * services, concerns, and the rest of the knowledge document's fields. The provenance
 * stays in the database; the editor needs the knowledge, not its bookkeeping.
 */
export async function businessKnowledge(projectId: string): Promise<string> {
  const document = await db.businessKnowledgeDocument.findUnique({
    where: { projectId },
    select: { id: true, revision: true, acceptedRevision: true },
  });
  if (!document) return "";
  const revision = await db.businessKnowledgeRevision.findUnique({
    where: { documentId_revision: { documentId: document.id, revision: document.acceptedRevision ?? document.revision } },
    select: { fields: true },
  });
  const fields = (revision?.fields ?? {}) as Record<string, any>;
  const lines: string[] = [];
  for (const [name, entry] of Object.entries(fields)) {
    const value = entry && typeof entry === "object" && "value" in entry ? entry.value : entry;
    if (value === null || value === undefined || value === "") continue;
    const text = Array.isArray(value)
      ? value.map((item) => (typeof item === "object" ? JSON.stringify(item) : String(item))).join("; ")
      : typeof value === "object"
        ? JSON.stringify(value)
        : String(value);
    if (text.trim()) lines.push(`${name}: ${text.slice(0, 600)}`);
  }
  return lines.join("\n");
}
