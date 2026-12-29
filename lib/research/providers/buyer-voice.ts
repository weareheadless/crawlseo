import { createHash } from "node:crypto";

import type { ResearchProviderSource } from "@/lib/research/providers/types";

/**
 * Buyer-voice evidence without the Reddit API.
 *
 * The old community provider asked a search index for Reddit threads and kept
 * whatever ranked. That covered one platform, treated a snippet as if it were a
 * thread, and missed the places buyers actually leave evidence: review sites,
 * Q&A, trade forums and local directories.
 *
 * This provider asks the host's DeepSeek research account (`/v1/tools/search`,
 * the same connection the editorial service uses) for pages that match a plan
 * question, then keeps only buyer-voice sources and records what kind of source
 * each one is. The search API returns the page text; that text is stored as an
 * excerpt, never as a transcript. Reddit is the exception: it is a search
 * result and a pointer, never a page read, so no excerpt is stored and the
 * metadata says so.
 *
 * One host connection, every tenant. The tenant's plan decides which questions
 * are buyer-voice; nothing here names a tenant.
 */

const DEFAULT_BASE_URL = "https://api.deepseek.com";
const DEFAULT_MAX_SEARCHES = 6;
const DEFAULT_RESULTS_PER_SEARCH = 8;
const DEFAULT_EXCERPT_CHARS = 2_000;
const MAX_EXCERPT_CHARS = 4_000;
const SEARCH_TIMEOUT_MS = 45_000;

export type BuyerVoiceQuestion = {
  id: string;
  lens: string;
  question: string;
  sources: string[];
  queries: string[];
};

export type BuyerVoiceInput = {
  questions: BuyerVoiceQuestion[];
  language: string;
  market?: string | null;
  ownDomain?: string;
  excludedDomains?: string[];
  /** Named cap: every skipped search is reported, never silently dropped. */
  maxSearches?: number;
  resultsPerSearch?: number;
  excerptChars?: number;
  apiKey?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  beforeDispatch?: () => Promise<void>;
  onTruncation?: (kind: "voiceQueriesOmitted" | "voiceQueriesShortened" | "voiceQuestionsShortened" | "voiceExcerptsShortened", count: number) => void;
};

export type BuyerVoiceResult = {
  sources: ResearchProviderSource[];
  searched: number;
  failed: number;
  /** Results that were not buyer voice, were excluded, or repeated a URL. */
  dropped: number;
  notes: string[];
};

export class BuyerVoiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BuyerVoiceError";
  }
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function hostname(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
}

function normalizedUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * What kind of buyer voice a host carries. The list is deliberately small and
 * explicit: an unknown page is not silently labelled a review, it is dropped.
 */
export function buyerVoiceKind(url: string): "review" | "qa" | "forum" | "community" | null {
  const host = hostname(url);
  if (!host) return null;
  if (host === "reddit.com" || host.endsWith(".reddit.com") || host === "redd.it") return "community";
  if ([
    "trustpilot.com", "yelp.com", "tripadvisor.com", "g2.com", "capterra.com", "clutch.co",
    "designrush.com", "glassdoor.com", "goodfirms.co", "sortlist.com", "yellowpages.com",
    "bbb.org", "checkatrade.com", "houzz.com", "angi.com",
  ].some((known) => host === known || host.endsWith(`.${known}`))) return "review";
  if (host === "quora.com" || host.endsWith(".quora.com")) return "qa";
  if (host === "stackexchange.com" || host.endsWith(".stackexchange.com")
    || host === "stackoverflow.com" || host.endsWith(".stackoverflow.com")) return "qa";
  if (host.startsWith("forum.") || host.includes(".forum.") || host.startsWith("community.")
    || host.includes("discourse") || host.includes("boards.")) return "forum";
  return null;
}

function cleanText(value: unknown, max: number): string {
  return typeof value === "string"
    ? value.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, max)
    : "";
}

function isoDate(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function subreddit(url: string): string | undefined {
  return url.match(/\/r\/([^/?#]+)/i)?.[1];
}

function excludedHost(host: string, domains: string[]): boolean {
  return domains.some((value) => {
    const candidate = value.toLowerCase().replace(/^https?:\/\//, "").replace(/\/$/, "").replace(/^www\./, "");
    if (!candidate) return false;
    return candidate.startsWith(".") ? host.endsWith(candidate) : host === candidate || host.endsWith(`.${candidate}`);
  });
}

/**
 * The queries this provider will pay for: one per buyer-voice question, in the
 * plan's own words. A question without a plan query uses its text, because a
 * search API can take a question; an empty question is a plan defect the caller
 * already rejects.
 */
export function buyerVoiceQueries(input: Pick<BuyerVoiceInput, "questions" | "maxSearches" | "onTruncation">): Array<{
  query: string;
  question: BuyerVoiceQuestion;
}> {
  const cap = Math.max(1, input.maxSearches ?? DEFAULT_MAX_SEARCHES);
  const selected = input.questions.filter((question) =>
    question.lens === "voice" || question.sources.includes("community"));
  const seen = new Set<string>();
  const queries: Array<{ query: string; question: BuyerVoiceQuestion }> = [];
  let omitted = 0;
  let shortened = 0;
  for (const question of selected) {
    const candidates = question.queries.length > 0 ? question.queries : [question.question];
    for (const raw of candidates) {
      const normalized = raw.replace(/\s+/g, " ").trim();
      const query = normalized.slice(0, 120);
      shortened += Math.max(0, normalized.length - query.length);
      const key = query.toLowerCase();
      if (!query || seen.has(key)) continue;
      seen.add(key);
      if (queries.length >= cap) {
        omitted += 1;
        continue;
      }
      queries.push({ query, question });
    }
  }
  if (omitted > 0) input.onTruncation?.("voiceQueriesOmitted", omitted);
  if (shortened > 0) input.onTruncation?.("voiceQueriesShortened", shortened);
  return queries;
}

type DeepSeekSearchRow = {
  url?: unknown;
  title?: unknown;
  content?: unknown;
  published_at?: unknown;
};

export async function fetchBuyerVoiceSources(input: BuyerVoiceInput): Promise<BuyerVoiceResult> {
  const apiKey = (input.apiKey ?? process.env.DEEPSEEK_API_KEY ?? "").trim();
  if (!apiKey) {
    throw new BuyerVoiceError("DEEPSEEK_API_KEY is not set, so no buyer-voice evidence can be collected");
  }
  const baseUrl = (input.baseUrl ?? process.env.DEEPSEEK_RESEARCH_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const fetchImpl = input.fetchImpl ?? fetch;
  const excerptChars = Math.max(200, Math.min(input.excerptChars ?? DEFAULT_EXCERPT_CHARS, MAX_EXCERPT_CHARS));
  const perSearch = Math.max(1, Math.min(input.resultsPerSearch ?? DEFAULT_RESULTS_PER_SEARCH, 20));
  const queries = buyerVoiceQueries(input);
  const ownDomain = (input.ownDomain ?? "").toLowerCase().replace(/^www\./, "");
  const excluded = [...(input.excludedDomains ?? [])];
  if (ownDomain) excluded.push(ownDomain);

  const sources: ResearchProviderSource[] = [];
  const seenUrls = new Set<string>();
  const notes: string[] = [];
  const failures: string[] = [];
  let dropped = 0;
  let searched = 0;

  for (const { query, question } of queries) {
    searched += 1;
    let rows: DeepSeekSearchRow[] = [];
    const normalizedQuestion = question.question.replace(/\s+/g, " ").trim();
    const oriQuestion = normalizedQuestion.slice(0, 128);
    if (normalizedQuestion.length > oriQuestion.length) {
      input.onTruncation?.("voiceQuestionsShortened", normalizedQuestion.length - oriQuestion.length);
    }
    await input.beforeDispatch?.();
    try {
      const response = await fetchImpl(`${baseUrl}/v1/tools/search`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          query,
          count: perSearch,
          need_content: true,
          // The question, not the keyword alone: the search API uses it to
          // understand what the reader is trying to decide.
          ori_question: oriQuestion,
        }),
        signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
      });
      if (!response.ok) {
        const body = (await response.text().catch(() => "")).slice(0, 240);
        throw new BuyerVoiceError(`search returned HTTP ${response.status}${body ? `: ${body}` : ""}`);
      }
      const payload = await response.json() as { results?: unknown };
      rows = Array.isArray(payload.results) ? payload.results.filter((row): row is DeepSeekSearchRow =>
        Boolean(row) && typeof row === "object" && !Array.isArray(row)) : [];
    } catch (error) {
      failures.push(`${query}: ${error instanceof Error ? error.message : "search failed"}`);
      continue;
    }

    const retrievedAt = new Date().toISOString();
    for (const [rank, row] of rows.entries()) {
      const url = normalizedUrl(typeof row.url === "string" ? row.url : "");
      if (!url) {
        dropped += 1;
        continue;
      }
      const host = hostname(url);
      if (!host || excludedHost(host, excluded)) {
        dropped += 1;
        continue;
      }
      const kind = buyerVoiceKind(url);
      if (!kind) {
        dropped += 1;
        continue;
      }
      if (seenUrls.has(url)) {
        dropped += 1;
        continue;
      }
      seenUrls.add(url);

      // Reddit is a pointer, never a page read. The search API's `content` is
      // the page text; storing it would be exactly the transcript the platform
      // does not allow, so only the title and URL survive.
      const reddit = kind === "community";
      const rawContent = typeof row.content === "string"
        ? row.content.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
        : "";
      if (!reddit && rawContent.length > excerptChars) {
        input.onTruncation?.("voiceExcerptsShortened", rawContent.length - excerptChars);
      }
      const content = reddit ? "" : cleanText(row.content, excerptChars);
      const publishedAt = isoDate(row.published_at);
      sources.push({
        provider: "buyer_voice",
        url,
        title: cleanText(row.title, 300) || host,
        community: reddit && subreddit(url) ? `r/${subreddit(url)}` : undefined,
        excerpt: content || undefined,
        // A search result usually has no publication date. The observation time
        // is stored instead and the metadata says so, so a 2019 thread cannot
        // pass the freshness window as if it were new.
        publishedAt: publishedAt ?? retrievedAt,
        contentHash: hash({ provider: "buyer_voice", url }),
        language: input.language,
        metadata: {
          query,
          question_id: question.id,
          lens: question.lens,
          source_kind: kind,
          access_method: reddit ? "search_result" : "search_content",
          rank,
          domain: host,
          observed_at: retrievedAt,
          date_source: publishedAt ? "published" : "observed",
          market: input.market ?? null,
        },
      });
    }
  }

  if (queries.length === 0) {
    notes.push("buyer_voice: no plan question names buyer voice, so no searches were dispatched");
  }
  if (failures.length > 0) {
    notes.push(`buyer_voice: ${failures.length} of ${searched} searches failed`);
    if (sources.length === 0) throw new BuyerVoiceError(failures[0]);
  }
  if (dropped > 0) {
    notes.push(`buyer_voice: ${dropped} result(s) were not buyer voice, were excluded, or repeated a URL`);
  }
  return { sources, searched, failed: failures.length, dropped, notes };
}
