import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";

import type { Prisma, PrismaClient } from "@prisma/client";

import { chromeExecutable } from "@/lib/agent-tasks/screenshots";
import { rethrowDispatchLoss } from "@/lib/research/dispatch-authority";
import {
  documentMarkup,
  fetchPublicDocument,
  type PublicDocumentTransport,
  type ResolvedAddress,
} from "@/lib/crawler/engine";
import { htmlToText } from "@/lib/projects/business-knowledge-extract";
import { knowledgeFactMeta, knowledgeFactValue } from "@/lib/projects/business-knowledge-facts";
import { readBusinessKnowledgeSplit, resolveSiteContext } from "@/lib/site/context";
import {
  RECOMMENDATION_POLICY_VERSION,
  sealPacket,
  type EvidencePacket,
  type PacketLink,
  type PacketPage,
  type ResolvedEvidenceRequest,
} from "@/lib/recommendation/contracts";

/**
 * Build the one evidence packet every assessment receives.
 *
 * Production, reassessment, shadow and evaluation call this module. There is no
 * second retrieval or ranking implementation, because a different input path
 * cannot prove what the monthly pipeline does.
 *
 * Lexical matching chooses candidate sections; it does not judge whether they
 * answer the question. Selection is relevance-first, so the homepage cannot
 * consume the page budget merely by existing. When stored text is missing the
 * service may retrieve the page through the existing safe fetch path, and the
 * model may request more evidence before it returns a final decision.
 */

export type PacketDb = Pick<
  PrismaClient,
  | "site"
  | "crawl"
  | "auditPage"
  | "researchFinding"
  | "researchSource"
  | "businessKnowledgeDocument"
  | "businessKnowledgeRevision"
  | "evidenceRecord"
  | "siteProfile"
>;

export type PacketCandidate = {
  findingId: string;
  dedupKey: string;
  findingType: string;
  theme: string;
  summary: string;
  premise: string | null;
  observedAt: Date;
  sourceIds: string[];
};

export type PacketOptions = {
  projectId: string;
  siteId: string;
  candidate: PacketCandidate;
  maxPages?: number;
  maxCharsPerPage?: number;
  maxSources?: number;
  /** Read-only evaluation may supply facts extracted from live pages. */
  businessFacts?: EvidencePacket["businessFacts"];
  maxLiveFetches?: number;
  /** Called before each network fetch; throw to stop before dispatch. */
  beforeFetch?: () => void | Promise<void>;
  /** Reports the bytes actually read for budget accounting. */
  onBytes?: (bytes: number) => void;
  /** Remaining aggregate byte allowance, read before each fetch. */
  remainingBytes?: () => number;
  /** Absolute epoch-millisecond deadline shared with the run budget. */
  deadlineAt?: number;
  /** Test seam: perform the pinned request without a real socket. */
  transport?: PublicDocumentTransport;
  /** Test seam: resolve a hostname without real DNS. */
  resolve?: (hostname: string) => Promise<string | ResolvedAddress | ResolvedAddress[]>;
  now?: Date;
};

const DEFAULT_MAX_PAGES = 6;
const DEFAULT_MAX_CHARS = 3_000;
const DEFAULT_MAX_SOURCES = 8;
/** Read the whole known inventory in bounded batches. */
const INVENTORY_BATCH = 500;
/** The packet projection is bounded by the schema; search uses every row. */
const MAX_PACKET_INVENTORY = 2_000;
const MAX_SEARCH = 40;
const MAX_LINKS = 200;
const MAX_LIVE_CHARS = 120_000;
const execFileAsync = promisify(execFile);

const STOPWORDS = new Set([
  "the", "and", "for", "with", "without", "from", "this", "that", "these", "those",
  "our", "your", "their", "are", "was", "were", "have", "has", "had", "will", "would",
  "can", "could", "should", "not", "but", "they", "them", "there", "what", "when",
  "where", "which", "who", "how", "why", "all", "any", "some", "more", "most",
  "les", "des", "une", "aux", "pour", "avec", "sans", "dans", "sur", "est", "sont",
  "que", "qui", "pas", "plus", "mais", "leur", "leurs", "cette", "ces", "son", "sa",
  "los", "las", "una", "unos", "unas", "para", "con", "sin", "por", "como", "del",
  "más", "pero", "sus", "este", "esta", "estos", "estas", "page", "pages", "site",
  "website", "content", "contenu", "section", "article", "articles", "post", "blog",
  "candidate", "candidat", "addresses", "address", "explains", "explain", "covers",
  "cover", "answers", "answer", "missing", "absent", "dedicated", "dédiée",
]);

/** Unicode-safe terms: an ASCII split would discard non-Latin scripts entirely. */
export function packetTerms(...values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const value of values) {
    if (!value) continue;
    for (const token of value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
      if (token.length < 3 || STOPWORDS.has(token) || seen.has(token)) continue;
      seen.add(token);
      terms.push(token);
    }
  }
  return terms;
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function pageId(url: string): string {
  return `page:${shortHash(url)}`;
}

function sourceId(id: string): string {
  return `source:${id}`;
}

function factId(field: string): string {
  return `fact:${field}`;
}

function searchId(id: string): string {
  return `search:${id}`;
}

/** A lower-cased, accent-folded string plus a map back to original offsets. */
function normaliseWithMap(text: string): { lower: string; map: number[] } {
  let lower = "";
  const map: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const folded = text[index].normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    for (const char of folded) {
      lower += char;
      map.push(index);
    }
  }
  map.push(text.length);
  return { lower, map };
}

/**
 * Build overlapping windows around the need's terms, on the original text.
 *
 * The old implementation searched a whitespace-normalised copy and then sliced
 * the original with those offsets, which shifted every section after the first
 * collapsed space. The index map keeps offsets honest.
 */
export function relevantSections(text: string, terms: string[], maxChars: number): Array<{ locator: string; text: string }> {
  if (!text.trim()) return [];
  const { lower, map } = normaliseWithMap(text);
  const windows: Array<{ start: number; end: number }> = [];
  const windowSize = Math.max(700, Math.min(1_800, Math.floor(maxChars / 2)));
  for (const term of terms.slice(0, 10)) {
    let index = lower.indexOf(term);
    let found = 0;
    while (index >= 0 && found < 2) {
      const start = map[Math.max(0, index - Math.floor(windowSize / 3))] ?? 0;
      const end = map[Math.min(lower.length, index + windowSize)] ?? text.length;
      windows.push({ start, end });
      index = lower.indexOf(term, index + term.length);
      found += 1;
    }
  }
  if (windows.length === 0) {
    windows.push({ start: 0, end: Math.min(text.length, maxChars) });
  }
  windows.sort((a, b) => a.start - b.start);
  const merged: Array<{ start: number; end: number }> = [];
  for (const window of windows) {
    const last = merged[merged.length - 1];
    if (last && window.start <= last.end + 120) last.end = Math.max(last.end, window.end);
    else merged.push({ ...window });
  }
  const sections: Array<{ locator: string; text: string }> = [];
  let budget = maxChars;
  for (const window of merged) {
    if (budget <= 0) break;
    const slice = text
      .slice(window.start, Math.min(window.end, window.start + budget))
      .replace(/\s+/g, " ")
      .trim();
    if (!slice) continue;
    sections.push({ locator: `chars:${window.start}-${window.start + slice.length}`, text: slice });
    budget -= slice.length;
  }
  return sections.slice(0, 8);
}

type RetrievedPage = {
  url: string;
  title: string | null;
  text: string;
  html: string;
  status: number;
  finalUrl: string;
  note: string | null;
  retrieval: "live" | "rendered" | "unavailable";
  bytes: number;
  /** Length of the extracted body before the live-text cap was applied. */
  totalChars: number;
  /** True when the transport or extraction limit made the text incomplete. */
  truncated: boolean;
  /** Which retrieval limit caused the incompleteness. */
  truncation: "none" | "byte_limit" | "text_limit";
};

const SHELL_MARKERS = /enable javascript|javascript is required|access denied|just a moment|attention required|captcha|cf-challenge|please verify you are human/i;

/**
 * Bounded retrieval through the crawler's safe public-document path.
 *
 * Redirects are followed manually and every hop is checked before dispatch. The
 * body is streamed to a byte cap and returned with an explicit truncation flag.
 */
/**
 * A bounded client-side render through the existing Chromium capability.
 *
 * This is not a second crawler: the initial document has already passed the
 * origin/redirect/SSRF/byte checks, and the render is one extra bounded attempt
 * on that same final URL. A failed or unavailable render stays unknown.
 */
async function renderClientPage(
  url: string,
  opts: { deadlineAt?: number; maxBytes?: number; beforeRender?: () => void | Promise<void> } = {}
): Promise<{ html: string; text: string; title: string | null; bytes: number; truncated: boolean } | null> {
  const chrome = await chromeExecutable();
  if (!chrome) return null;
  const remaining = opts.deadlineAt ? Math.max(1, opts.deadlineAt - Date.now()) : 20_000;
  const timeout = Math.max(1, Math.min(20_000, remaining));
  const maxBuffer = Math.max(64 * 1024, Math.min(opts.maxBytes ?? 2 * 1024 * 1024, 4 * 1024 * 1024));
  await opts.beforeRender?.();
  try {
    const { stdout } = await execFileAsync(
      chrome,
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--hide-scrollbars",
        "--virtual-time-budget=15000",
        "--run-all-compositor-stages-before-draw",
        "--dump-dom",
        url,
      ],
      { timeout, maxBuffer }
    );
    const html = stdout;
    const text = htmlToText(documentMarkup(html));
    const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() ?? null;
    return {
      html,
      text,
      title,
      bytes: Buffer.byteLength(html),
      truncated: Buffer.byteLength(html) >= maxBuffer,
    };
  } catch {
    return null;
  }
}

export async function retrievePage(
  url: string,
  siteDomain: string,
  opts: {
    beforeHop?: (url: string) => void | Promise<void>;
    maxBytes?: number;
    deadlineAt?: number;
    transport?: PublicDocumentTransport;
    resolve?: (hostname: string) => Promise<string | ResolvedAddress | ResolvedAddress[]>;
    onBytes?: (bytes: number) => void;
    /** Test seam for the bounded client-side render. */
    render?: (
      url: string
    ) => Promise<{ html: string; text: string; title: string | null; bytes: number; truncated: boolean } | null>;
  } = {}
): Promise<RetrievedPage> {
  const domain = siteDomain.replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "").toLowerCase();
  const unavailable = (note: string, status = 0, bytes = 0, finalUrl = url): RetrievedPage => ({
    url,
    title: null,
    text: "",
    html: "",
    status,
    finalUrl,
    note,
    retrieval: "unavailable",
    bytes,
    totalChars: 0,
    truncated: false,
    truncation: "none",
  });
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return unavailable("invalid URL");
  }
  const host = target.hostname.replace(/^www\./, "").toLowerCase();
  if (host !== domain && !host.endsWith(`.${domain}`)) {
    return unavailable("URL is outside the site domain");
  }
  const isSiteHost = (candidate: URL): boolean => {
    const candidateHost = candidate.hostname.replace(/^www\./, "").toLowerCase();
    return candidateHost === domain || candidateHost.endsWith(`.${domain}`);
  };
  try {
    const doc = await fetchPublicDocument(target.toString(), {
      maxBytes: opts.maxBytes ?? 2 * 1024 * 1024,
      timeoutMs: 20_000,
      deadlineAt: opts.deadlineAt,
      allowedHost: isSiteHost,
      beforeHop: opts.beforeHop,
      onBytes: opts.onBytes,
      transport: opts.transport,
      resolve: opts.resolve,
    });
    const finalUrl = doc.finalUrl || url;
    const finalHost = new URL(finalUrl).hostname.replace(/^www\./, "").toLowerCase();
    if (finalHost !== domain && !finalHost.endsWith(`.${domain}`)) {
      return unavailable("redirect left the site domain", doc.statusCode, doc.bytes, finalUrl);
    }
    if (!doc.contentType.includes("html") && !doc.contentType.includes("xml")) {
      return unavailable(`non-HTML content (${doc.contentType || "unknown"})`, doc.statusCode, doc.bytes, finalUrl);
    }
    const html = doc.html;
    const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() ?? null;
    // Wix and similar builders embed base64 payloads inside comments and
    // templates; stripping tags alone would hand the model encoded noise.
    const extracted = htmlToText(documentMarkup(html));
    const textLimited = extracted.length > MAX_LIVE_CHARS;
    const text = extracted.slice(0, MAX_LIVE_CHARS);
    const truncated = doc.truncated || textLimited;
    const truncation = doc.truncated ? "byte_limit" : textLimited ? "text_limit" : "none";
    const note = doc.truncated
      ? "document exceeded the byte limit; text may be incomplete"
      : textLimited
        ? "extracted text exceeded the live-text limit; text may be incomplete"
        : null;
    if (doc.statusCode !== 200) {
      return { ...unavailable(`HTTP ${doc.statusCode}`, doc.statusCode, doc.bytes, finalUrl), title, html, truncated, truncation };
    }
    if ((SHELL_MARKERS.test(html) && text.length < 1_500) || text.length < 80) {
      if (opts.render) await opts.beforeHop?.(finalUrl);
      const rendered = opts.render
        ? await opts.render(finalUrl)
        : await renderClientPage(finalUrl, {
            deadlineAt: opts.deadlineAt,
            maxBytes: opts.maxBytes,
            beforeRender: () => opts.beforeHop?.(finalUrl),
          });
      if (rendered && rendered.text.length >= 80) {
        opts.onBytes?.(rendered.bytes);
        const renderedLimited = rendered.text.length > MAX_LIVE_CHARS;
        const renderedText = rendered.text.slice(0, MAX_LIVE_CHARS);
        return {
          url,
          title: rendered.title ?? title,
          text: renderedText,
          html: rendered.html,
          status: doc.statusCode,
          finalUrl,
          note: "text came from a bounded client-side render",
          retrieval: "rendered",
          bytes: doc.bytes + rendered.bytes,
          totalChars: rendered.text.length,
          truncated: rendered.truncated || renderedLimited,
          truncation: rendered.truncated ? "byte_limit" : renderedLimited ? "text_limit" : "none",
        };
      }
      if (SHELL_MARKERS.test(html) && text.length < 1_500) {
        return { ...unavailable("page is a bot challenge or client-rendered shell", doc.statusCode, doc.bytes, finalUrl), title, html, truncated, truncation };
      }
      if (text.length < 80) {
        return { ...unavailable("no usable body text was extracted", doc.statusCode, doc.bytes, finalUrl), title, html, truncated, truncation };
      }
    }
    return {
      url,
      title,
      text,
      html,
      status: doc.statusCode,
      finalUrl,
      note,
      retrieval: "live",
      bytes: doc.bytes,
      totalChars: extracted.length,
      truncated,
      truncation,
    };
  } catch (error) {
    rethrowDispatchLoss(error);
    return unavailable(error instanceof Error ? error.message.slice(0, 300) : "retrieval failed");
  }
}

export function extractInternalLinks(html: string, fromUrl: string, siteDomain: string): Array<{ toUrl: string; anchor: string }> {
  const domain = siteDomain.replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "").toLowerCase();
  const links: Array<{ toUrl: string; anchor: string }> = [];
  const seen = new Set<string>();
  for (const match of documentMarkup(html).matchAll(/<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    let absolute: string;
    try {
      absolute = new URL(match[1], fromUrl).toString();
    } catch {
      continue;
    }
    const host = new URL(absolute).hostname.replace(/^www\./, "").toLowerCase();
    if (host !== domain && !host.endsWith(`.${domain}`)) continue;
    const anchor = htmlToText(match[2]).slice(0, 200);
    const key = `${absolute}|${anchor}`;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ toUrl: absolute, anchor });
    if (links.length >= MAX_LINKS) break;
  }
  return links;
}

function buildPage(
  row: {
    url: string;
    title: string | null;
    contentText: string | null;
    contentHash: string | null;
    statusCode: number;
    language: string | null;
    retrieval: "stored" | "live" | "rendered" | "unavailable";
    retrievalNote: string | null;
    truncation?: "none" | "sectioned" | "byte_limit" | "text_limit" | "offset";
  },
  terms: string[],
  maxChars: number
): PacketPage {
  const text = row.contentText ?? "";
  const selected = relevantSections(text, terms, maxChars);
  const supplied = selected.map((section) => section.text).join("\n\n");
  const sectioned = supplied.length < text.length;
  const truncation = row.truncation && row.truncation !== "none"
    ? row.truncation
    : sectioned
      ? "sectioned"
      : row.retrievalNote && /byte limit/i.test(row.retrievalNote)
        ? "byte_limit"
        : row.retrievalNote && /live-text limit/i.test(row.retrievalNote)
          ? "text_limit"
          : "none";
  const id = pageId(row.url);
  return {
    id,
    url: row.url,
    title: row.title,
    contentHash: row.contentHash ?? (text ? createHash("sha256").update(text).digest("hex") : null),
    text: supplied,
    truncated: sectioned || truncation === "byte_limit" || truncation === "text_limit",
    retrieval: row.retrieval,
    status: row.statusCode,
    language: row.language,
    inspected: supplied.length,
    totalChars: text.length,
    offset: 0,
    retrievalNote: row.retrievalNote,
    truncation,
    sections: selected.map((section, index) => ({
      id: `section:${id}:${index}`,
      locator: section.locator,
      text: section.text,
    })),
  };
}

/** A requested page is supplied from the requested offset, not re-sectioned. */
function buildFullPage(
  row: {
    url: string;
    title: string | null;
    contentText: string | null;
    contentHash: string | null;
    statusCode: number;
    language: string | null;
    retrieval: "stored" | "live" | "rendered" | "unavailable";
    retrievalNote: string | null;
  },
  maxChars: number,
  opts: {
    offset?: number;
    /** Absolute offset represented by `contentText` when it is already a slice. */
    startOffset?: number;
    /** Known total body length, when `contentText` is only the requested slice. */
    totalChars?: number;
    transportTruncated?: boolean;
    truncationHint?: "byte_limit" | "text_limit";
    previous?: PacketPage;
  } = {}
): PacketPage {
  const full = row.contentText ?? "";
  const offset = Math.max(0, opts.offset ?? 0);
  const startOffset = Math.max(0, opts.startOffset ?? offset);
  const totalChars = Math.max(full.length, opts.totalChars ?? full.length);
  const text = full.slice(offset, offset + maxChars);
  const transportTruncated = opts.transportTruncated === true;
  const reachesEnd = startOffset + text.length >= totalChars;
  const truncated = transportTruncated || !reachesEnd;
  const truncation = opts.truncationHint === "byte_limit"
    ? "byte_limit"
    : opts.truncationHint === "text_limit"
      ? "text_limit"
      : !reachesEnd
        ? startOffset > 0
          ? "offset"
          : "text_limit"
        : "none";
  const id = pageId(row.url);
  const append = Boolean(opts.previous && opts.previous.truncation !== "sectioned" && startOffset > 0);
  const newSection = text
    ? { id: `section:${id}:${startOffset}`, locator: `chars:${startOffset}-${startOffset + text.length}`, text }
    : null;
  const sections = append && opts.previous
    ? [...opts.previous.sections, ...(newSection ? [newSection] : [])].slice(-12)
    : newSection
      ? [newSection]
      : [];
  const combinedText = append && opts.previous ? `${opts.previous.text}\n\n${text}` : text;
  return {
    id,
    url: row.url,
    title: row.title,
    contentHash: row.contentHash ?? (full ? createHash("sha256").update(full).digest("hex") : null),
    text: combinedText,
    truncated,
    retrieval: row.retrieval,
    status: row.statusCode,
    language: row.language,
    inspected: combinedText.length,
    totalChars,
    offset: append ? opts.previous?.offset ?? 0 : startOffset,
    retrievalNote: row.retrievalNote,
    truncation,
    sections,
  };
}

function metric(metrics: unknown, key: string): number | null {
  const value = (metrics as Record<string, { value?: unknown } | undefined> | null)?.[key]?.value;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function dimension(dimensions: unknown, key: string): string | null {
  const value = (dimensions as Record<string, unknown> | null)?.[key];
  return typeof value === "string" ? value : null;
}

export type InventoryRow = {
  url: string;
  title: string | null;
  contentText: string | null;
  contentHash: string | null;
  statusCode: number;
  indexable: boolean;
};

/** The complete known inventory, read in bounded batches. */
export async function loadInventory(db: PacketDb, crawlId: string): Promise<InventoryRow[]> {
  const rows: InventoryRow[] = [];
  let cursor: string | null = null;
  for (;;) {
    const batch: Array<InventoryRow & { id: string }> = await db.auditPage.findMany({
      where: { crawlId },
      select: { id: true, url: true, title: true, contentText: true, contentHash: true, statusCode: true, indexable: true },
      orderBy: { id: "asc" },
      take: INVENTORY_BATCH,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    rows.push(
      ...batch.map((row) => ({
        url: row.url,
        title: row.title,
        contentText: row.contentText,
        contentHash: row.contentHash,
        statusCode: row.statusCode,
        indexable: row.indexable,
      }))
    );
    if (batch.length < INVENTORY_BATCH) break;
    const nextCursor = batch[batch.length - 1].id;
    // A fixture or a client that ignores the cursor must not loop forever.
    if (!nextCursor || nextCursor === cursor) break;
    cursor = nextCursor;
  }
  return rows.sort((a, b) => a.url.localeCompare(b.url));
}

/**
 * The rows behind one packet, kept out of the serialized evidence.
 *
 * `inventory_search` must search every known page, not only the packet's bounded
 * URL projection. The packet is still the exact evidence the model receives; this
 * in-process index is only the service-side resolver. Replayed packets have no
 * index, and their terminal request history is already in the packet.
 */
const packetInventoryRows = new WeakMap<EvidencePacket, InventoryRow[]>();

export function inventoryRowsForPacket(packet: EvidencePacket): InventoryRow[] {
  return packetInventoryRows.get(packet) ?? [];
}

function rankRows(rows: InventoryRow[], terms: string[]): Array<{ row: InventoryRow; score: number }> {
  return rows
    .map((row) => {
      const haystack = `${row.title ?? ""} ${row.url} ${(row.contentText ?? "").slice(0, 6_000)}`
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase();
      const score = terms.reduce((total, term) => total + (haystack.includes(term) ? 1 : 0), 0);
      return { row, score };
    })
    .sort((a, b) => b.score - a.score || a.row.url.length - b.row.url.length);
}

// Revalidate the same ownership on packet creation and reuse. Source ids on
// old findings are JSON, with no database constraint tying them to the run.
export function packetSourceScope(owner: { projectId: string; siteId: string }, findingId: string) {
  return { run: { projectId: owner.projectId, siteId: owner.siteId, findings: { some: { id: findingId } } } };
}

export function packetSearchScope(owner: { projectId: string; siteId: string }): Prisma.EvidenceRecordWhereInput {
  return {
    projectId: owner.projectId,
    siteId: owner.siteId,
    kind: { in: ["gsc_query", "gsc_page", "keyword_metrics"] },
    supersededById: null,
  };
}

export async function buildEvidencePacket(db: PacketDb, opts: PacketOptions): Promise<EvidencePacket> {
  const maxPages = Math.max(1, Math.min(opts.maxPages ?? DEFAULT_MAX_PAGES, 10));
  const maxChars = Math.max(800, Math.min(opts.maxCharsPerPage ?? DEFAULT_MAX_CHARS, 8_000));
  const maxSources = Math.max(1, Math.min(opts.maxSources ?? DEFAULT_MAX_SOURCES, 20));
  const maxLiveFetches = Math.max(0, Math.min(opts.maxLiveFetches ?? 4, 6));
  const limitations: string[] = [];
  const trace: EvidencePacket["trace"] = [];
  const requests: EvidencePacket["requests"] = [];

  const site = await db.site.findUnique({
    where: { id: opts.siteId, retiredAt: null, project: { retiredAt: null } },
    select: { id: true, domain: true, projectId: true },
  });
  if (!site || site.projectId !== opts.projectId) throw new Error("packet site does not belong to the project");

  const context = await resolveSiteContext(db, opts.siteId).catch(() => null);
  if (!context) limitations.push("site language/market context could not be resolved");
  if (context && context.source.language !== "business_knowledge" && context.source.language !== "site_profile") {
    limitations.push(`language was inferred from ${context.source.language}`);
  }

  const knowledge = await readBusinessKnowledgeSplit(db, opts.projectId);
  const revisionNumber = knowledge ? (knowledge.acceptedRevision ?? knowledge.revision) : null;
  const businessFacts: EvidencePacket["businessFacts"] = [];
  if (!knowledge) {
    limitations.push("no business knowledge document exists; offer fit may be unverified");
  } else {
    const trustedFields = new Set<string>();
    const pushFacts = (fields: Record<string, unknown>, trusted: boolean) => {
      for (const [field, value] of Object.entries(fields)) {
        const values = knowledgeFactValue(value);
        if (values.length === 0) continue;
        const meta = knowledgeFactMeta(value);
        if (meta.publicationUse === "prohibited") continue;
        // A working-revision value and an accepted value for the same field
        // must not share an id; both stay addressable as separate facts.
        const idField = trusted || !trustedFields.has(field) ? field : `${field}:unconfirmed`;
        if (trusted) trustedFields.add(field);
        businessFacts.push({
          id: factId(idField),
          field,
          value: values.join("; "),
          sourceUrl: meta.sourceUrl,
          provenanceKind: meta.provenanceKind,
          provenanceStatus: meta.provenanceStatus,
          publicationUse: meta.publicationUse,
          documentRevision: revisionNumber,
          trusted,
        });
      }
    };
    pushFacts(knowledge.trustedFields, true);
    pushFacts(knowledge.unconfirmedFields, false);
    if (knowledge.acceptedRevision == null) limitations.push("business knowledge is a working revision, not owner-accepted");
  }
  if (knowledge && businessFacts.length === 0) {
    limitations.push("the business knowledge document contains no usable facts; offer fit may be unverified");
  }

  const crawl = await db.crawl.findFirst({
    where: { siteId: opts.siteId, status: "COMPLETED" },
    orderBy: { finishedAt: "desc" },
    select: { id: true, pagesFound: true, maxPages: true, finishedAt: true },
  });
  if (!crawl) limitations.push("no completed crawl exists; site coverage cannot be assessed");

  const rows = crawl ? await loadInventory(db, crawl.id) : [];
  if (crawl) {
    if (rows.length > MAX_PACKET_INVENTORY) {
      limitations.push(
        `the packet shows the first ${MAX_PACKET_INVENTORY} of ${rows.length} known pages; inventory_search still searches every known page`
      );
    }
    if (crawl.maxPages > 0 && crawl.pagesFound >= crawl.maxPages) {
      limitations.push(`the crawl reached its ${crawl.maxPages}-page cap, so the inventory is incomplete`);
    }
    if (rows.some((row) => row.statusCode !== 200)) {
      limitations.push("some known pages returned a non-200 status and could not be assessed");
    }
    if (rows.some((row) => !row.contentText)) {
      limitations.push("some known pages have no stored text; their content is unknown, not absent");
    }
  }

  const terms = packetTerms(opts.candidate.theme, opts.candidate.summary, opts.candidate.premise);
  const ranked = rankRows(rows, terms);
  const selectedRows = ranked.filter((entry) => entry.score > 0).slice(0, maxPages).map((entry) => entry.row);
  if (selectedRows.length < 2) {
    for (const entry of ranked) {
      if (selectedRows.length >= Math.min(2, maxPages)) break;
      if (!selectedRows.some((row) => row.url === entry.row.url)) selectedRows.push(entry.row);
    }
  }
  if (selectedRows.length === 0 && rows.length > 0) selectedRows.push(rows[0]);

  const pages: PacketPage[] = [];
  let liveFetches = 0;
  for (const row of selectedRows.slice(0, maxPages)) {
    let contentText = row.contentText;
    let retrieval: "stored" | "live" | "rendered" | "unavailable" = contentText ? "stored" : "unavailable";
    let note: string | null = contentText ? null : "no stored page text";
    let title = row.title;
    let statusCode = row.statusCode;
    let retrievalTruncation: "none" | "byte_limit" | "text_limit" = "none";
    if (!contentText && row.statusCode === 200 && liveFetches < maxLiveFetches) {
      const remaining = opts.remainingBytes?.() ?? 2 * 1024 * 1024;
      if (remaining <= 0) {
        note = "byte budget exhausted";
        limitations.push(`page text for ${row.url} was not retrieved: byte budget exhausted`);
      } else {
        let live: RetrievedPage | null = null;
        try {
          live = await retrievePage(row.url, site.domain, {
            beforeHop: opts.beforeFetch,
            onBytes: opts.onBytes,
            deadlineAt: opts.deadlineAt,
            transport: opts.transport,
            resolve: opts.resolve,
            maxBytes: Math.min(2 * 1024 * 1024, remaining),
          });
        } catch (error) {
          rethrowDispatchLoss(error);
          note = "fetch budget exhausted";
          limitations.push(`page text for ${row.url} was not retrieved: ${error instanceof Error ? error.message.slice(0, 200) : "budget exhausted"}`);
        }
        if (live) {
          liveFetches += 1;
          if (live.retrieval === "live" || live.retrieval === "rendered") {
            contentText = live.text;
            retrieval = live.retrieval;
            note = live.note;
            title = live.title ?? title;
            statusCode = live.status;
            retrievalTruncation = live.truncation;
            limitations.push(`page text for ${row.url} came from a bounded live fetch, not the stored crawl`);
          } else {
            note = live.note;
            limitations.push(`page text for ${row.url} could not be retrieved: ${live.note}`);
          }
        }
      }
    }
    pages.push(
      buildPage(
        { url: row.url, title, contentText, contentHash: row.contentHash, statusCode, language: context?.language ?? null, retrieval, retrievalNote: note, truncation: retrievalTruncation },
        terms,
        maxChars
      )
    );
  }
  if (pages.some((page) => page.truncated)) {
    limitations.push("selected page text was sectioned or truncated; unread sections are unknown");
  }
  if (pages.length === 0) limitations.push("no relevant page text was selected for assessment");

  const citedIds = [...new Set(opts.candidate.sourceIds)];
  const sourceRows = citedIds.length
    ? await db.researchSource.findMany({
        where: { id: { in: citedIds }, ...packetSourceScope(opts, opts.candidate.findingId) },
        select: { id: true, url: true, title: true, provider: true, excerpt: true, retrievedAt: true, language: true },
        orderBy: [{ retrievedAt: "desc" }, { id: "asc" }],
        take: maxSources,
      })
    : [];
  if (sourceRows.length < citedIds.length) {
    limitations.push(`${citedIds.length - sourceRows.length} cited sources were unavailable for this run or outside the ${maxSources} most recent sources`);
  }
  if (sourceRows.length === 0) limitations.push("the candidate has no research source text; need support is unknown");

  // Recent observations give the assessment a dated snapshot of search demand.
  const searchScope = packetSearchScope(opts);
  const searchRows = await db.evidenceRecord.findMany({
    where: searchScope,
    select: { id: true, kind: true, dimensions: true, metrics: true },
    orderBy: [{ observedAt: "desc" }, { id: "asc" }],
    take: MAX_SEARCH,
  });
  if (searchRows.length === MAX_SEARCH) {
    const total = await db.evidenceRecord.count({ where: searchScope });
    if (total > MAX_SEARCH) limitations.push(`${total - MAX_SEARCH} older search observations were omitted`);
  }
  const effectiveFacts = opts.businessFacts ?? businessFacts;
  const search: EvidencePacket["search"] = searchRows.map((row) => ({
    id: searchId(row.id),
    query: dimension(row.dimensions, "query") ?? dimension(row.dimensions, "url") ?? "",
    pageUrl: dimension(row.dimensions, "url"),
    windowStart: dimension(row.dimensions, "windowStart"),
    windowEnd: dimension(row.dimensions, "windowEnd"),
    clicks: metric(row.metrics, "first_party:clicks"),
    impressions: metric(row.metrics, "first_party:impressions"),
    position: metric(row.metrics, "first_party:position"),
    ctr: metric(row.metrics, "first_party:ctr"),
    source: row.kind,
  }));

  trace.push({
    round: 0,
    action: "packet",
    detail: `assembled ${pages.length} pages, ${sourceRows.length} sources, ${effectiveFacts.length} facts`,
    at: new Date().toISOString(),
  });

  let cappedLimitations = limitations;
  if (limitations.length > 20) {
    const overflow = limitations.slice(19);
    trace.push({
      round: 0,
      action: "packet",
      detail: `additional limitations: ${overflow.join("; ").slice(0, 600)}`,
      at: new Date().toISOString(),
    });
    cappedLimitations = [...limitations.slice(0, 19), `+${overflow.length} further limitations were recorded in the trace`];
  }

  const packet = sealPacket(
    {
      projectId: opts.projectId,
      siteId: opts.siteId,
      policyVersion: RECOMMENDATION_POLICY_VERSION,
      candidate: {
        findingId: opts.candidate.findingId,
        findingType: opts.candidate.findingType,
        theme: opts.candidate.theme,
        summary: opts.candidate.summary,
        premise: opts.candidate.premise,
        observedAt: opts.candidate.observedAt.toISOString(),
        dedupKey: opts.candidate.dedupKey,
        sourceIds: sourceRows.map((row) => row.id),
      },
      businessFacts: effectiveFacts,
      context: {
        language: context?.language ?? null,
        audience: context?.audience ?? null,
        market: context?.audienceMarket ?? context?.market ?? null,
        marketSource: context?.source.audienceCountry ?? context?.source.country ?? null,
      },
      sources: sourceRows.map((row) => ({
        id: sourceId(row.id),
        url: row.url,
        title: row.title,
        provider: row.provider,
        excerpt: row.excerpt,
        observedAt: row.retrievedAt.toISOString(),
        language: row.language,
      })),
      pages,
      links: [],
      requests,
      trace,
      inventory: rows.slice(0, MAX_PACKET_INVENTORY).map((row) => ({
        url: row.url,
        title: row.title,
        status: row.statusCode,
        indexable: row.indexable,
        retrieval: row.contentText ? "stored" : "unavailable",
      })),
      search,
      limitations: cappedLimitations,
    },
    opts.now ?? new Date()
  );
  packetInventoryRows.set(packet, rows);
  return packet;
}

export type ExpandResult = {
  packet: EvidencePacket;
  actions: string[];
  requested: number;
  retrieved: number;
  failed: number;
  progress: boolean;
  newEvidence: boolean;
  limitations: string[];
};

type UpsertOutcome = {
  page: PacketPage | null;
  changed: boolean;
  status: "fulfilled" | "partial" | "unavailable" | "no_progress" | "budget_exhausted";
  detail: string;
};

/**
 * Resolve evidence requests against the site and return a new sealed packet.
 *
 * Requests never authorise a new web crawl: page retrieval is limited to the
 * site's own origin, and inventory discovery only searches known URLs. Stored
 * crawl text is used before a live fetch. A request that cannot be satisfied
 * becomes an explicit terminal outcome, never a fake success or absence claim.
 */
export async function expandEvidencePacket(
  db: PacketDb,
  packet: EvidencePacket,
  resolved: ResolvedEvidenceRequest[],
  opts: {
    siteDomain: string;
    maxLiveFetches?: number;
    round?: number;
    beforeFetch?: () => void | Promise<void>;
    onBytes?: (bytes: number) => void;
    /** Remaining aggregate byte allowance, read before each fetch. */
    remainingBytes?: () => number;
    deadlineAt?: number;
    transport?: PublicDocumentTransport;
    resolve?: (hostname: string) => Promise<string | ResolvedAddress | ResolvedAddress[]>;
    now?: Date;
  }
): Promise<ExpandResult> {
  const pages = packet.pages.map((page) => ({ ...page, sections: page.sections.map((section) => ({ ...section })) }));
  const links: PacketLink[] = packet.links.map((link) => ({ ...link }));
  const limitations = [...packet.limitations];
  const trace = [...packet.trace];
  const requests = [...packet.requests];
  const actions: string[] = [];
  const maxFetches = Math.max(0, Math.min(opts.maxLiveFetches ?? 4, 6));
  const requestedFullText = 20_000;
  let fetches = 0;
  let retrieved = 0;
  let failed = 0;
  let progress = false;

  const pushLimitation = (line: string): void => {
    if (!limitations.includes(line)) limitations.push(line);
  };

  const site = await db.site.findUnique({ where: { id: packet.siteId }, select: { domain: true } });
  const domain = opts.siteDomain || site?.domain || "";
  const round = opts.round ?? 1;

  const upsertPage = async (url: string, requestedOffset: number | null): Promise<UpsertOutcome> => {
    const existingIndex = pages.findIndex((page) => page.url === url);
    const existing = existingIndex >= 0 ? pages[existingIndex] : null;

    if (existing && existing.text.trim() && !existing.truncated && requestedOffset == null) {
      return { page: existing, changed: false, status: "partial", detail: "page text was already supplied in full" };
    }
    if (existingIndex < 0 && pages.length >= 10) {
      const detail = `packet page capacity reached (${pages.length}); the requested page could not be added`;
      pushLimitation(`evidence request for ${url} was not supplied: ${detail}`);
      return { page: null, changed: false, status: "unavailable", detail };
    }

    const canContinue =
      Boolean(existing?.truncated) &&
      existing?.truncation !== "sectioned" &&
      existing?.truncation !== "byte_limit";
    const start = requestedOffset ?? (canContinue && existing ? (existing.offset ?? 0) + existing.inspected : 0);
    if (existing && existing.totalChars > 0 && start >= existing.totalChars) {
      return {
        page: existing,
        changed: false,
        status: "no_progress",
        detail: `no unread text remains after offset ${start} of ${existing.totalChars}`,
      };
    }

    // Stored crawl text comes first: a live fetch must not replace text the
    // crawl already holds.
    let stored: {
      contentText: string | null;
      title: string | null;
      contentHash: string | null;
      statusCode: number;
    } | null = null;
    try {
      // The newest stored copy of the page: any crawl's copy would do for a row
      // lookup, but an old crawl's text is not what the page says now.
      stored = await db.auditPage.findFirst({
        where: { url, crawl: { siteId: packet.siteId } } as never,
        orderBy: { crawl: { finishedAt: "desc" } } as never,
        select: { contentText: true, title: true, contentHash: true, statusCode: true },
      });
    } catch {
      stored = null;
    }
    if (stored?.contentText && stored.contentText.length > start) {
      const page = buildFullPage(
        {
          url,
          title: stored.title,
          contentText: stored.contentText,
          contentHash: stored.contentHash,
          statusCode: stored.statusCode,
          language: existing?.language ?? packet.context.language,
          retrieval: "stored",
          retrievalNote: null,
        },
        requestedFullText,
        { offset: start, previous: canContinue ? existing ?? undefined : undefined }
      );
      const changed = !existing || existing.text !== page.text || existing.contentHash !== page.contentHash;
      if (existingIndex >= 0) pages[existingIndex] = page;
      else pages.push(page);
      retrieved += 1;
      pushLimitation(`page text for ${url} came from stored crawl text, not a live fetch`);
      return {
        page,
        changed,
        status: page.truncated ? "partial" : "fulfilled",
        detail: page.truncated
          ? `stored text was supplied from offset ${start} and remains incomplete`
          : "stored page text supplied in full",
      };
    }

    if (fetches >= maxFetches) {
      const detail = "live-fetch limit reached";
      pushLimitation(`evidence request for ${url} was not retrieved: ${detail}`);
      return { page: existing, changed: false, status: "budget_exhausted", detail };
    }
    const remaining = opts.remainingBytes?.() ?? 2 * 1024 * 1024;
    if (remaining <= 0) {
      const detail = "byte budget exhausted";
      pushLimitation(`evidence request for ${url} was not retrieved: ${detail}`);
      return { page: existing, changed: false, status: "budget_exhausted", detail };
    }
    fetches += 1;
    let live: RetrievedPage;
    try {
      live = await retrievePage(url, domain, {
        beforeHop: () => opts.beforeFetch?.(),
        onBytes: opts.onBytes,
        deadlineAt: opts.deadlineAt,
        transport: opts.transport,
        resolve: opts.resolve,
        maxBytes: Math.min(2 * 1024 * 1024, remaining),
      });
    } catch (error) {
      rethrowDispatchLoss(error);
      failed += 1;
      const detail = error instanceof Error ? error.message.slice(0, 200) : "fetch budget exhausted";
      pushLimitation(`evidence request for ${url} was not retrieved: ${detail}`);
      return { page: existing, changed: false, status: "budget_exhausted", detail };
    }
    if (live.retrieval !== "live" && live.retrieval !== "rendered") {
      failed += 1;
      const note = live.note ?? "retrieval failed";
      pushLimitation(`evidence request for ${url} failed: ${note}`);
      if (existing) {
        existing.retrieval = "unavailable";
        existing.retrievalNote = note;
      }
      return { page: existing, changed: false, status: "unavailable", detail: note };
    }
    if (live.text.length <= start) {
      return {
        page: existing,
        changed: false,
        status: "no_progress",
        detail:
          live.truncated || live.totalChars > live.text.length
            ? `the live-text limit was reached before offset ${start}; later text could not be retrieved`
            : `no text remains after offset ${start}`,
      };
    }
    const page = buildFullPage(
      {
        url,
        title: live.title,
        contentText: live.text,
        contentHash: createHash("sha256").update(live.text).digest("hex"),
        statusCode: live.status,
        language: existing?.language ?? packet.context.language,
        retrieval: live.retrieval,
        retrievalNote: live.note,
      },
      requestedFullText,
      {
        offset: start,
        totalChars: live.totalChars,
        transportTruncated: live.truncated,
        truncationHint: live.truncation === "none" ? undefined : live.truncation,
        previous: canContinue ? existing ?? undefined : undefined,
      }
    );
    const changed = !existing || existing.text !== page.text || existing.contentHash !== page.contentHash;
    if (existingIndex >= 0) pages[existingIndex] = page;
    else pages.push(page);
    retrieved += 1;
    pushLimitation(`page text for ${url} was retrieved on request and is not stored crawl text`);
    const status: UpsertOutcome["status"] =
      page.truncated && page.truncation === "byte_limit" && !changed
        ? "unavailable"
        : page.truncated
          ? "partial"
          : "fulfilled";
    return {
      page,
      changed,
      status,
      detail:
        status === "unavailable"
          ? "transport byte limit reached; later content could not be retrieved"
          : page.truncated
            ? `text was supplied from offset ${start} and remains incomplete`
            : "page text supplied in full",
    };
  };

  for (const request of resolved) {
    if (request.type === "page_text" || request.type === "inventory_search") {
      if (!request.url) {
        failed += 1;
        requests.push({ type: request.type, target: request.target, key: request.key, status: "unavailable", detail: "no retrievable URL" });
        actions.push(`${request.type} ${request.target}: no retrievable URL`);
        continue;
      }
      const outcome = await upsertPage(request.url, request.offset);
      if (!outcome.page || !outcome.page.text.trim()) {
        failed += 1;
        requests.push({
          type: request.type,
          target: request.target,
          key: request.key,
          ...(request.offset != null ? { offset: request.offset } : {}),
          status: outcome.status === "fulfilled" || outcome.status === "partial" ? "unavailable" : outcome.status,
          detail: outcome.detail.slice(0, 500),
        });
        actions.push(`${request.type} ${request.target}: ${outcome.status}`);
        continue;
      }
      if (outcome.status === "fulfilled" || outcome.status === "partial") {
        progress = progress || outcome.changed;
      }
      requests.push({
        type: request.type,
        target: request.target,
        key: request.key,
        ...(request.offset != null ? { offset: request.offset } : {}),
        status: outcome.status,
        detail: outcome.detail.slice(0, 500),
      });
      actions.push(`${request.type} ${request.target}: ${outcome.status}`);
      continue;
    }
    if (request.type === "source_text") {
      const source = packet.sources.find((entry) => entry.id === request.target);
      if (!source) {
        failed += 1;
        requests.push({ type: "source_text", target: request.target, key: request.key, status: "unavailable", detail: "source is not in the packet" });
        actions.push(`source_text ${request.target}: not in packet`);
        continue;
      }
      pushLimitation(`source ${source.url} has only a stored excerpt; external full-text retrieval is not authorised`);
      requests.push({
        type: "source_text",
        target: request.target,
        key: request.key,
        status: "unavailable",
        detail: "only a stored excerpt exists and external full-text retrieval is not authorised",
      });
      actions.push(`source_text ${request.target}: unavailable (excerpt only)`);
      continue;
    }
    // journey_links
    let page = request.pageId ? pages.find((entry) => entry.id === request.pageId) : undefined;
    if (!page && request.url) {
      const outcome = await upsertPage(request.url, null);
      page = outcome.page ?? undefined;
    }
    if (!page) {
      failed += 1;
      requests.push({ type: "journey_links", target: request.target, key: request.key, status: "unavailable", detail: "page not in packet" });
      actions.push(`journey_links ${request.target}: page not in packet`);
      continue;
    }
    if (!page.text.trim()) {
      const outcome = await upsertPage(page.url, null);
      if (!outcome.page?.text.trim()) {
        failed += 1;
        requests.push({ type: "journey_links", target: request.target, key: request.key, status: "unavailable", detail: "page text unavailable, links unknown" });
        actions.push(`journey_links ${page.url}: page text unavailable, links unknown`);
        continue;
      }
    }
    if (fetches >= maxFetches) {
      failed += 1;
      pushLimitation(`journey links for ${page.url} were not inspected: live-fetch limit reached`);
      requests.push({ type: "journey_links", target: request.target, key: request.key, status: "budget_exhausted", detail: "live-fetch limit reached" });
      continue;
    }
    const remaining = opts.remainingBytes?.() ?? 2 * 1024 * 1024;
    if (remaining <= 0) {
      failed += 1;
      requests.push({ type: "journey_links", target: request.target, key: request.key, status: "budget_exhausted", detail: "byte budget exhausted" });
      continue;
    }
    fetches += 1;
    let live: RetrievedPage;
    try {
      live = await retrievePage(page.url, domain, {
        beforeHop: () => opts.beforeFetch?.(),
        onBytes: opts.onBytes,
        deadlineAt: opts.deadlineAt,
        transport: opts.transport,
        resolve: opts.resolve,
        maxBytes: Math.min(2 * 1024 * 1024, remaining),
      });
    } catch (error) {
      rethrowDispatchLoss(error);
      failed += 1;
      requests.push({ type: "journey_links", target: request.target, key: request.key, status: "budget_exhausted", detail: "fetch budget exhausted" });
      continue;
    }
    if (live.retrieval !== "live" && live.retrieval !== "rendered") {
      failed += 1;
      pushLimitation(`journey links for ${page.url} could not be inspected: ${live.note ?? "retrieval failed"}`);
      requests.push({ type: "journey_links", target: request.target, key: request.key, status: "unavailable", detail: live.note ?? "retrieval failed" });
      continue;
    }
    const beforeLinks = links.length;
    const found = extractInternalLinks(live.html, live.finalUrl, domain);
    for (const link of found) {
      if (links.length >= MAX_LINKS) break;
      if (links.some((entry) => entry.fromPageId === page.id && entry.toUrl === link.toUrl && entry.anchor === link.anchor)) continue;
      links.push({ fromPageId: page.id, toUrl: link.toUrl, anchor: link.anchor, observation: "observed", status: null });
    }
    const added = links.length - beforeLinks;
    pushLimitation(`journey links for ${page.url} are observed anchors only; destination status was not checked`);
    progress = progress || added > 0;
    requests.push({
      type: "journey_links",
      target: request.target,
      key: request.key,
      status: added > 0 ? "fulfilled" : "no_progress",
      detail: `${added} new internal anchors observed; ${found.length} total; destination status not checked`,
    });
    actions.push(`journey_links ${page.url}: ${added} new internal anchors observed`);
  }

  trace.push({
    round,
    action: "retrieval",
    detail: actions.join("; ").slice(0, 600) || "no request could be resolved",
    at: new Date().toISOString(),
  });

  let cappedLimitations = limitations;
  if (limitations.length > 20) {
    const overflow = limitations.slice(19);
    trace.push({
      round,
      action: "retrieval",
      detail: `additional limitations: ${overflow.join("; ").slice(0, 600)}`,
      at: new Date().toISOString(),
    });
    cappedLimitations = [...limitations.slice(0, 19), `+${overflow.length} further limitations were recorded in the trace`];
  }

  const expanded = sealPacket(
    {
      projectId: packet.projectId,
      siteId: packet.siteId,
      policyVersion: packet.policyVersion,
      candidate: packet.candidate,
      businessFacts: packet.businessFacts,
      context: packet.context,
      sources: packet.sources,
      pages,
      links,
      requests,
      trace,
      inventory: packet.inventory,
      search: packet.search,
      limitations: cappedLimitations,
    },
    opts.now ?? new Date()
  );
  packetInventoryRows.set(expanded, packetInventoryRows.get(packet) ?? []);
  return {
    packet: expanded,
    actions,
    requested: resolved.length,
    retrieved,
    failed,
    progress,
    newEvidence: progress,
    limitations: cappedLimitations,
  };
}
