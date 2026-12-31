import { EvidenceRecordKind, type PrismaClient } from "@prisma/client";
import { attributableHost, isAttributableResult, resolveRankedResult } from "@/lib/dataforseo/serp-attribution";
import { buildCompetitiveRequest, competitiveLocale, competitiveScope, type CompetitiveRequest } from "@/lib/dataforseo/competitive-requests";
import { parseCompetitiveResponse } from "@/lib/dataforseo/competitive-response";
import { measurementSources, type Source } from "./competitive-sources";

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
  /** Read-only snapshots taken before the dedicated measurement migration. */
  legacyEvidenceKinds?: boolean;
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
  competitiveSnapshots: CompetitiveSnapshot[];
  coverage: {
    organic: "observed" | "unknown";
    localPack: "observed" | "unknown";
    aiAnswers: "observed" | "unknown";
    dedicatedMaps: "observed" | "unknown";
    competitiveLabs: "observed" | "unknown";
    excluded: {
      unsuccessfulProvider: number;
      queryConflict: number;
      localeConflict: number;
      competitiveSnapshotConflict: number;
    };
    notes: string[];
  };
};

export type CompetitiveSnapshot = {
  evidenceId: string;
  rawResponseId: string | null;
  sourceEvidenceIds: string[];
  pointId: string | null;
  scope: string;
  requestKind: CompetitiveRequest["kind"];
  requestJson: string;
  request: CompetitiveRequest;
  observedAt: string;
  availableAt: string;
  supersededById: string | null;
  providerDatetime: string | null;
  requestedAt: string;
  respondedAt: string;
  status: "ok" | "empty";
  depth: number | null;
  totalCount: number | null;
  omissions: {
    returnedItems: number;
    unparseableEntries: number;
    notReturnedCount: number | null;
    offset: number;
  };
  mapsItems: Array<{ itemIndex: number; sourceEvidenceIds: string[]; item: unknown }>;
  rankedKeywordItems: Array<{ itemIndex: number; sourceEvidenceIds: string[]; item: unknown }>;
  relevantPageItems: Array<{ itemIndex: number; sourceEvidenceIds: string[]; item: unknown }>;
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

function availableAt(row: EvidenceRow): Date {
  return new Date(Math.max(+row.createdAt, +(row.rawResponse?.createdAt ?? 0), +(row.rawResponse?.deliveredAt ?? 0)));
}

function validRequest(value: unknown): CompetitiveRequest | null {
  const candidate = record(value);
  if (!candidate || !["maps", "ranked_keywords", "relevant_pages"].includes(String(candidate.kind))) return null;
  try {
    const request = candidate as unknown as CompetitiveRequest;
    buildCompetitiveRequest(request);
    return request;
  } catch {
    return null;
  }
}

function competitiveSnapshot(row: EvidenceRow, supersededById: string | null): CompetitiveSnapshot | null {
  const dimensions = record(row.dimensions);
  const raw = row.rawResponse;
  const requestJson = text(dimensions?.requestJson);
  const scope = text(dimensions?.scope);
  const requestKind = text(dimensions?.requestKind);
  if (!dimensions || !raw || !requestJson || !scope || raw.requestedAt > raw.deliveredAt) return null;
  let decoded: unknown;
  try { decoded = JSON.parse(requestJson); } catch { return null; }
  const request = validRequest(decoded);
  if (!request || request.kind !== requestKind || raw.product !== "competitive") return null;
  const built = buildCompetitiveRequest(request);
  const locale = competitiveLocale(request);
  if (raw.endpoint !== built.path || dimensions.locale !== locale || raw.locale !== locale
    || scope !== competitiveScope(request)) return null;
  const pointId = text(dimensions.pointId);
  if (request.kind === "maps" && !pointId) return null;
  const sourceEvidenceIds = strings(dimensions.sourceEvidenceIds);
  if (!Array.isArray(dimensions.sourceEvidenceIds)
    || !sourceEvidenceIds.length || sourceEvidenceIds.some((id) => !id.trim())
    || sourceEvidenceIds.length !== dimensions.sourceEvidenceIds.length) return null;
  const response = parseCompetitiveResponse(request, raw.payload);
  if (response.status === "malformed" || !response.parsed) return null;
  const parsed = response.parsed;
  const totalCount = "total_count" in parsed ? parsed.total_count : parsed.se_results_count;
  const offset = request.kind === "maps" ? 0 : request.offset;
  const returnedItems = parsed.items.length + parsed.unparseableEntries;
  const entries = parsed.items.map((item, index) => ({
    itemIndex: parsed.itemIndices[index], sourceEvidenceIds, item,
  }));
  return {
    evidenceId: row.id,
    rawResponseId: row.rawResponseId,
    sourceEvidenceIds,
    pointId,
    scope,
    requestKind: request.kind,
    requestJson,
    request,
    observedAt: row.observedAt.toISOString(),
    availableAt: availableAt(row).toISOString(),
    supersededById,
    providerDatetime: "datetime" in parsed ? parsed.datetime : null,
    requestedAt: raw.requestedAt.toISOString(),
    respondedAt: raw.deliveredAt.toISOString(),
    status: response.status,
    depth: request.kind === "maps"
      ? Number(built.task.depth)
      : Number(built.task.limit),
    totalCount,
    omissions: {
      returnedItems,
      unparseableEntries: parsed.unparseableEntries,
      notReturnedCount: totalCount === null ? null : Math.max(0, totalCount - offset - returnedItems),
      offset,
    },
    mapsItems: request.kind === "maps" ? entries : [],
    rankedKeywordItems: request.kind === "ranked_keywords" ? entries : [],
    relevantPageItems: request.kind === "relevant_pages" ? entries : [],
  };
}

/** Resolve from original observations outwards, before applying analyst filters.
 * A Labs page can itself lead to a later query. Cycles and missing parents never
 * become sources, even when an investigator cites a second, valid reference. */
type VisibleSource = Pick<EvidenceRow, "kind" | "observedAt"> & { available: Date };

function attributableSnapshots(
  observations: Omit<CompetitiveObservationResult, "coverage">,
  visible: Map<string, VisibleSource>,
): CompetitiveSnapshot[] {
  const snapshots = observations.competitiveSnapshots;
  if (!snapshots.length) return [];
  const cited = new Set(snapshots.flatMap((snapshot) => snapshot.sourceEvidenceIds));
  const index = new Map<string, Source[]>();
  function addSources(rows: Source[]) {
    for (const row of rows) {
      if (!cited.has(row.evidenceId)) continue;
      const entries = index.get(row.evidenceId) ?? [];
      entries.push(row);
      index.set(row.evidenceId, entries);
    }
  }
  addSources(measurementSources({ ...observations, competitiveSnapshots: [] }));
  const accepted = new Set<string>();
  let pending = snapshots;
  while (pending.length) {
    const deferred: CompetitiveSnapshot[] = [];
    for (const snapshot of pending) {
      const { request, sourceEvidenceIds, requestedAt } = snapshot;
      if (!sourceEvidenceIds.every((id) => index.has(id))) {
        deferred.push(snapshot);
        continue;
      }
      const at = Date.parse(requestedAt);
      if (!sourceEvidenceIds.every((id) => {
        const source = visible.get(id);
        return source && +source.observedAt <= at && +source.available <= at;
      })) continue;
      if (!sourceEvidenceIds.some((id) => index.get(id)?.some((row) => request.kind === "maps"
        ? row.queries.includes(request.keyword) : row.targets.includes(request.target)))) continue;
      accepted.add(snapshot.evidenceId);
      if (cited.has(snapshot.evidenceId)) {
        addSources(measurementSources({ organic: [], localPack: [], aiAnswers: [], competitiveSnapshots: [snapshot] }));
      }
    }
    if (deferred.length === pending.length) break;
    pending = deferred;
  }
  return snapshots.filter((snapshot) => accepted.has(snapshot.evidenceId));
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
    where: { id: input.siteId, projectId: input.projectId, retiredAt: null, project: { retiredAt: null } },
    select: { id: true, projectId: true },
  });
  if (!site || site.id !== input.siteId || site.projectId !== input.projectId) {
    throw new Error("siteId does not belong to projectId");
  }

  const pageSize = input.pageSize ?? 200;
  if (!Number.isInteger(pageSize) || pageSize < 1) throw new Error("pageSize must be a positive integer");
  async function* evidence() {
  for (let skip = 0; ; skip += pageSize) {
    const page = await db.evidenceRecord.findMany({
      where: {
        projectId: input.projectId,
        siteId: input.siteId,
        site: { projectId: input.projectId, retiredAt: null },
        project: { retiredAt: null },
        kind: { in: Object.values(EvidenceRecordKind).filter(kind =>
          kind === "serp_snapshot" || kind === "ai_visibility_observation" ||
          (!input.legacyEvidenceKinds && String(kind) === "competitive_snapshot")) },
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
    for (const row of page) {
      if (inScope(row, input.projectId, input.siteId, input.cutoff)) yield row;
    }
    if (page.length < pageSize) break;
  }
  }

  // Keep lineage across pages without pinning all raw provider payloads.
  const visible = new Map<string, VisibleSource>();
  const supersededByAtCutoff = (row: EvidenceRow) => row.supersededById ?? null;

  const organic: CompetitiveOrganicResult[] = [];
  const localPack: CompetitiveObservationResult["localPack"] = [];
  const aiAnswers: CompetitiveAiAnswer[] = [];
  const candidates: CompetitiveSnapshot[] = [];
  const seenAi = new Set<string>();
  const exclusions = {
    unsuccessfulProvider: 0,
    queryConflict: 0,
    localeConflict: 0,
    competitiveSnapshotConflict: 0,
  };
  let organicObserved = false;
  let localPackObserved = false;
  let aiAnswersObserved = false;
  const queryFilter = input.query === undefined ? null : normalizedQuery(input.query);
  const domainFilter = input.domain === undefined ? null : normalizedHost(input.domain);
  const urlFilter = input.url === undefined ? null : exactPage(input.url);
  const localeFilter = input.locale;
  const deviceFilter = input.device;

  const matchesContext = ({ query, locale, device }: { query: string; locale: string | null; device: string | null }) =>
    (queryFilter === null || normalizedQuery(query) === queryFilter) &&
    (localeFilter === undefined || locale === localeFilter) &&
    (deviceFilter === undefined || device === deviceFilter);
  const matchesPage = (domain: string | null, url: string | null) =>
    (domainFilter === null || domain === domainFilter) && (urlFilter === null || url === urlFilter);

  for await (const row of evidence()) {
    visible.set(row.id, { kind: row.kind, observedAt: row.observedAt, available: availableAt(row) });
    if (!row.rawResponse || row.rawResponse.id !== row.rawResponseId
      || row.rawResponse.status !== "succeeded" || row.rawResponse.provider !== "dataforseo") {
      exclusions.unsuccessfulProvider += 1;
      continue;
    }
    const dimensions = record(row.dimensions) ?? {};
    if (row.kind === "competitive_snapshot") {
      const snapshot = competitiveSnapshot(row, supersededByAtCutoff(row));
      if (snapshot) candidates.push(snapshot);
      else exclusions.competitiveSnapshotConflict++;
      continue;
    }
    if (row.kind !== "serp_snapshot" && row.kind !== "ai_visibility_observation") continue;
    const query = queryOf(dimensions, row.kind);
    const payload = payloadRecord(row);
    const serpPayload = row.kind === "serp_snapshot" ? record(payload?.result) ?? payload : null;
    const payloadQuery = text(row.kind === "serp_snapshot" ? serpPayload?.query : payload?.question);
    if (payloadQuery && query && normalizedQuery(payloadQuery) !== normalizedQuery(query)) {
      exclusions.queryConflict += 1;
      continue;
    }
    if (!query) continue;
    const dimensionLocale = text(dimensions.locale);
    const providerLocale = row.rawResponse.locale;
    if (dimensionLocale && providerLocale && dimensionLocale !== providerLocale) {
      exclusions.localeConflict += 1;
      continue;
    }
    const locale = dimensionLocale ?? providerLocale ?? null;
    const device = text(dimensions.device);
    const selected = matchesContext({ query, locale, device });
    const availability = availableAt(row).toISOString();

    if (row.kind === "ai_visibility_observation") {
      if (row.rawResponse.product !== "ai_visibility") {
        exclusions.unsuccessfulProvider += 1;
        continue;
      }
      if (selected) aiAnswersObserved = true;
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
        observedAt: row.observedAt.toISOString(), availableAt: availability,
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
    if (selected && Array.isArray(serp?.organic)) organicObserved = true;
    if (selected && Array.isArray(serp?.localPack)) localPackObserved = true;
    const organicItems = Array.isArray(serp?.organic) ? serp.organic : [];
    for (const rawItem of organicItems) {
      const item = record(rawItem);
      if (!item) continue;
      const sourceUrl = text(item.url);
      const breadcrumb = text(item.breadcrumb);
      const resolved = resolveRankedResult({ url: sourceUrl, domain: text(item.domain), breadcrumb });
      if (!resolved) continue;
      const directUrl = sourceUrl && isAttributableResult(sourceUrl) && attributableHost(sourceUrl) === resolved.domain
        ? sourceUrl : null;
      const breadcrumbHasTruncation = Boolean(breadcrumb?.split("›").some((part) => part.includes("...") || part.includes("…")));
      const breadcrumbUrl = !directUrl && breadcrumb && breadcrumb.includes("›") && !breadcrumbHasTruncation
        ? resolved.url : null;
      const url = directUrl ?? breadcrumbUrl;
      organic.push({
        evidenceId: row.id, rawResponseId: row.rawResponseId,
        observedAt: row.observedAt.toISOString(), availableAt: availability,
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
      localPack.push({
        evidenceId: row.id, rawResponseId: row.rawResponseId,
        observedAt: row.observedAt.toISOString(), availableAt: availability,
        query, locale, device, title: text(item.title) ?? "", domain: host, url,
        rating: number(item.rating), rank: number(item.rank), rankAbsolute: number(item.rankAbsolute),
        reviewCount: number(item.reviewCount), placeId: text(item.placeId),
        supersededById: supersededByAtCutoff(row),
      });
    }

    const overviewItems = Array.isArray(serp?.aiOverviews) ? serp.aiOverviews : [];
    if (selected && Array.isArray(serp?.aiOverviews)) aiAnswersObserved = true;
    for (const rawOverview of overviewItems) {
      const overview = record(rawOverview);
      if (!overview) continue;
      const answerText = text(overview.text);
      const citedLinks = [...new Set(strings(overview.citations))];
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
        observedAt: row.observedAt.toISOString(), availableAt: availability,
        query, searchedKeyword, locale, device, text: answerText, citedLinks,
        mentions: [], brandPresent: null, supersededById: supersededByAtCutoff(row),
      });
    }
  }

  // A successor can be on a later page. Never disclose a future or foreign ID.
  for (const group of [organic, localPack, aiAnswers, candidates]) {
    for (const item of group) {
      if (item.supersededById && visible.get(item.supersededById)?.kind !== visible.get(item.evidenceId)?.kind) {
        item.supersededById = null;
      }
    }
  }
  const verified = attributableSnapshots({ organic, localPack, aiAnswers, competitiveSnapshots: candidates }, visible);
  exclusions.competitiveSnapshotConflict += candidates.length - verified.length;
  const competitiveSnapshots: CompetitiveSnapshot[] = [];
  for (const snapshot of verified) {
    const { request } = snapshot;
    const locale = competitiveLocale(request);
    if (localeFilter !== undefined && locale !== localeFilter) continue;
    if (request.kind === "maps") {
      if (!matchesContext({ query: request.keyword, locale, device: request.device })) continue;
    } else if (deviceFilter !== undefined || (queryFilter !== null && request.kind === "relevant_pages")) {
      continue;
    }
    const matchesItem = ({ item }: { item: unknown }) => {
      const fields = record(item);
      const keyword = text(fields?.keyword);
      if (request.kind === "ranked_keywords" && queryFilter !== null &&
        (!keyword || normalizedQuery(keyword) !== queryFilter)) return false;
      const url = text(fields?.url) ?? text(fields?.page_address);
      const domain = attributableHost(url) || text(fields?.domain) || (request.kind === "maps" ? null : request.target);
      return matchesPage(domain ? normalizedHost(domain) : null, url);
    };
    const mapsItems = snapshot.mapsItems.filter(matchesItem);
    const rankedKeywordItems = snapshot.rankedKeywordItems.filter(matchesItem);
    const relevantPageItems = snapshot.relevantPageItems.filter(matchesItem);
    if (!mapsItems.length && !rankedKeywordItems.length && !relevantPageItems.length) {
      // Keep measured empty responses only when their request itself matches.
      if (request.kind === "maps" ? domainFilter !== null || urlFilter !== null
        : queryFilter !== null || !matchesPage(normalizedHost(request.target), request.target)) continue;
    }
    competitiveSnapshots.push({ ...snapshot, mapsItems, rankedKeywordItems, relevantPageItems });
  }

  const notes = [
    "No matching stored row means coverage is unknown, not a measured absence.",
    "Observed means a stored response was available; no matching rank does not prove absence outside that response's returned depth.",
    "Local packs and dedicated Maps measurements have separate coverage. Compare Maps only at matching points, queries and devices.",
    "Labs traffic and demand are provider estimates. Snapshot counts describe the original response before filters.",
    "AI answer citations and explicit mention fields are separate; cited URLs are never interpreted as mentions.",
    "Superseded observations remain in results as historical conflicting measurements.",
    "Evidence/provider query and locale conflicts are excluded; see exclusion counts.",
  ];
  return {
    organic: organic.filter((item) => matchesContext(item) && matchesPage(item.domain, item.url)),
    localPack: localPack.filter((item) => matchesContext(item) && matchesPage(item.domain, item.url)),
    aiAnswers: aiAnswers.filter((item) => matchesContext(item) && (
      (domainFilter === null && urlFilter === null) || item.citedLinks.some((link) => matchesPage(attributableHost(link), link))
    )),
    competitiveSnapshots,
    coverage: {
      organic: organicObserved ? "observed" : "unknown",
      localPack: localPackObserved ? "observed" : "unknown",
      aiAnswers: aiAnswersObserved ? "observed" : "unknown",
      dedicatedMaps: competitiveSnapshots.some((s) => s.requestKind === "maps") ? "observed" : "unknown",
      competitiveLabs: competitiveSnapshots.some((s) => s.requestKind !== "maps") ? "observed" : "unknown",
      excluded: exclusions,
      notes,
    },
  };
}
