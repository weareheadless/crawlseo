import type { Prisma } from "@prisma/client";
import { monthsForQuery } from "./trend-delta";

const normalize = (value: unknown) => typeof value === "string"
  ? value.trim().toLowerCase().replace(/\s+/g, " ") : "";

/** Count captured rows across all markets. Absence says nothing about
 * uncaptured queries, related wording or the site's actual rank. */
export function linkKeywordSearch<T extends { dimensions: Prisma.JsonValue }>(
  keywords: T[], search: { query: string }[], earlierSearch: { query: string }[],
) {
  function counts(rows: { query: string }[]) {
    const result = new Map<string, number>();
    for (const row of rows) {
      const key = normalize(row.query);
      if (key) result.set(key, (result.get(key) ?? 0) + 1);
    }
    return result;
  }
  const recent = counts(search), earlier = counts(earlierSearch);
  return keywords.map(row => {
    const d = row.dimensions;
    const key = normalize(d && typeof d === "object" && !Array.isArray(d) ? d.query : null);
    return { ...row, searchRows: key ? {
      recent: recent.get(key) ?? 0, earlier: earlier.get(key) ?? 0,
    } : null };
  });
}

/** Text matches are navigation aids. Neither purchase lineage nor market
 * equivalence follows from the same phrase appearing in two records. */
export function linkDemand<T extends { primaryQuery: string | null; demandQueries: string[] }>(
  findings: T[], keywords: { id: string; dimensions: Prisma.JsonValue }[],
  competition: { id: string; query?: unknown }[],
) {
  const links = new Map<string, string[]>();
  function add(value: unknown, ref: string) {
    const query = normalize(value);
    if (!query) return;
    if (!links.has(query)) links.set(query, []);
    links.get(query)!.push(ref);
  }
  for (const { id, dimensions: d } of keywords) {
    if (d && typeof d === "object" && !Array.isArray(d)) add(d.query, `keywords:${id}`);
  }
  for (const row of competition) add(row.query, `competition:${row.id}`);
  return findings.map(finding => ({
    ...finding,
    queryMatches: [...new Set([finding.primaryQuery, ...finding.demandQueries].map(normalize).filter(Boolean))]
      .map(query => ({ query, references: links.get(query) ?? [] })),
  }));
}

/** Full snapshot for private replay. Read shared provider batches once and
 * expose only dated points for each scoped keyword, never the whole payload. */
export async function replayDemand(
  db: Pick<Prisma.TransactionClient, "researchFinding" | "evidenceRecord" | "rawProviderResponse">,
  scope: { projectId: string; siteId: string; cutoff: Date },
) {
  const { projectId, siteId, cutoff } = scope;
  const findings = await db.researchFinding.findMany({
    where: { run: { projectId, siteId, createdAt: { lte: cutoff } }, createdAt: { lte: cutoff } },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    select: { id: true, runId: true, createdAt: true, type: true, theme: true, lens: true,
      questionId: true, summary: true, implication: true, primaryQuery: true, demandQueries: true,
      evidenceSourceIds: true, verification: true },
  });
  const rows = await db.evidenceRecord.findMany({
    where: {
      kind: "keyword_metrics", siteId, projectId,
      site: { projectId, retiredAt: null }, project: { retiredAt: null },
      observedAt: { lte: cutoff }, createdAt: { lte: cutoff },
      AND: [{ OR: [{ rawResponseId: null }, { rawResponse: {
        deliveredAt: { lte: cutoff }, createdAt: { lte: cutoff },
      } }] }],
      OR: [{ supersededById: null }, { supersededBy: { createdAt: { gt: cutoff } } }],
    },
    orderBy: [{ observedAt: "desc" }, { id: "asc" }],
    select: { id: true, observedAt: true, producer: true, dimensions: true, metrics: true,
      rawResponseId: true, rawResponse: { select: { locale: true, deliveredAt: true, status: true } } },
  });
  const ids = [...new Set(rows.flatMap(r => r.rawResponseId ? [r.rawResponseId] : []))];
  const payloads = new Map<string, Prisma.JsonValue>();
  const batchSize = 500;
  for (let i = 0; i < ids.length; i += batchSize) {
    const batch = await db.rawProviderResponse.findMany({
      where: { id: { in: ids.slice(i, i + batchSize) }, deliveredAt: { lte: cutoff }, createdAt: { lte: cutoff } },
      select: { id: true, payload: true },
    });
    for (const r of batch) payloads.set(r.id, r.payload);
  }
  const keywords = rows.map(row => {
    const d = row.dimensions;
    const dim = d && typeof d === "object" && !Array.isArray(d) ? d : {};
    const conflict = !!row.rawResponse?.locale && typeof dim.locale === "string" && dim.locale !== row.rawResponse.locale;
    const observedMonth = row.observedAt.getUTCFullYear() * 12 + row.observedAt.getUTCMonth();
    const months = !conflict && row.rawResponseId && typeof dim.query === "string" && dim.query.trim()
      ? monthsForQuery(payloads.get(row.rawResponseId), dim.query) : [];
    const trendMonths = months.filter(m => m.year * 12 + m.month - 1 < observedMonth);
    return { ...row, localeConflict: conflict, trendMonths, incompleteOrLaterMonths: months.length - trendMonths.length };
  });
  return { findings, keywords };
}
