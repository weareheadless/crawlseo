import { createHash } from "node:crypto";
import type { ResearchProviderSource } from "@/lib/research/providers/types";

const GOOGLE_NEWS_RSS = "https://news.google.com/rss/search";
const DEFAULT_USER_AGENT = "CrawlSEO/0.1 read-only research";
const MAX_FEED_CHARS = 2_000_000;
const MAX_RESULTS = 50;
const MAX_EXCERPT_CHARS = 2_000;

export type GoogleNewsTruncationKind = "newsResultsOmitted" | "newsExcerptsShortened" | "newsFeedCharsOmitted";
export type GoogleNewsTruncation = (kind: GoogleNewsTruncationKind, count: number) => void;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: " ",
  quot: "\"",
};

function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, decimal: string) => String.fromCodePoint(Number.parseInt(decimal, 10)))
    .replace(/&([a-z]+);/gi, (match, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? match);
}

function stripMarkup(value: string): string {
  return decodeEntities(value)
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function firstTag(xml: string, tag: string): string {
  const match = xml.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
  return match?.[1]?.trim() ?? "";
}

function isoDate(value: string): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

export function parseGoogleNewsRss(xml: string, onTruncation?: GoogleNewsTruncation): ResearchProviderSource[] {
  if (!xml.trim()) return [];
  const sources: ResearchProviderSource[] = [];
  const seen = new Set<string>();
  let excerptCharsOmitted = 0;

  for (const match of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const item = match[1] ?? "";
    const url = stripMarkup(firstTag(item, "link"));
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const title = stripMarkup(firstTag(item, "title"));
    if (!title) continue;
    const rawExcerpt = stripMarkup(firstTag(item, "description"));
    const excerpt = rawExcerpt.slice(0, MAX_EXCERPT_CHARS);
    excerptCharsOmitted += Math.max(0, rawExcerpt.length - excerpt.length);
    const publisher = stripMarkup(firstTag(item, "source")) || undefined;
    const publishedAt = isoDate(firstTag(item, "pubDate"));
    const contentHash = createHash("sha256")
      .update([url, title, publishedAt ?? "", excerpt].join("\n"), "utf8")
      .digest("hex");

    sources.push({
      provider: "google_news_rss",
      url,
      title,
      publishedAt,
      excerpt,
      contentHash,
      metadata: { publisher },
    });
  }

  if (excerptCharsOmitted > 0) onTruncation?.("newsExcerptsShortened", excerptCharsOmitted);
  return sources;
}

export async function fetchGoogleNewsRssSearch(input: {
  query: string;
  limit?: number;
  language?: string;
  country?: string;
  onTruncation?: GoogleNewsTruncation;
  /** Ask the source for recent items only, so a "timely" sweep is not fed
   *  decade-old pages that merely mention the place. */
  recencyDays?: number;
}): Promise<ResearchProviderSource[]> {
  const rawQuery = input.query.trim();
  if (!rawQuery) throw new Error("Google News RSS query is required");
  const query = input.recencyDays && input.recencyDays > 0
    ? `${rawQuery} when:${Math.floor(input.recencyDays)}d`
    : rawQuery;
  const language = (input.language || "en").trim();
  const country = (input.country || "US").trim().toUpperCase();
  const params = new URLSearchParams({
    q: query,
    hl: `${language}-${country}`,
    gl: country,
    ceid: `${country}:${language}`,
  });
  const response = await fetch(`${GOOGLE_NEWS_RSS}?${params}`, {
    headers: {
      "User-Agent": process.env.RESEARCH_USER_AGENT?.trim()
        || process.env.REDDIT_USER_AGENT?.trim()
        || DEFAULT_USER_AGENT,
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Google News RSS returned HTTP ${response.status}`);
  const rawXml = await response.text();
  const xml = rawXml.slice(0, MAX_FEED_CHARS);
  if (rawXml.length > xml.length) input.onTruncation?.("newsFeedCharsOmitted", rawXml.length - xml.length);
  const parsed = parseGoogleNewsRss(xml, input.onTruncation);
  const limit = Math.max(1, Math.min(Math.floor(input.limit ?? 20), MAX_RESULTS));
  if (parsed.length > limit) input.onTruncation?.("newsResultsOmitted", parsed.length - limit);
  return parsed.slice(0, limit);
}
