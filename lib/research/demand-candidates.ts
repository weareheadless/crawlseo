import { cleanQuery } from "@/lib/funnel/query-hygiene";
import type { PrismaClient } from "@prisma/client";

import { canonicalKeyword } from "@/lib/research/keyword-identity";
import { queryMatchesTaxonomy, type TopicTaxonomy } from "@/lib/research/topic-taxonomy";

/**
 * Demand forms research observed, ready to be measured.
 *
 * A research finding names the need in the buyer's words (`primary_query`) and
 * the other forms people use (`demandQueries`). Those are hypotheses about
 * demand, not measurements: this module only collects them from evidence that is
 * already stored, gates them against the approved taxonomy, and counts what it
 * had to leave out. Paid measurement decides whether a form is real demand.
 *
 * This reads the same `research_finding` evidence the funnel reasons from, so
 * there is no second research store and no candidate table.
 */

/** How long a proposed form stays a candidate. Longer than one bundle cycle. */
export const DEMAND_CANDIDATE_WINDOW_DAYS = 120;
/** Bound on the phrases handed to the planner; the planner's cap does the rest. */
export const DEMAND_CANDIDATE_LIMIT = 20;

export type ResearchCandidateSelection = {
  /** Forms an approved topic claims, newest finding first, deduplicated. */
  candidates: string[];
  /** Forms no approved topic claims: a taxonomy decision is needed first. */
  unclaimed: string[];
  /** Claimed forms beyond the named limit, counted rather than dropped silently. */
  omitted: number;
  /** Every distinct form observed, claimed or not. */
  available: number;
  /** Attributed candidates eligible for paid measurement, with their evidence provenance. */
  purchases: Array<{ query: string; evidenceId: string; locale: string }>;
  /** Distinct forms whose evidence was missing or mismatched in scope/provenance. */
  scopeExcluded: number;
  scopeExcludedQueries: string[];
};

type CandidateDb = Pick<PrismaClient, "evidenceRecord" | "researchFinding" | "researchSource">;

function normalize(value: string): string {
  return canonicalKeyword(value);
}

/** Shape only: a nonblank string. Meaning and phrase length stay the model's job. */
function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function demandCandidateSince(now: Date, windowDays = DEMAND_CANDIDATE_WINDOW_DAYS): Date {
  return new Date(now.getTime() - Math.max(1, windowDays) * 86_400_000);
}

export async function researchCandidateQueries(
  db: CandidateDb,
  input: {
    projectId: string;
    siteId: string;
    since: Date;
    taxonomy: TopicTaxonomy | null;
    market?: string;
    language?: string;
    locale?: string;
    locationCode?: number | null;
    limit?: number;
  }
): Promise<ResearchCandidateSelection> {
  const rows = await db.evidenceRecord.findMany({
    where: {
      projectId: input.projectId,
      siteId: input.siteId,
      kind: "research_finding",
      supersededById: null,
      observedAt: { gte: input.since },
    },
    select: { id: true, dimensions: true },
    orderBy: [{ observedAt: "desc" }, { id: "asc" }],
  });

  // Non-purchase callers only need the observed forms. For paid selection, load
  // the real finding/source records in batches so evidence dimensions cannot
  // invent the finding, demand form, or source provenance.
  const findingsById = new Map<string, {
    id: string;
    runId: string;
    primaryQuery: string | null;
    demandQueries: string[];
    evidenceSourceIds: unknown;
  }>();
  const sourcesById = new Map<string, { id: string; runId: string }>();
  if (input.locale && input.taxonomy) {
    const findingIds = [...new Set(rows.flatMap((row) => {
      const findingId = (row.dimensions as { findingId?: unknown } | null)?.findingId;
      return typeof findingId === "string" && findingId.trim() ? [findingId] : [];
    }))];
    const findings = findingIds.length
      ? await db.researchFinding.findMany({
          where: {
            id: { in: findingIds },
            run: { projectId: input.projectId, siteId: input.siteId },
          },
          select: { id: true, runId: true, primaryQuery: true, demandQueries: true, evidenceSourceIds: true },
        })
      : [];
    for (const finding of findings) findingsById.set(finding.id, finding);

    const sourceIds = [...new Set(rows.flatMap((row) => {
      const ids = (row.dimensions as { sourceIds?: unknown } | null)?.sourceIds;
      return Array.isArray(ids)
        ? ids.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
        : [];
    }))];
    const sources = sourceIds.length
      ? await db.researchSource.findMany({
          where: { id: { in: sourceIds } },
          select: { id: true, runId: true },
        })
      : [];
    for (const source of sources) sourcesById.set(source.id, source);
  }

  const formsByKey = new Map<string, { query: string; claimed: boolean }>();
  const purchaseByKey = new Map<string, ResearchCandidateSelection["purchases"][number]>();
  const excludedKeys = new Set<string>();
  const claimed: string[] = [];
  const unclaimed: string[] = [];
  for (const row of rows) {
    const dimensions = (row.dimensions ?? {}) as {
      query?: unknown;
      demandQueries?: unknown;
      findingId?: unknown;
      sourceIds?: unknown;
      market?: unknown;
      language?: unknown;
      locale?: unknown;
      providerLanguageCode?: unknown;
      providerLocationCode?: unknown;
      locationCode?: unknown;
    };
    const forms = [
      dimensions.query,
      ...(Array.isArray(dimensions.demandQueries) ? dimensions.demandQueries : []),
    ];
    for (const form of forms) {
      if (!nonblank(form)) continue;
      const cleaned = cleanQuery(form);
      if (!nonblank(cleaned)) continue;
      const key = normalize(cleaned);
      const query = cleaned.trim().replace(/\s+/g, " ");
      const isClaimed = queryMatchesTaxonomy(input.taxonomy, query);
      const prior = formsByKey.get(key);
      if (!prior) formsByKey.set(key, { query, claimed: isClaimed });
      if (!isClaimed) {
        continue;
      }
      const finding = typeof dimensions.findingId === "string" ? findingsById.get(dimensions.findingId) : undefined;
      const sourceIds = Array.isArray(dimensions.sourceIds)
        ? dimensions.sourceIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
        : [];
      const findingSources = Array.isArray(finding?.evidenceSourceIds)
        ? finding.evidenceSourceIds.filter((id): id is string => typeof id === "string")
        : [];
      const formIsFindingForm = Boolean(finding) && [finding?.primaryQuery, ...(finding?.demandQueries ?? [])]
        .some((findingForm) => typeof findingForm === "string" && normalize(findingForm) === key);
      const sourcesMatchFinding = sourceIds.length > 0 && sourceIds.every((id) =>
        findingSources.includes(id) && sourcesById.get(id)?.runId === finding?.runId,
      );
      const attributed = Boolean(finding) && formIsFindingForm && sourcesMatchFinding
        && Boolean(input.market) && Boolean(input.language)
        && dimensions.market === input.market && dimensions.language === input.language
        && (dimensions.providerLanguageCode == null || dimensions.providerLanguageCode === input.language)
        && (dimensions.providerLocationCode == null || dimensions.providerLocationCode === input.locationCode)
        && (dimensions.locationCode == null || dimensions.locationCode === input.locationCode)
        && (dimensions.locale == null || dimensions.locale === input.locale);
      if (attributed && !purchaseByKey.has(key) && input.locale) {
        purchaseByKey.set(key, { query, evidenceId: row.id, locale: input.locale });
      } else if (!attributed && !purchaseByKey.has(key)) {
        excludedKeys.add(key);
      }
    }
  }

  for (const [key, entry] of formsByKey) {
    if (entry.claimed) claimed.push(entry.query);
    else unclaimed.push(entry.query);
    if (purchaseByKey.has(key)) excludedKeys.delete(key);
  }
  const purchases = [...purchaseByKey.values()];
  const scopeExcludedQueries = claimed.filter(query => excludedKeys.has(normalize(query)));
  const limit = Math.max(1, input.limit ?? DEMAND_CANDIDATE_LIMIT);
  return {
    candidates: claimed,
    unclaimed,
    omitted: Math.max(0, purchases.length - limit),
    available: claimed.length + unclaimed.length,
    purchases: purchases.slice(0, limit),
    scopeExcluded: scopeExcludedQueries.length,
    scopeExcludedQueries,
  };
}
