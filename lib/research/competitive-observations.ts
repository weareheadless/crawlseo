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
    createdAt: Date;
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
  attribution: "exact_url" | "breadcrumb_path" | "truncated_breadcrumb" | "domain_only";
  supersededById: string | null;
};

export type CompetitiveAiAnswer = {
  evidenceId: string;
  rawResponseId: string | null;
  source: string;
  surface: string;
  observedAt: string;
  availableAt: string;
  query: string;
  searchedKeyword: string | null;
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
    domain: string | null;
    url: string | null;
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
    excluded: {
      unsuccessfulProvider: number;
      queryConflict: number;
      localeConflict: number;
    };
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
    (!row.rawResponse || (row.rawResponse.deliveredAt <= cutoff && row.rawResponse.createdAt <= cutoff));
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
          { rawResponse: { is: { deliveredAt: { lte: input.cutoff }, createdAt: { lte: input.cutoff } } } },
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

  const candidateSuccessors = [...new Set(rows.flatMap((row) => row.supersededById ? [row.supersededById] : []))];
  const visibleSuccessors = new Set<string>();
  for (let offset = 0; offset < candidateSuccessors.length; offset += pageSize) {
    const ids = candidateSuccessors.slice(offset, offset + pageSize);
    const successors = await db.evidenceRecord.findMany({
      where: {
        id: { in: ids },
        projectId: input.projectId,
        siteId: input.siteId,
        observedAt: { lte: input.cutoff },
        createdAt: { lte: input.cutoff },
        OR: [
          { rawResponseId: null },
          { rawResponse: { is: { deliveredAt: { lte: input.cutoff }, createdAt: { lte: input.cutoff } } } },
        ],
      },
      select: { id: true },
    }) as Array<{ id: string }>;
    for (const successor of successors) visibleSuccessors.add(successor.id);
  }
  const supersededByAtCutoff = (row: EvidenceRow) =>
    row.supersededById && visibleSuccessors.has(row.supersededById) ? row.supersededById : null;

  const organic: CompetitiveOrganicResult[] = [];
  const localPack: CompetitiveObservationResult["localPack"] = [];
  const aiAnswers: CompetitiveAiAnswer[] = [];
  const seenAi = new Set<string>();
  const exclusions = { unsuccessfulProvider: 0, queryConflict: 0, localeConflict: 0 };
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
    if (!row.rawResponse || row.rawResponse.status !== "succeeded" || row.rawResponse.provider !== "dataforseo") {
      exclusions.unsuccessfulProvider += 1;
      continue;
    }
    const dimensions = record(row.dimensions) ?? {};
    const query = queryOf(dimensions, row.kind);
    const payload = payloadRecord(row);
    const serpPayload = row.kind === "serp_snapshot" ? record(payload?.result) ?? payload : null;
    const payloadQuery = text(row.kind === "serp_snapshot" ? serpPayload?.query : payload?.question);
    if (payloadQuery && query && normalizedQuery(payloadQuery) !== normalizedQuery(query)) {
      exclusions.queryConflict += 1;
      continue;
    }
    if (!query || (queryFilter !== null && normalizedQuery(query) !== queryFilter)) continue;
    const dimensionLocale = text(dimensions.locale);
    const providerLocale = row.rawResponse.locale;
    if (dimensionLocale && providerLocale && dimensionLocale !== providerLocale) {
      exclusions.localeConflict += 1;
      continue;
    }
    const locale = dimensionLocale ?? providerLocale ?? null;
    const device = text(dimensions.device);
    if (localeFilter !== undefined && locale !== localeFilter) continue;
    if (deviceFilter !== undefined && device !== deviceFilter) continue;
    const availableAt = new Date(Math.max(
      row.createdAt.getTime(), row.rawResponse.createdAt.getTime(), row.rawResponse.deliveredAt.getTime(),
    ));

    if (row.kind === "ai_visibility_observation") {
      if (row.rawResponse.product !== "ai_visibility") {
        exclusions.unsuccessfulProvider += 1;
        continue;
      }
      aiAnswersObserved = true;
      const answerPayload = payload ?? {};
      const answerText = text(answerPayload.answerText) ?? text(answerPayload.text);
      const citedLinks = [...new Set([
        ...strings(answerPayload.citations),
        ...strings(answerPayload.citedSources),
        ...strings(answerPayload.citedUrls),
      ])];
      const mentions = [...new Set([
        ...strings(answerPayload.mentionedBrands),
        ...strings(answerPayload.mentions),
        ...strings(dimensions.mentionedBrands),
      ])];
      const brandPresent = typeof answerPayload.brandPresent === "boolean"
        ? answerPayload.brandPresent
        : typeof dimensions.brandPresent === "boolean" ? dimensions.brandPresent : null;
      if (domainFilter !== null || urlFilter !== null) {
        const matchesCitation = citedLinks.some((link) => {
          const sameDomain = domainFilter === null || attributableHost(link) === domainFilter;
          const samePage = urlFilter === null || link === urlFilter;
          return sameDomain && samePage;
        });
        if (!matchesCitation) continue;
      }
      const surface = text(dimensions.surface) ?? "unknown";
      const source = `${row.rawResponse.provider}:${row.rawResponse.product}`;
      const searchedKeyword = text(dimensions.searchedKeyword) ?? text(answerPayload.searchedKeyword);
      const dedupeKey = JSON.stringify([
        row.rawResponseId, query, locale, device, source, surface, searchedKeyword, answerText,
        [...citedLinks].sort(), [...mentions].sort(), brandPresent,
      ]);
      if (seenAi.has(dedupeKey)) continue;
      seenAi.add(dedupeKey);
      aiAnswers.push({
        evidenceId: row.id, rawResponseId: row.rawResponseId,
        source, surface,
        observedAt: row.observedAt.toISOString(), availableAt: availableAt.toISOString(),
        query, searchedKeyword, locale, device, text: answerText, citedLinks, mentions, brandPresent,
        supersededById: supersededByAtCutoff(row),
      });
      continue;
    }

    if (row.rawResponse.product !== "serp") {
      exclusions.unsuccessfulProvider += 1;
      continue;
    }
    const serp = serpPayload;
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
        attribution: directUrl ? "exact_url" : breadcrumbUrl ? "breadcrumb_path"
          : breadcrumbHasTruncation ? "truncated_breadcrumb" : "domain_only",
        supersededById: supersededByAtCutoff(row),
      });
    }

    const localItems = Array.isArray(serp?.localPack) ? serp.localPack : [];
    for (const rawItem of localItems) {
      const item = record(rawItem);
      if (!item) continue;
      const url = text(item.url);
      const declaredDomain = text(item.domain);
      const host = declaredDomain ? normalizedHost(declaredDomain) : url ? normalizedHost(url) : null;
      if ((domainFilter !== null && host !== domainFilter) || (urlFilter !== null && url !== urlFilter)) continue;
      localPack.push({
        evidenceId: row.id, rawResponseId: row.rawResponseId,
        observedAt: row.observedAt.toISOString(), availableAt: availableAt.toISOString(),
        query, locale, device, title: text(item.title) ?? "", domain: host, url,
        rating: number(item.rating), rank: number(item.rank), rankAbsolute: number(item.rankAbsolute),
        reviewCount: number(item.reviewCount), placeId: text(item.placeId),
        supersededById: supersededByAtCutoff(row),
      });
    }

    const overviewItems = Array.isArray(serp?.aiOverviews) ? serp.aiOverviews : [];
    for (const rawOverview of overviewItems) {
      const overview = record(rawOverview);
      if (!overview) continue;
      const answerText = text(overview.text);
      const citedLinks = [...new Set(strings(overview.citations))];
      if (domainFilter !== null || urlFilter !== null) {
        const matchesCitation = citedLinks.some((link) =>
          (domainFilter === null || attributableHost(link) === domainFilter) &&
          (urlFilter === null || link === urlFilter));
        if (!matchesCitation) continue;
      }
      const source = `${row.rawResponse.provider}:${row.rawResponse.product}`;
      const surface = "google_ai_overview";
      const searchedKeyword = text(serp?.query);
      const dedupeKey = JSON.stringify([
        row.rawResponseId, query, locale, device, source, surface, searchedKeyword, answerText,
        [...citedLinks].sort(), [], null,
      ]);
      if (seenAi.has(dedupeKey)) continue;
      seenAi.add(dedupeKey);
      aiAnswers.push({
        evidenceId: row.id, rawResponseId: row.rawResponseId, source, surface,
        observedAt: row.observedAt.toISOString(), availableAt: availableAt.toISOString(),
        query, searchedKeyword, locale, device, text: answerText, citedLinks,
        mentions: [], brandPresent: null, supersededById: supersededByAtCutoff(row),
      });
    }
  }

  const notes = [
    "No matching stored row means coverage is unknown, not a measured absence.",
    "Observed means a stored response was available; no matching rank does not prove absence outside that response's returned depth.",
    "Local-pack evidence is not dedicated Google Maps coverage; Maps is unavailable in this lookup.",
    "AI answer citations and explicit mention fields are separate; cited URLs are never interpreted as mentions.",
    "Superseded observations remain in results as historical conflicting measurements.",
    "Evidence/provider query and locale conflicts are excluded; see exclusion counts.",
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
      excluded: exclusions,
      notes,
    },
  };
}
