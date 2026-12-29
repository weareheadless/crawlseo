import type { PrismaClient } from "@prisma/client";
import { attributableHost, isAttributableResult, resolveRankedResult } from "@/lib/dataforseo/serp-attribution";

type JsonRecord = Record<string, unknown>;
type EvidenceRow = {
  id: string;
  projectId: string;
  siteId: string | null;
  kind: string;
  observedAt: Date;
  createdAt: Date;
  rawResponseId: string | null;
  dimensions: unknown;
  metrics: unknown;
  supersededById: string | null;
  rawResponse: null | {
    id: string;
    provider: string;
    product: string;
    endpoint: string;
    locale: string | null;
    requestedAt: Date;
    deliveredAt: Date;
    status: string;
    payload: unknown;
  };
};

export type CompetitiveObservationInput = {
  projectId: string;
  siteId: string;
  cutoff: Date;
  query?: string;
  domain?: string;
  url?: string;
  locale?: string;
  device?: string;
  /** Transport page size only. All pages are read; this is never a result cap. */
  pageSize?: number;
};

export type CompetitiveOrganicResult = {
  evidenceId: string;
  rawResponseId: string | null;
  observedAt: string;
  availableAt: string;
  query: string;
  locale: string | null;
  device: string | null;
  domain: string;
  url: string | null;
  rank: number | null;
  rankAbsolute: number | null;
  title: string;
  attribution: "exact_url" | "truncated_breadcrumb" | "domain_only";
  supersededById: string | null;
};

export type CompetitiveAiAnswer = {
  evidenceId: string;
  rawResponseId: string | null;
  observedAt: string;
  availableAt: string;
  query: string;
  locale: string | null;
  device: string | null;
  text: string | null;
  citedLinks: string[];
  mentions: string[];
  brandPresent: boolean | null;
  supersededById: string | null;
};

export type CompetitiveObservationResult = {
  organic: CompetitiveOrganicResult[];
  localPack: Array<{
    evidenceId: string;
    rawResponseId: string | null;
    observedAt: string;
    availableAt: string;
    query: string;
    locale: string | null;
    device: string | null;
    title: string;
    url: string;
    rating: number | null;
    rank: number | null;
    rankAbsolute: number | null;
    reviewCount: number | null;
    placeId: string | null;
    supersededById: string | null;
  }>;
  aiAnswers: CompetitiveAiAnswer[];
  coverage: {
    organic: "observed" | "unknown";
    localPack: "observed" | "unknown";
    aiAnswers: "observed" | "unknown";
    dedicatedMaps: "unavailable";
    notes: string[];
  };
};

type CompetitiveDb = Pick<PrismaClient, "site" | "evidenceRecord">;

function record(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function number(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function normalizedQuery(value: string): string {
  return value.normalize("NFKC").trim().toLocaleLowerCase().replace(/\s+/g, " ");
}

function normalizedHost(value: string): string {
  const raw = value.trim().toLowerCase();
  try { return new URL(raw.includes("://") ? raw : `https://${raw}`).hostname.replace(/^www\./, ""); }
  catch { return raw.replace(/^www\./, "").replace(/\/.*$/, ""); }
}

function exactPage(value: string): string {
  return value.trim();
}

function inScope(row: EvidenceRow, projectId: string, siteId: string, cutoff: Date): boolean {
  return row.projectId === projectId && row.siteId === siteId &&
    row.observedAt <= cutoff && row.createdAt <= cutoff &&
    (!row.rawResponse || row.rawResponse.deliveredAt <= cutoff);
}

function queryOf(dimensions: JsonRecord, kind: string): string | null {
  return text(kind === "ai_visibility_observation" ? dimensions.question : dimensions.query);
}

function payloadRecord(row: EvidenceRow): JsonRecord | null {
  return record(row.rawResponse?.payload);
}

/**
 * Read stored monthly SERP and AI answer evidence for exactly one validated site.
 * Historical superseded rows are retained; availability is bounded by evidence
 * creation and provider delivery, independently of the observation timestamp.
 */
export async function lookupCompetitiveObservations(
  db: CompetitiveDb,
  input: CompetitiveObservationInput,
): Promise<CompetitiveObservationResult> {
  if (!input.projectId.trim() || !input.siteId.trim()) throw new Error("projectId and siteId are required");
  if (!(input.cutoff instanceof Date) || !Number.isFinite(input.cutoff.getTime())) throw new Error("cutoff must be a valid Date");
  const site = await db.site.findFirst({
    where: { id: input.siteId, projectId: input.projectId },
    select: { id: true, projectId: true },
  });
  if (!site || site.id !== input.siteId || site.projectId !== input.projectId) {
    throw new Error("siteId does not belong to projectId");
  }

  const pageSize = input.pageSize ?? 200;
  if (!Number.isInteger(pageSize) || pageSize < 1) throw new Error("pageSize must be a positive integer");
  const rows: EvidenceRow[] = [];
  for (let skip = 0; ; skip += pageSize) {
    const page = await db.evidenceRecord.findMany({
      where: {
        projectId: input.projectId,
        siteId: input.siteId,
        kind: { in: ["serp_snapshot", "ai_visibility_observation"] },
        observedAt: { lte: input.cutoff },
        createdAt: { lte: input.cutoff },
        OR: [
          { rawResponseId: null },
          { rawResponse: { is: { deliveredAt: { lte: input.cutoff } } } },
        ],
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      skip,
      take: pageSize,
      include: { rawResponse: true },
    }) as EvidenceRow[];
    rows.push(...page);
    if (page.length < pageSize) break;
  }

  const organic: CompetitiveOrganicResult[] = [];
  const localPack: CompetitiveObservationResult["localPack"] = [];
  const aiAnswers: CompetitiveAiAnswer[] = [];
  let organicObserved = false;
  let localPackObserved = false;
  let aiAnswersObserved = false;
  const queryFilter = input.query === undefined ? null : normalizedQuery(input.query);
  const domainFilter = input.domain === undefined ? null : normalizedHost(input.domain);
  const urlFilter = input.url === undefined ? null : exactPage(input.url);
  const localeFilter = input.locale;
  const deviceFilter = input.device;

  for (const row of rows) {
    if (!inScope(row, input.projectId, input.siteId, input.cutoff)) continue;
    const dimensions = record(row.dimensions) ?? {};
    const query = queryOf(dimensions, row.kind);
    if (!query || (queryFilter !== null && normalizedQuery(query) !== queryFilter)) continue;
    const locale = text(dimensions.locale) ?? row.rawResponse?.locale ?? null;
    const device = text(dimensions.device);
    if (localeFilter !== undefined && locale !== localeFilter) continue;
    if (deviceFilter !== undefined && device !== deviceFilter) continue;
    const availableAt = row.rawResponse?.deliveredAt ?? row.createdAt;

    if (row.kind === "ai_visibility_observation") {
      aiAnswersObserved = true;
      const payload = payloadRecord(row) ?? {};
      const answerText = text(payload.answerText) ?? text(payload.text);
      const citedLinks = [...new Set([
        ...strings(payload.citations),
        ...strings(payload.citedSources),
        ...strings(payload.citedUrls),
      ])];
      const mentions = [...new Set([
        ...strings(payload.mentionedBrands),
        ...strings(payload.mentions),
        ...strings(dimensions.mentionedBrands),
      ])];
      const brandPresent = typeof payload.brandPresent === "boolean"
        ? payload.brandPresent
        : typeof dimensions.brandPresent === "boolean" ? dimensions.brandPresent : null;
      if (domainFilter !== null || urlFilter !== null) {
        const matchesCitation = citedLinks.some((link) => {
          if (urlFilter !== null && link === urlFilter) return true;
          return domainFilter !== null && attributableHost(link) === domainFilter;
        });
        if (!matchesCitation) continue;
      }
      aiAnswers.push({
        evidenceId: row.id, rawResponseId: row.rawResponseId,
        observedAt: row.observedAt.toISOString(), availableAt: availableAt.toISOString(),
        query, locale, device, text: answerText, citedLinks, mentions, brandPresent,
        supersededById: row.supersededById,
      });
      continue;
    }

    const payload = payloadRecord(row);
    const serp = record(payload?.result) ?? payload;
    if (Array.isArray(serp?.organic)) organicObserved = true;
    if (Array.isArray(serp?.localPack)) localPackObserved = true;
    const organicItems = Array.isArray(serp?.organic) ? serp.organic : [];
    for (const rawItem of organicItems) {
      const item = record(rawItem);
      if (!item) continue;
      const sourceUrl = text(item.url);
      const breadcrumb = text(item.breadcrumb);
      const resolved = resolveRankedResult({ url: sourceUrl, domain: text(item.domain), breadcrumb });
      if (!resolved || (domainFilter !== null && resolved.domain !== domainFilter)) continue;
      const directUrl = sourceUrl && isAttributableResult(sourceUrl) && attributableHost(sourceUrl) === resolved.domain
        ? sourceUrl : null;
      const breadcrumbHasTruncation = Boolean(breadcrumb?.split("›").some((part) => part.includes("...") || part.includes("…")));
      const breadcrumbUrl = !directUrl && breadcrumb && breadcrumb.includes("›") && !breadcrumbHasTruncation
        ? resolved.url : null;
      const url = directUrl ?? breadcrumbUrl;
      if (urlFilter !== null && url !== urlFilter) continue;
      organic.push({
        evidenceId: row.id, rawResponseId: row.rawResponseId,
        observedAt: row.observedAt.toISOString(), availableAt: availableAt.toISOString(),
        query, locale, device, domain: resolved.domain, url,
        rank: number(item.rank), rankAbsolute: number(item.rankAbsolute),
        title: text(item.title) ?? "",
        attribution: directUrl || breadcrumbUrl ? "exact_url"
          : breadcrumbHasTruncation ? "truncated_breadcrumb" : "domain_only",
        supersededById: row.supersededById,
      });
    }

    const localItems = Array.isArray(serp?.localPack) ? serp.localPack : [];
    for (const rawItem of localItems) {
      const item = record(rawItem);
      if (!item) continue;
      const url = text(item.url);
      if (!url) continue;
      const host = normalizedHost(url);
      if ((domainFilter !== null && host !== domainFilter) || (urlFilter !== null && url !== urlFilter)) continue;
      localPack.push({
        evidenceId: row.id, rawResponseId: row.rawResponseId,
        observedAt: row.observedAt.toISOString(), availableAt: availableAt.toISOString(),
        query, locale, device, title: text(item.title) ?? "", url,
        rating: number(item.rating), rank: number(item.rank), rankAbsolute: number(item.rankAbsolute),
        reviewCount: number(item.reviewCount), placeId: text(item.placeId),
        supersededById: row.supersededById,
      });
    }
  }

  const notes = [
    "No matching stored row means coverage is unknown, not a measured absence.",
    "Observed means a stored response was available; no matching rank does not prove absence outside that response's returned depth.",
    "Local-pack evidence is not dedicated Google Maps coverage; Maps is unavailable in this lookup.",
    "AI answer citations and explicit mention fields are separate; cited URLs are never interpreted as mentions.",
    "Superseded observations remain in results as historical conflicting measurements.",
  ];
  return {
    organic,
    localPack,
    aiAnswers,
    coverage: {
      organic: organicObserved ? "observed" : "unknown",
      localPack: localPackObserved ? "observed" : "unknown",
      aiAnswers: aiAnswersObserved ? "observed" : "unknown",
      dedicatedMaps: "unavailable",
      notes,
    },
  };
}
