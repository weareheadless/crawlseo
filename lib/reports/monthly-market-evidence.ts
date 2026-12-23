import { resolveRankedResult } from "@/lib/dataforseo/serp-attribution";

/**
 * Bounded existing market evidence for the monthly review pack.
 *
 * The pack already reads Search Console, GA4 and AEO observations. This module
 * adds the provider market observations the project has already paid for:
 * keyword metrics, organic SERP snapshots, competitor ranks and research
 * findings stored as `EvidenceRecord` rows. Nothing is fetched from a provider
 * here, and nothing is inferred beyond the stored row:
 *
 * - the query, locale, dates, evidence id and provider metric values are the
 *   stored values (rawResponse.locale supplies the locale when the older row
 *   omitted it from dimensions);
 * - a SERP's top organic competitors/URLs are read from its stored raw payload
 *   through the shared attribution helper, so google.com/goto wrapper URLs are
 *   counted as missing rather than reported as real pages;
 * - a query is linked to a mover only when its normalized text exactly equals a
 *   query already listed in that mover's `top_queries_then`/`top_queries_now`.
 *   No token overlap, stemming or synonym match is attempted.
 *
 * Selection is by relevance, not a silent cap: rows whose query matches a mover
 * come first, then newest measurements; every list bound and every dropped row
 * is reported in `truncations`, and missing fields/sources are reported in
 * `missing` and `counts`.
 */
export const MARKET_EVIDENCE_SCHEMA_VERSION = 1;

/** Bounds on selected rows; totals and drops are published beside the rows. */
export const MARKET_KEYWORD_LIMIT = 15;
export const MARKET_SERP_LIMIT = 18;
export const MARKET_COMPETITOR_LIMIT = 30;
export const MARKET_FINDING_LIMIT = 4;
export const MARKET_TOP_ORGANIC_PER_SERP = 5;
export const MARKET_TOP_DOMAINS_PER_SERP = 5;

/** Read bounds keep one project's evidence query from loading an unbounded table. */
const MARKET_KEYWORD_READ_LIMIT = 500;
const MARKET_SERP_READ_LIMIT = 200;
const MARKET_COMPETITOR_READ_LIMIT = 300;
const MARKET_FINDING_READ_LIMIT = 200;

export type MarketEvidenceTruncation = { what: string; kept: number; dropped: number | null };

export type MarketEvidenceMover = {
  path: string;
  top_queries_then: Array<{ query: string }>;
  top_queries_now: Array<{ query: string }>;
};

export type MarketEvidenceInput = {
  db: {
    evidenceRecord: { findMany: (args: unknown) => Promise<unknown> };
  };
  projectId: string;
  siteId: string;
  windowStart: Date;
  cutoff: Date;
  movers: {
    losers: MarketEvidenceMover[];
    winners: MarketEvidenceMover[];
  };
  truncations: MarketEvidenceTruncation[];
};

type EvidenceRow = {
  id?: unknown;
  kind?: unknown;
  projectId?: unknown;
  siteId?: unknown;
  observedAt?: unknown;
  producer?: unknown;
  dimensions?: unknown;
  metrics?: unknown;
  rawResponse?: { payload?: unknown; locale?: unknown } | null;
};

type MoverLink = { side: "losers" | "winners"; index: number; windows: Array<"then" | "now"> };

type OrganicResult = { position: number; url: string | null; domain: string };

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function metricNumber(metrics: Record<string, unknown>, label: string): number | null {
  return finiteNumber(asRecord(metrics[label]).value);
}

function timeOf(value: unknown): number | null {
  const date = value instanceof Date ? value : typeof value === "string" || typeof value === "number" ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return null;
  return date.getTime();
}

function dayOf(value: unknown): string | null {
  const time = timeOf(value);
  return time === null ? null : new Date(time).toISOString().slice(0, 10);
}

/** The fact-only normalization the rest of the codebase uses for exact phrase equality. */
function normalizePhrase(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

function buildMoverIndex(movers: MarketEvidenceInput["movers"]): Map<string, MoverLink[]> {
  const index = new Map<string, MoverLink[]>();
  const add = (side: "losers" | "winners", moverIndex: number, window: "then" | "now", query: unknown) => {
    if (typeof query !== "string" || query.trim() === "") return;
    const key = normalizePhrase(query);
    const list = index.get(key) ?? [];
    const existing = list.find((link) => link.side === side && link.index === moverIndex);
    if (existing) {
      if (!existing.windows.includes(window)) existing.windows.push(window);
    } else {
      list.push({ side, index: moverIndex, windows: [window] });
    }
    index.set(key, list);
  };
  for (const side of ["losers", "winners"] as const) {
    for (const [moverIndex, mover] of (Array.isArray(movers[side]) ? movers[side] : []).entries()) {
      if (!mover || typeof mover.path !== "string") continue;
      for (const query of Array.isArray(mover.top_queries_then) ? mover.top_queries_then : []) {
        add(side, moverIndex, "then", query?.query);
      }
      for (const query of Array.isArray(mover.top_queries_now) ? mover.top_queries_now : []) {
        add(side, moverIndex, "now", query?.query);
      }
    }
  }
  for (const links of index.values()) {
    for (const link of links) link.windows.sort((a, b) => a.localeCompare(b));
    links.sort((a, b) => a.side.localeCompare(b.side) || a.index - b.index);
  }
  return index;
}

function moverLinksFor(index: Map<string, MoverLink[]>, queries: Array<string | null>): MoverLink[] {
  const byKey = new Map<string, MoverLink>();
  for (const query of queries) {
    if (!query) continue;
    for (const link of index.get(normalizePhrase(query)) ?? []) {
      const key = `${link.side}|${link.index}`;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, { side: link.side, index: link.index, windows: [...link.windows] });
        continue;
      }
      for (const window of link.windows) {
        if (!existing.windows.includes(window)) existing.windows.push(window);
      }
    }
  }
  const links = [...byKey.values()];
  for (const link of links) link.windows.sort((a, b) => a.localeCompare(b));
  links.sort((a, b) => a.side.localeCompare(b.side) || a.index - b.index);
  return links;
}

function scopedRows(
  rows: unknown,
  kind: string,
  input: Pick<MarketEvidenceInput, "siteId" | "projectId" | "windowStart" | "cutoff">
): EvidenceRow[] {
  const list = Array.isArray(rows) ? (rows as EvidenceRow[]) : [];
  return list.filter((row) => {
    if (!row || typeof row !== "object") return false;
    if (row.kind !== kind) return false;
    if (row.siteId !== input.siteId) return false;
    if (row.projectId !== input.projectId) return false;
    const time = timeOf(row.observedAt);
    return time !== null && time >= input.windowStart.getTime() && time <= input.cutoff.getTime();
  });
}

function boundedRead(
  rows: unknown,
  kind: string,
  readLimit: number,
  input: Pick<MarketEvidenceInput, "siteId" | "projectId" | "windowStart" | "cutoff">,
  truncations: MarketEvidenceTruncation[]
): EvidenceRow[] {
  const all = Array.isArray(rows) ? (rows as EvidenceRow[]) : [];
  const limitHit = all.length > readLimit;
  const bounded = limitHit ? all.slice(0, readLimit) : all;
  if (limitHit) {
    truncations.push({ what: `market_evidence.${kind}.read`, kept: readLimit, dropped: null });
  }
  return scopedRows(bounded, kind, input);
}

function relevanceOrder(
  a: { at: number; links: number; volume: number | null; id: string; query: string },
  b: { at: number; links: number; volume: number | null; id: string; query: string },
  useVolume: boolean
): number {
  return (
    b.links - a.links ||
    b.at - a.at ||
    (useVolume ? (b.volume ?? -1) - (a.volume ?? -1) : 0) ||
    (a.query || "").localeCompare(b.query || "") ||
    a.id.localeCompare(b.id)
  );
}

function missingEntry(missing: Array<{ what: string; count: number; note: string }>, what: string, count: number, note: string) {
  missing.push({ what, count, note });
}

export async function buildMonthlyMarketEvidence(input: MarketEvidenceInput) {
  const { db, projectId, siteId, windowStart, cutoff, movers, truncations } = input;
  const whereBase = {
    projectId,
    siteId,
    supersededById: null,
    observedAt: { gte: windowStart, lte: cutoff },
  };

  const [keywordRaw, serpRaw, competitorRaw, findingRaw] = await Promise.all([
    db.evidenceRecord.findMany({
      where: { ...whereBase, kind: "keyword_metrics" },
      orderBy: [{ observedAt: "desc" }, { id: "asc" }],
      take: MARKET_KEYWORD_READ_LIMIT + 1,
      select: {
        id: true,
        kind: true,
        projectId: true,
        siteId: true,
        observedAt: true,
        producer: true,
        dimensions: true,
        metrics: true,
        rawResponse: { select: { locale: true } },
      },
    }),
    db.evidenceRecord.findMany({
      where: { ...whereBase, kind: "serp_snapshot" },
      orderBy: [{ observedAt: "desc" }, { id: "asc" }],
      take: MARKET_SERP_READ_LIMIT + 1,
      select: {
        id: true,
        kind: true,
        projectId: true,
        siteId: true,
        observedAt: true,
        producer: true,
        dimensions: true,
        metrics: true,
        rawResponse: { select: { payload: true, locale: true } },
      },
    }),
    db.evidenceRecord.findMany({
      where: { ...whereBase, kind: "competitor_rank" },
      orderBy: [{ observedAt: "desc" }, { id: "asc" }],
      take: MARKET_COMPETITOR_READ_LIMIT + 1,
      select: {
        id: true,
        kind: true,
        projectId: true,
        siteId: true,
        observedAt: true,
        producer: true,
        dimensions: true,
        metrics: true,
        rawResponse: { select: { locale: true } },
      },
    }),
    db.evidenceRecord.findMany({
      where: { ...whereBase, kind: "research_finding" },
      orderBy: [{ observedAt: "desc" }, { id: "asc" }],
      take: MARKET_FINDING_READ_LIMIT + 1,
      select: {
        id: true,
        kind: true,
        projectId: true,
        siteId: true,
        observedAt: true,
        producer: true,
        dimensions: true,
        metrics: true,
        rawResponse: { select: { locale: true } },
      },
    }),
  ]);

  const moverIndex = buildMoverIndex(movers);
  const missing: Array<{ what: string; count: number; note: string }> = [];

  // --- Keyword metrics ----------------------------------------------------
  const keywordRows = boundedRead(keywordRaw, "keyword_metrics", MARKET_KEYWORD_READ_LIMIT, input, truncations);
  let keywordNoQuery = 0;
  let keywordNoValues = 0;
  let keywordNoData = 0;
  let keywordNoLocale = 0;
  const keywordEntries: Array<{
    at: number;
    links: number;
    volume: number | null;
    id: string;
    query: string;
    row: Record<string, unknown>;
  }> = [];
  for (const row of keywordRows) {
    const dims = asRecord(row.dimensions);
    const metrics = asRecord(row.metrics);
    const query = stringValue(dims.query);
    if (!query) {
      keywordNoQuery += 1;
      continue;
    }
    const values = {
      volume: metricNumber(metrics, "provider:volume"),
      difficulty: metricNumber(metrics, "provider:difficulty"),
      cpc: metricNumber(metrics, "provider:cpc"),
      competition: metricNumber(metrics, "provider:competition"),
    };
    if (values.volume === null && values.difficulty === null && values.cpc === null && values.competition === null) {
      keywordNoValues += 1;
      if (dims.noData === "true" || dims.noData === true) keywordNoData += 1;
      continue;
    }
    const locale = stringValue(dims.locale) ?? stringValue(row.rawResponse?.locale);
    if (!locale) keywordNoLocale += 1;
    const links = moverLinksFor(moverIndex, [query]);
    const id = String(row.id ?? "");
    keywordEntries.push({
      at: timeOf(row.observedAt) ?? 0,
      links: links.length,
      volume: values.volume,
      id,
      query,
      row: {
        id,
        observed_at: dayOf(row.observedAt),
        query,
        locale,
        product: stringValue(dims.product),
        ...values,
        ...(links.length > 0 ? { mover_links: links } : {}),
      },
    });
  }
  keywordEntries.sort((a, b) => relevanceOrder(a, b, true));
  if (keywordEntries.length > MARKET_KEYWORD_LIMIT) {
    truncations.push({
      what: "market_evidence.keyword_metrics",
      kept: MARKET_KEYWORD_LIMIT,
      dropped: keywordEntries.length - MARKET_KEYWORD_LIMIT,
    });
  }
  const keywordMetrics = keywordEntries.slice(0, MARKET_KEYWORD_LIMIT).map((entry) => entry.row);

  // --- SERP snapshots -----------------------------------------------------
  const serpRows = boundedRead(serpRaw, "serp_snapshot", MARKET_SERP_READ_LIMIT, input, truncations);
  let serpNoQuery = 0;
  let serpNoLocale = 0;
  let serpNoPayload = 0;
  let serpOrganicTotal = 0;
  let serpOrganicAttributed = 0;
  let serpOrganicUnattributable = 0;
  const serpEntries: Array<{
    at: number;
    links: number;
    volume: number | null;
    id: string;
    query: string;
    row: Record<string, unknown>;
  }> = [];
  for (const row of serpRows) {
    const dims = asRecord(row.dimensions);
    const metrics = asRecord(row.metrics);
    const query = stringValue(dims.query);
    if (!query) {
      serpNoQuery += 1;
      continue;
    }
    const locale = stringValue(dims.locale) ?? stringValue(row.rawResponse?.locale);
    if (!locale) serpNoLocale += 1;
    const payload = asRecord(row.rawResponse?.payload);
    const organic = Array.isArray(payload.organic) ? payload.organic : [];
    if (row.rawResponse?.payload == null) serpNoPayload += 1;
    serpOrganicTotal += organic.length;
    const attributed: OrganicResult[] = [];
    let unattributed = 0;
    organic.forEach((item, index) => {
      const record = asRecord(item);
      const resolved = resolveRankedResult({
        url: stringValue(record.url),
        domain: stringValue(record.domain),
        breadcrumb: stringValue(record.breadcrumb),
      });
      if (!resolved) {
        unattributed += 1;
        return;
      }
      const position =
        finiteNumber(record.rank) ??
        finiteNumber(record.rank_absolute) ??
        finiteNumber(record.rankAbsolute) ??
        index + 1;
      attributed.push({ position, url: resolved.url, domain: resolved.domain });
    });
    attributed.sort((a, b) => a.position - b.position || a.domain.localeCompare(b.domain) || (a.url ?? "").localeCompare(b.url ?? ""));
    serpOrganicAttributed += attributed.length;
    serpOrganicUnattributable += unattributed;
    if (attributed.length > MARKET_TOP_ORGANIC_PER_SERP) {
      truncations.push({
        what: `market_evidence.serp_snapshots.top_organic:${String(row.id ?? "")}`,
        kept: MARKET_TOP_ORGANIC_PER_SERP,
        dropped: attributed.length - MARKET_TOP_ORGANIC_PER_SERP,
      });
    }
    const storedTopDomains = Array.isArray(dims.topDomains)
      ? dims.topDomains.filter((value): value is string => typeof value === "string")
      : [];
    if (storedTopDomains.length > MARKET_TOP_DOMAINS_PER_SERP) {
      truncations.push({
        what: `market_evidence.serp_snapshots.top_domains:${String(row.id ?? "")}`,
        kept: MARKET_TOP_DOMAINS_PER_SERP,
        dropped: storedTopDomains.length - MARKET_TOP_DOMAINS_PER_SERP,
      });
    }
    const links = moverLinksFor(moverIndex, [query]);
    const id = String(row.id ?? "");
    const ourPosition = metricNumber(metrics, "provider:position");
    serpEntries.push({
      at: timeOf(row.observedAt) ?? 0,
      // A row with real organic URLs outranks a row with only mover links when
      // the list is shortened: both are relevant, and the URL is scarcer.
      links: (attributed.length > 0 ? 100 : 0) + links.length,
      volume: metricNumber(metrics, "provider:organicResults"),
      id,
      query,
      row: {
        id,
        observed_at: dayOf(row.observedAt),
        query,
        locale,
        organic_results: metricNumber(metrics, "provider:organicResults"),
        ...(ourPosition !== null ? { our_position: ourPosition } : {}),
        top_organic: attributed.slice(0, MARKET_TOP_ORGANIC_PER_SERP),
        ...(storedTopDomains.length > 0
          ? { top_domains: storedTopDomains.slice(0, MARKET_TOP_DOMAINS_PER_SERP) }
          : {}),
        organic_results_attributed: attributed.length,
        organic_results_unattributable: unattributed,
        ...(links.length > 0 ? { mover_links: links } : {}),
      },
    });
  }
  serpEntries.sort((a, b) => relevanceOrder(a, b, false));
  if (serpEntries.length > MARKET_SERP_LIMIT) {
    truncations.push({
      what: "market_evidence.serp_snapshots",
      kept: MARKET_SERP_LIMIT,
      dropped: serpEntries.length - MARKET_SERP_LIMIT,
    });
  }
  const serpSnapshots = serpEntries.slice(0, MARKET_SERP_LIMIT).map((entry) => entry.row);

  // --- Competitor ranks ---------------------------------------------------
  const competitorRows = boundedRead(competitorRaw, "competitor_rank", MARKET_COMPETITOR_READ_LIMIT, input, truncations);
  let competitorNoQuery = 0;
  let competitorNoUrl = 0;
  let competitorNoLocale = 0;
  const competitorEntries: Array<{
    at: number;
    links: number;
    volume: number | null;
    id: string;
    query: string;
    row: Record<string, unknown>;
  }> = [];
  for (const row of competitorRows) {
    const dims = asRecord(row.dimensions);
    const metrics = asRecord(row.metrics);
    const query = stringValue(dims.query);
    if (!query) {
      competitorNoQuery += 1;
      continue;
    }
    const url = stringValue(dims.url);
    if (!url) competitorNoUrl += 1;
    const locale = stringValue(dims.locale) ?? stringValue(row.rawResponse?.locale);
    if (!locale) competitorNoLocale += 1;
    const domain = stringValue(dims.domain);
    const position = metricNumber(metrics, "provider:position") ?? finiteNumber(dims.rankAbsolute);
    const links = moverLinksFor(moverIndex, [query]);
    const id = String(row.id ?? "");
    competitorEntries.push({
      at: timeOf(row.observedAt) ?? 0,
      links: links.length,
      volume: null,
      id,
      query,
      row: {
        id,
        observed_at: dayOf(row.observedAt),
        query,
        locale,
        domain,
        url,
        position,
        ...(links.length > 0 ? { mover_links: links } : {}),
      },
    });
  }
  competitorEntries.sort((a, b) => relevanceOrder(a, b, false));
  if (competitorEntries.length > MARKET_COMPETITOR_LIMIT) {
    truncations.push({
      what: "market_evidence.competitor_rank",
      kept: MARKET_COMPETITOR_LIMIT,
      dropped: competitorEntries.length - MARKET_COMPETITOR_LIMIT,
    });
  }
  const competitorRank = competitorEntries.slice(0, MARKET_COMPETITOR_LIMIT).map((entry) => entry.row);

  // --- Research findings --------------------------------------------------
  const findingRows = boundedRead(findingRaw, "research_finding", MARKET_FINDING_READ_LIMIT, input, truncations);
  let findingNoQuery = 0;
  let findingNoLocale = 0;
  const findingEntries: Array<{
    at: number;
    links: number;
    volume: number | null;
    id: string;
    query: string;
    row: Record<string, unknown>;
  }> = [];
  for (const row of findingRows) {
    const dims = asRecord(row.dimensions);
    const metrics = asRecord(row.metrics);
    const query = stringValue(dims.query);
    if (!query) findingNoQuery += 1;
    const locale = stringValue(dims.locale) ?? stringValue(row.rawResponse?.locale);
    if (!locale) findingNoLocale += 1;
    const demandQueries = Array.isArray(dims.demandQueries)
      ? dims.demandQueries.filter((value): value is string => typeof value === "string" && value.trim() !== "")
      : [];
    const links = moverLinksFor(moverIndex, [query, ...demandQueries]);
    const id = String(row.id ?? "");
    findingEntries.push({
      at: timeOf(row.observedAt) ?? 0,
      links: links.length,
      volume: null,
      id,
      query: query ?? "",
      row: {
        id,
        observed_at: dayOf(row.observedAt),
        query,
        locale,
        finding_type: stringValue(dims.findingType) ?? stringValue(dims.type),
        theme: stringValue(dims.theme) ?? stringValue(dims.title),
        urgency: stringValue(dims.urgency),
        sentiment: stringValue(dims.sentiment),
        confidence: metricNumber(metrics, "first_party:confidence"),
        verification: stringValue(dims.verification),
        coverage_state: stringValue(dims.coverageState),
        coverage_page: stringValue(dims.coveragePage),
        ...(links.length > 0 ? { mover_links: links } : {}),
      },
    });
  }
  findingEntries.sort((a, b) => relevanceOrder(a, b, false));
  if (findingEntries.length > MARKET_FINDING_LIMIT) {
    truncations.push({
      what: "market_evidence.research_findings",
      kept: MARKET_FINDING_LIMIT,
      dropped: findingEntries.length - MARKET_FINDING_LIMIT,
    });
  }
  const researchFindings = findingEntries.slice(0, MARKET_FINDING_LIMIT).map((entry) => entry.row);

  // --- Explicit missing ---------------------------------------------------
  if (keywordRows.length === 0) {
    missingEntry(missing, "keyword_metrics", 0, "No active keyword_metrics evidence was observed in the period window.");
  } else {
    if (keywordNoQuery > 0) missingEntry(missing, "keyword_metrics.query", keywordNoQuery, "Rows without a stored query were not usable as evidence.");
    if (keywordNoValues > 0) {
      missingEntry(missing, "keyword_metrics.values", keywordNoValues, "Rows stored without provider metric values (including noData rows) are not measurements.");
    }
    if (keywordNoData > 0) missingEntry(missing, "keyword_metrics.no_data", keywordNoData, "Provider returned no data for these stored queries.");
    if (keywordNoLocale > 0) missingEntry(missing, "keyword_metrics.locale", keywordNoLocale, "Rows with provider values but no stored locale in dimensions or rawResponse.");
  }
  if (serpRows.length === 0) {
    missingEntry(missing, "serp_snapshot", 0, "No active serp_snapshot evidence was observed in the period window.");
  } else {
    if (serpNoQuery > 0) missingEntry(missing, "serp_snapshots.query", serpNoQuery, "Snapshots without a stored query were not usable as evidence.");
    if (serpNoLocale > 0) missingEntry(missing, "serp_snapshots.locale", serpNoLocale, "Snapshots with no stored locale in dimensions or rawResponse.");
    if (serpNoPayload > 0) missingEntry(missing, "serp_snapshots.raw_payload", serpNoPayload, "Snapshots without a stored raw payload cannot expose organic competitor URLs.");
    if (serpOrganicUnattributable > 0) {
      missingEntry(
        missing,
        "serp_snapshots.organic_urls",
        serpOrganicUnattributable,
        "Organic provider results with a google.com/goto wrapper or no attributable host; no real competitor URL is invented for them."
      );
    }
  }
  if (competitorRows.length === 0) {
    missingEntry(missing, "competitor_rank", 0, "No active competitor_rank evidence was observed in the period window.");
  } else {
    if (competitorNoQuery > 0) missingEntry(missing, "competitor_rank.query", competitorNoQuery, "Competitor rows without a stored query were not usable as evidence.");
    if (competitorNoUrl > 0) missingEntry(missing, "competitor_rank.url", competitorNoUrl, "Competitor rows stored without a URL; domain/position still come from the row.");
    if (competitorNoLocale > 0) missingEntry(missing, "competitor_rank.locale", competitorNoLocale, "Competitor rows with no stored locale in dimensions or rawResponse.");
  }
  if (findingRows.length === 0) {
    missingEntry(missing, "research_finding", 0, "No active research_finding evidence was observed in the period window.");
  } else {
    if (findingNoQuery > 0) missingEntry(missing, "research_findings.query", findingNoQuery, "Findings without a stored primary query; their mover links can still come from demand_queries.");
    if (findingNoLocale > 0) missingEntry(missing, "research_findings.locale", findingNoLocale, "Findings carry no stored locale; they are not a locale-scoped provider measurement.");
  }

  return {
    schema_version: MARKET_EVIDENCE_SCHEMA_VERSION,
    window: { start: dayOf(windowStart), end: dayOf(cutoff) },
    basis:
      "Stored EvidenceRecord market rows observed inside the period window; no live fetch and no row after cutoff. Provider fields: volume searches/month, difficulty score, cpc currency, competition score. SERP URLs come only from stored raw payload items attributed by the shared resolver; mover_links {side,index,windows} point to movers[side][index] for exact normalized query matches only.",
    counts: {
      keyword_metrics: {
        read: keywordRows.length,
        with_values: keywordRows.length - keywordNoQuery - keywordNoValues,
        kept: keywordMetrics.length,
        without_query: keywordNoQuery,
        without_values: keywordNoValues,
        no_data: keywordNoData,
        without_locale: keywordNoLocale,
      },
      serp_snapshots: {
        read: serpRows.length,
        kept: serpSnapshots.length,
        without_query: serpNoQuery,
        without_locale: serpNoLocale,
        without_payload: serpNoPayload,
        organic_results_in_payload: serpOrganicTotal,
        organic_results_attributed: serpOrganicAttributed,
        organic_results_unattributable: serpOrganicUnattributable,
      },
      competitor_rank: {
        read: competitorRows.length,
        kept: competitorRank.length,
        without_query: competitorNoQuery,
        without_url: competitorNoUrl,
        without_locale: competitorNoLocale,
      },
      research_findings: {
        read: findingRows.length,
        kept: researchFindings.length,
        without_query: findingNoQuery,
        without_locale: findingNoLocale,
      },
    },
    keyword_metrics: keywordMetrics,
    serp_snapshots: serpSnapshots,
    competitor_rank: competitorRank,
    research_findings: researchFindings,
    missing,
    note:
      "Missing rows or fields are findings, not zero demand or zero competition. Rows are dated snapshots; compare only matching locales and dates.",
  };
}
