import { createHash } from "node:crypto";

import type { PrismaClient } from "@prisma/client";

import { businessKnowledgeFieldDefinitions, writeBusinessKnowledge } from "@/lib/projects/business-knowledge";
import { hasUsableKnowledgeFields } from "@/lib/projects/business-knowledge-facts";
import { activeSiteEvidence } from "@/lib/funnel/evidence";
import { fullestStoredCopyBy } from "@/lib/crawler/stored-copy";
import { buildPageInventory } from "@/lib/research/page-inventory";
import { contentWriterConfig } from "@/lib/ai-seo/writer";
import { chatJson } from "@/lib/ai/chat";
import { requireResearchDispatch, rethrowDispatchLoss, type ResearchDispatch } from "@/lib/research/dispatch-authority";

/**
 * Business knowledge extracted from the live site.
 *
 * This was a script, run by hand for one tenant, which meant every other tenant
 * had no business knowledge until someone remembered. The funnel's why-leg reads
 * business facts, so "no knowledge document" was quietly making the analysis
 * thinner for every tenant nobody had run it for.
 *
 * It is a library function now: the tenant pipeline calls it, the CLI calls the
 * pipeline, and nothing else decides whether a site has knowledge.
 *
 * What it produces is deliberately not owner-confirmed: a working revision with
 * `ai_observation` provenance, status `assumed`, `publicationUse: internal_only`.
 * Acceptance stays the owner's call.
 */

const MAX_PAGES = 10;
const MAX_CHARS_PER_PAGE = 6_000;
const MAX_REDIRECTS = 5;

export function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

async function fetchOnSite(
  url: string,
  belongsToSite: (url: string) => boolean,
  beforeAttempt?: () => void | Promise<void>,
) {
  const signal = AbortSignal.timeout(20_000);
  for (let hop = 0; hop <= MAX_REDIRECTS && belongsToSite(url); hop++) {
    await beforeAttempt?.();
    const response = await fetch(url, {
      redirect: "manual",
      headers: { "User-Agent": "CrawlSEO business knowledge extractor (+https://crawlseo.app)" },
      signal,
    });
    if (response.ok && belongsToSite(response.url || url)) return { url: response.url || url, body: await response.text() };
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (!location || ![301, 302, 303, 307, 308].includes(response.status)) break;
    url = new URL(location, url).href;
  }
  return null;
}

async function fetchPage(
  url: string,
  belongsToSite: (url: string) => boolean,
  beforeAttempt?: () => void | Promise<void>,
) {
  try {
    const page = await fetchOnSite(url, belongsToSite, beforeAttempt);
    if (!page) return null;
    const html = page.body;
    const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() ?? "";
    const text = htmlToText(html);
    return text ? { url: page.url, text, title } : null;
  } catch (error) {
    rethrowDispatchLoss(error);
    return null;
  }
}

type Extracted = {
  contentLanguage?: string;
  businessName?: string;
  services?: string[];
  location?: string;
  serviceArea?: string[];
  differentiators?: string[];
  audienceMotivations?: string[];
  concerns?: string[];
  conversionGoals?: string[];
  voice?: string;
};

export type ExtractedKnowledge = {
  contentLanguage: string | null;
  /** The facts the model found, unvalidated and with no storage yet. */
  fields: Extracted;
  /** Which fields carried a value. */
  extracted: string[];
  pagesRead: number;
};

// Language-neutral on purpose: the prompt asks for the site's own language, so a
// French atelier and a Mexican agency get the same instruction.
const SYSTEM = `You extract business knowledge from a website for a company document.
Answer with JSON only, keys: contentLanguage (ISO 639-1 code of the pages' language),
businessName (text), services (list), location (text),
serviceArea (list), differentiators (list), audienceMotivations (list), concerns (list),
conversionGoals (list), voice (text).
Field meanings:
${businessKnowledgeFieldDefinitions([
  "businessName", "services", "location", "serviceArea", "differentiators",
  "audienceMotivations", "concerns", "conversionGoals", "voice",
])}
Rules: invent nothing. If a fact does not appear explicitly on the pages, omit the key.
Values must be short, factual, in the language of the site content, and quoted verbatim when they are a name.
Always return a JSON object. Return {} when the pages contain no extractable business fact.`;

export type ExtractionCoverage = {
  pagesRead: number;
  pagesFromCrawl: number;
  crawlPagesNotSent: number;
  fetchCandidatesNotSent: number;
  pagesFetched: number;
  pagesUnreadable: number;
  charactersNotSent: number;
};

export type ExtractBusinessKnowledgeResult = ExtractionCoverage & {
  /**
   * The language the pages are written in, which is the only source of a language
   * for a site whose profile and TLD say nothing.
   */
  contentLanguage: string | null;
  /** Fields the model returned, so a caller can see what was found before writing. */
  extracted: string[];
  /** The values themselves, so an evaluation can inspect them without writing. */
  fields: Extracted;
  /** Fields no page contains verbatim: written without an evidence URI. */
  unattributed: string[];
  /** Pages the extractor read. */
  pageUrls: string[];
  documentId: string;
  revision: number;
  state: string;
  preserved: string[];
};

type ExtractDb = PrismaClient;

/**
 * Extract business facts from pages that were already retrieved.
 *
 * Split from the storage path so an evaluation can run the real extractor against
 * a site without writing a knowledge revision, and so the product has one
 * extraction prompt rather than a second copy for tests.
 */
export async function extractBusinessKnowledgeFromPages(
  pages: Array<{ url: string; text: string; title: string }>,
  beforeAttempt?: () => void | Promise<void>,
): Promise<ExtractedKnowledge> {
  if (pages.length === 0) throw new Error("no page could be fetched");

  const config = contentWriterConfig();
  if (!config) throw new Error("No model account is configured (host LLM chain or CONTENT_LLM_API_KEY)");

  const userPrompt = pages
    .map((page, index) => `--- PAGE ${index + 1}: ${page.url}\nTITLE: ${page.title}\n${page.text}`)
    .join("\n\n");

  // A page that renders client-side yields almost no text, and the model answers
  // with nothing rather than an empty object. That is "no facts found", not a
  // failed step: the run continues and the step reports what it could not read.
  let parsed: Extracted = {};
  try {
    parsed = (await chatJson({
      config,
      system: SYSTEM,
      user: userPrompt,
      attempts: 4,
      beforeAttempt,
    })) as Extracted;
  } catch (error) {
    rethrowDispatchLoss(error);
    if (!/empty response/i.test(error instanceof Error ? error.message : "")) throw error;
  }

  const contentLanguage =
    typeof parsed.contentLanguage === "string" && /^[a-z]{2}$/i.test(parsed.contentLanguage.trim())
      ? parsed.contentLanguage.trim().toLowerCase()
      : null;

  const extracted = Object.entries(parsed)
    .filter(([key, value]) => key !== "contentLanguage" && value !== undefined && value !== null)
    .map(([key]) => key);

  return { contentLanguage, fields: parsed, extracted, pagesRead: pages.length };
}

function sectionOf(url: string): string {
  try {
    return new URL(url).pathname.replace(/^\/+/, "").split("/")[0] || "/";
  } catch {
    return "/";
  }
}

/**
 * Pages the site's own crawl already retrieved.
 *
 * The crawl stored the text, so re-fetching the same pages over HTTP was both
 * slower and the main reason extraction failed on sites behind a WAF. The sample
 * is the crawl's page-type inventory, so this reads the same pages the
 * synthesizer sees rather than a second, different selection.
 */
async function crawlExtractionPages(db: ExtractDb, scope: ReturnType<typeof activeSiteEvidence>, limit: number, belongsToSite: (url: string) => boolean) {
  const crawl = await db.crawl.findFirst({
    where: { siteId: scope.siteId, site: scope.site, status: "COMPLETED" },
    orderBy: { finishedAt: "desc" },
    select: { id: true },
  });
  if (!crawl) return { pages: [], total: 0 };
  const entries = await db.auditPage.findMany({ where: { crawlId: crawl.id }, select: { url: true, contentScore: true } });
  // Rank unique URLs first, then retrieve bodies for just the sample, including
  // any retry copies. A second copy must never take another page's slot.
  const scores = new Map<string, number>();
  for (const { url, contentScore } of entries) {
    if (belongsToSite(url)) scores.set(url, Math.max(scores.get(url) ?? 0, contentScore ?? 0));
  }
  const { sampled } = buildPageInventory(Array.from(scores, ([url, contentScore]) => ({ url, contentScore })), limit);
  if (!sampled.length) return { pages: [], total: 0 };
  const stored = await db.auditPage.findMany({
    where: { crawlId: crawl.id, url: { in: sampled }, contentText: { not: null } },
    select: { id: true, url: true, title: true, contentText: true, wordCount: true },
  });
  const copies = fullestStoredCopyBy(stored, (page) => page.url);
  const pages = sampled.flatMap((url) => {
    const page = copies.get(url);
    return page?.contentText?.trim() ? [{ url, title: page.title ?? "", text: page.contentText }] : [];
  });
  return { pages, total: scores.size };
}

async function knowledgeSource(db: ExtractDb, opts: { projectId: string; siteId: string }) {
  const scope = activeSiteEvidence(opts.projectId, opts.siteId);
  const project = await db.project.findUniqueOrThrow({
    where: { id: opts.projectId, retiredAt: null },
    select: {
      id: true,
      workspaceId: true,
      sites: {
        where: { id: opts.siteId, retiredAt: null },
        select: { id: true, domain: true },
      },
    },
  });
  const site = project.sites[0];
  if (project.sites.length !== 1 || site.id !== opts.siteId) throw new Error("Project does not own the requested active site");
  const head = await db.businessKnowledgeDocument.findUnique({
    where: { projectId: project.id },
    select: {
      logicalId: true, revision: true,
      revisions: { orderBy: { revision: "desc" }, take: 1, select: { revision: true, fields: true } },
    },
  });
  if (head && head.revisions[0]?.revision !== head.revision) throw new Error("Current document revision is missing");
  const existing = head ? head.revisions[0].fields : {};
  if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
    throw new Error("Invalid current document fields");
  }
  return { project, site, scope, head, existing };
}

type ExtractionOptions = { projectId: string; siteId: string; dryRun?: boolean; languageOnly?: boolean; dispatch?: ResearchDispatch };

/** Read the active site's own pages. Pin the document before any fetch or inference. */
export async function extractBusinessKnowledgeFromSite(db: ExtractDb, opts: ExtractionOptions) {
  if (opts.dispatch && (opts.dispatch.projectId !== opts.projectId || opts.dispatch.siteId !== opts.siteId)) {
    throw new Error("RESEARCH_RUN_DISPATCH_MISMATCH");
  }
  return extractFromSource(db, opts, await knowledgeSource(db, opts), opts.dispatch);
}

async function extractFromSource(
  db: ExtractDb,
  opts: ExtractionOptions,
  { project, site, scope, head, existing }: Awaited<ReturnType<typeof knowledgeSource>>,
  dispatch?: ResearchDispatch,
): Promise<ExtractBusinessKnowledgeResult> {

  const origin = `https://${site.domain.replace(/^https?:\/\//, "").replace(/\/$/, "")}`;
  const host = new URL(origin).host.replace(/^www\./, "");
  // A domain property may contain other sites on sibling subdomains.
  const belongsToSite = (url: string) => {
    try {
      const parsed = new URL(url);
      return !parsed.username && !parsed.password && ["https:", "http:"].includes(parsed.protocol) && parsed.host.replace(/^www\./, "") === host;
    } catch {
      return false;
    }
  };
  const beforeAttempt = dispatch ? () => requireResearchDispatch(db as never, dispatch) : undefined;
  const { pages, total } = await crawlExtractionPages(db, scope, MAX_PAGES, belongsToSite);
  const fromCrawl = pages.length;
  const crawlEvidence = fromCrawl ? [] : await db.evidenceRecord.findMany({
    where: { ...scope, kind: "gsc_page" },
    select: { dimensions: true, metrics: true },
  });
  const ranked = crawlEvidence
    .map((row) => ({
      url: (row.dimensions as { url?: string } | null)?.url ?? "",
      impressions: Number((row.metrics as Record<string, { value?: number }> | null)?.["first_party:impressions"]?.value ?? 0),
    }))
    .filter((row) => belongsToSite(row.url))
    .sort((a, b) => b.impressions - a.impressions)
    .map((row) => row.url);

  const sitemapSections: string[] = [];
  try {
    const xml = (await fetchOnSite(`${origin}/sitemap.xml`, belongsToSite, beforeAttempt))?.body ?? "";
    const locs = [...xml.matchAll(/<loc>\s*([^<]+)\s*<\/loc>/gi)].map((match) => match[1].trim());
    const seen = new Set<string>();
    for (const loc of locs) {
      if (!belongsToSite(loc)) continue;
      const path = new URL(loc).pathname.replace(/^\/+/, "");
      const section = path.split("/")[0] || "/";
      if (seen.has(section)) continue;
      seen.add(section);
      sitemapSections.push(loc);
    }
  } catch (error) {
    rethrowDispatchLoss(error);
    // No sitemap: traffic pages and the root are still enough to start.
  }
  const coveredSections = new Set(pages.map((page) => sectionOf(page.url)));
  // Without a crawl, traffic pages rank the fetch order; with one, the crawl's
  // page-type sample already leads and only uncovered sections are fetched.
  const candidates = [
    `${origin}/`,
    ...(fromCrawl === 0 ? ranked : []),
    ...sitemapSections.filter((url) => !coveredSections.has(sectionOf(url))),
  ];
  let pagesFetched = 0;
  let pagesUnreadable = 0;
  const remaining = [...new Set(candidates)].filter((url) => !pages.some((page) => page.url === url));
  let candidatesNotSent = 0;
  for (const url of remaining) {
    if (pages.some((page) => page.url === url)) continue;
    if (pages.length >= MAX_PAGES) {
      candidatesNotSent++;
      continue;
    }
    const page = await fetchPage(url, belongsToSite, beforeAttempt);
    pagesFetched += 1;
    if (!page) pagesUnreadable += 1;
    else if (!pages.some(({ url }) => url === page.url)) pages.push(page);
  }
  if (pages.length === 0) throw new Error("no page could be read: the crawl stored no text and no page could be fetched");
  let charactersNotSent = 0;
  for (const page of pages) {
    charactersNotSent += Math.max(0, page.text.length - MAX_CHARS_PER_PAGE);
    page.text = page.text.slice(0, MAX_CHARS_PER_PAGE);
  }
  const coverage: ExtractionCoverage = {
    pagesRead: pages.length,
    charactersNotSent,
    pagesFromCrawl: fromCrawl,
    crawlPagesNotSent: total - fromCrawl,
    fetchCandidatesNotSent: candidatesNotSent,
    pagesFetched,
    pagesUnreadable,
  };

  const knowledge = await extractBusinessKnowledgeFromPages(pages, beforeAttempt);
  const parsed = knowledge.fields;
  const normalise = (value: string) => value.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
  const attribute = (value: string | string[] | undefined): string | null => {
    const needles = (Array.isArray(value) ? value : [value])
      .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
      .map(normalise);
    if (needles.length === 0) return null;
    const page = pages.find((candidate) => {
      const text = normalise(candidate.text);
      return needles.every((needle) => text.includes(needle));
    });
    return page?.url ?? null;
  };
  const now = new Date().toISOString();
  const provenance = {
    kind: "ai_observation" as const,
    sourceId: "crawler-extractor",
    originSystem: "crawlseo",
    // The identifier schema forbids slashes; the full URL stays in evidenceUri.
    originRecordId: createHash("sha256").update(`${site.domain}:${now}`).digest("hex").slice(0, 32),
    originRevision: null,
    actor: { type: "model" as const, id: "crawler-extractor" },
    status: "assumed" as const,
    recordedAt: now,
    observedAt: now,
    evidenceUri: attribute(parsed.businessName) ?? attribute(parsed.location) ?? pages[0].url,
  };
  const fact = (value: string | string[] | undefined, locale?: string) => {
    if (value == null) return undefined;
    const clean = Array.isArray(value)
      ? value.map((entry) => entry.trim()).filter(Boolean)
      : value.trim();
    if (!clean.length) return undefined;
    const source = attribute(clean);
    return {
      value: clean,
      // A field is attributed only to a page that actually contains its value.
      // When no page contains it, the source is absent rather than the first page.
      provenance: source ? { ...provenance, evidenceUri: source } : { ...provenance, evidenceUri: null },
      publicationUse: "internal_only" as const,
      ...(locale ? { locale } : {}),
    };
  };

  const proposed = Object.fromEntries(
    Object.entries({
      businessName: fact(parsed.businessName),
      services: fact(parsed.services),
      location: fact(parsed.location),
      serviceArea: fact(parsed.serviceArea),
      differentiators: fact(parsed.differentiators),
      audienceMotivations: fact(parsed.audienceMotivations),
      concerns: fact(parsed.concerns),
      conversionGoals: fact(parsed.conversionGoals),
      voice: fact(parsed.voice),
    }).filter(([, value]) => value !== undefined)
  );

  const preserved = Object.keys(proposed).filter((key) => Object.hasOwn(existing, key));
  const changes = Object.fromEntries(Object.entries(proposed).filter(([key]) => !preserved.includes(key)));
  const report = {
    contentLanguage: knowledge.contentLanguage,
    extracted: Object.keys(proposed),
    preserved,
    unattributed: Object.keys(proposed).filter((key) => !proposed[key]?.provenance.evidenceUri),
    fields: parsed,
    pageUrls: pages.map((page) => page.url),
    documentId: head?.logicalId ?? "",
    revision: head?.revision ?? 0,
    ...coverage,
  };
  if (opts.dryRun || opts.languageOnly || !Object.keys(changes).length) {
    return { ...report, state: opts.dryRun ? "dry-run" : "unchanged" };
  }

  const documentId = head?.logicalId ?? `business-${project.id}`;
  const result = await writeBusinessKnowledge(
    {
      workspaceId: project.workspaceId,
      projectId: project.id,
      documentId,
      expectedRevision: head?.revision ?? 0,
      idempotencyKey: `crawler-extract:${site.id}:${now}`,
      reason: "Extracted from the live site by the crawler extractor; unverified",
      changes,
    },
    {
      credentialId: "internal-extractor",
      servicePrincipalId: "crawler-extractor",
      workspaceId: project.workspaceId,
      projectId: project.id,
      scopes: ["document:write"],
    },
    undefined,
    { client: db, siteId: site.id, domain: site.domain, dispatch },
  );

  return {
    ...report,
    documentId: result.documentId,
    revision: result.revision,
    state: result.state,
  };
}

export class BusinessKnowledgeMissingError extends Error {
  constructor(reason: string) {
    super(`BUSINESS_KNOWLEDGE_MISSING: ${reason}`);
    this.name = "BusinessKnowledgeMissingError";
  }
}

export type EnsureBusinessKnowledgeResult = {
  documentId: string;
  revision: number;
  state: "existing" | "extracted";
  extracted: string[];
  contentLanguage: string | null;
  coverage: ExtractionCoverage | null;
};

/**
 * The one gate every analysis path uses: a project either has a usable business
 * knowledge document or gets one from its own pages before anything reads it.
 *
 * It throws rather than returning empty. A research run with no business facts
 * produces findings that could have been written for any site in the market, and
 * the run report used to present that as a completed analysis.
 */
export async function ensureBusinessKnowledge(
  db: ExtractDb,
  opts: { projectId: string; siteId: string; dispatch?: ResearchDispatch }
): Promise<EnsureBusinessKnowledgeResult> {
  if (opts.dispatch) {
    if (opts.dispatch.projectId !== opts.projectId || opts.dispatch.siteId !== opts.siteId) {
      throw new Error("RESEARCH_RUN_DISPATCH_MISMATCH");
    }
    await requireResearchDispatch(db as never, opts.dispatch);
  }
  const source = await knowledgeSource(db, opts);
  const { head, existing } = source;
  if (head && hasUsableKnowledgeFields(existing)) {
    return { documentId: head.logicalId, revision: head.revision, state: "existing", extracted: [], contentLanguage: null, coverage: null };
  }

  let extracted: ExtractBusinessKnowledgeResult;
  try {
    extracted = await extractFromSource(db, opts, source, opts.dispatch);
  } catch (error) {
    rethrowDispatchLoss(error);
    throw new BusinessKnowledgeMissingError(error instanceof Error ? error.message.slice(0, 200) : "extraction failed");
  }
  if (extracted.state === "unchanged") {
    throw new BusinessKnowledgeMissingError(`no business fact could be extracted from ${extracted.pagesRead} page(s)`);
  }
  const { pagesRead, pagesFromCrawl, crawlPagesNotSent, fetchCandidatesNotSent, pagesFetched, pagesUnreadable, charactersNotSent } = extracted;
  return {
    documentId: extracted.documentId,
    revision: extracted.revision,
    state: "extracted",
    extracted: extracted.extracted.filter((key) => !extracted.preserved.includes(key)),
    contentLanguage: extracted.contentLanguage,
    coverage: { pagesRead, pagesFromCrawl, crawlPagesNotSent, fetchCandidatesNotSent, pagesFetched, pagesUnreadable, charactersNotSent },
  };
}
