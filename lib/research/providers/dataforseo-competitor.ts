import { createHash } from "node:crypto";

import { executeDataForSeoLabsSerpCompetitors, executeDataForSeoOrganicSerp } from "@/lib/dataforseo/client";
import { withResearchBudget } from "@/lib/dataforseo/collection";
import type { ResearchProviderSource } from "@/lib/research/providers/types";
import {
  attributableHost,
  isAttributableResult,
  isSiteResult,
  normalizeSiteDomain,
} from "@/lib/dataforseo/serp-attribution";

/**
 * Research provider: competitor and positioning evidence from DataForSEO.
 *
 * The research runner sourced only Reddit and Google News, so a run could see what
 * people say but never who is actually present in the results. O14 ("competitors
 * position an offer we do not articulate") needs the other half: the SERP and the
 * domains that cover it.
 *
 * Two provider calls per topic:
 *  - SERP organic (location- and device-specific) → who ranks, and with what title;
 *  - Labs `serp_competitors` → which domains cover the query set, and how well.
 *
 * Both are paid, so each reserves against the project allowance first.
 */

export type { ResearchProviderSource } from "@/lib/research/providers/types";

import type { PrismaClient } from "@prisma/client";

export type CompetitorProviderInput = {
  projectId: string;
  /** The run's query plan. Labs needs several keywords to return competitors. */
  queries: string[];
  domain: string;
  languageCode: string;
  locationCode: number;
  device?: "desktop" | "mobile";
  limit?: number;
  beforeDispatch?: () => Promise<void>;
  onTruncation?: (kind: "competitorQueriesOmitted" | "competitorResultsOmitted", count: number) => void;
  onFailure?: (message: string) => void;
  /** Optional sink for the raw payloads, so a paid research call has provenance. */
  db?: Pick<PrismaClient, "rawProviderResponse">;
};

class DispatchLeaseError extends Error {
  constructor(readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : "Research dispatch lease check failed");
  }
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
// One rule for "is this a real ranking result", shared with the snapshot
// collector so a wrapper is rejected identically on both paths.
const host = attributableHost;
const attributable = isAttributableResult;
const ALL_OPERATIONS_FAILED = "DataForSEO competitor research failed: all provider operations failed.";

function httpPageHost(url: string | null | undefined): string {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return host(url);
  } catch {
    return "";
  }
}

export async function fetchDataForSeoCompetitorSources(input: CompetitorProviderInput): Promise<ResearchProviderSource[]> {
  const own = normalizeSiteDomain(input.domain);
  const retrievedAt = new Date().toISOString();
  const sources: ResearchProviderSource[] = [];
  const queries = [...new Set(input.queries.map((query) => query.trim()).filter(Boolean))];
  const serpQueries = queries.slice(0, 5);
  if (queries.length > serpQueries.length) input.onTruncation?.("competitorQueriesOmitted", queries.length - serpQueries.length);
  let failedCalls = 0;
  let successfulCalls = 0;
  const reportFailure = (message: string) => {
    try { input.onFailure?.(message); } catch { /* Reporting must not change collection behavior. */ }
  };

  // 1. Who ranks for each query right now. One query failing (a 5xx or a rejected
  //    phrase) must not abort the whole collection.
  for (const [queryIndex, query] of serpQueries.entries()) {
    // Keep a distinct observation when the same page ranks for another query.
    const seenUrls = new Set<string>();
    try {
      const serpCall = await withResearchBudget(input.projectId, {
        operation: "dataforseo:research_serp",
        detail: { query, locale: `${input.languageCode}:${input.locationCode}`, device: input.device ?? "desktop" },
        run: () =>
          executeDataForSeoOrganicSerp({
            projectId: input.projectId,
            keyword: query,
            languageCode: input.languageCode,
            locationCode: input.locationCode,
            device: input.device,
          }),
        costOf: (result) => result.costMicros ?? 0,
        costKnown: (result) => result.costMicros != null,
        beforeDispatch: async () => {
          try { await input.beforeDispatch?.(); }
          catch (error) { throw new DispatchLeaseError(error); }
        },
      });
      const serp = serpCall.result;
      successfulCalls++;
      let rawResponseId: string | undefined;
      if (input.db) {
        try {
          const stored = await input.db.rawProviderResponse.create({
            data: {
              provider: "dataforseo",
              product: "serp",
              endpoint: "google/organic/live/advanced",
              providerTaskId: serp.providerTaskId,
              locale: `${input.languageCode}:${input.locationCode}`,
              requestedAt: new Date(),
              deliveredAt: new Date(),
              costMicros: serpCall.actualMicros === null ? null : BigInt(serpCall.actualMicros),
              status: "succeeded",
              payload: serp.result as never,
            },
          });
          rawResponseId = stored.id;
        } catch {
          reportFailure(`DataForSEO SERP raw-response storage failed for query ${queryIndex + 1}.`);
        }
      }

      const serpLimit = input.limit ?? 10;
      if (serp.result.organic.length > serpLimit) {
        input.onTruncation?.("competitorResultsOmitted", serp.result.organic.length - serpLimit);
      }
      for (const item of serp.result.organic.slice(0, serpLimit)) {
        const resultHost = httpPageHost(item.url);
        if (!resultHost || isSiteResult(item.url, own)) continue;
        if (!attributable(item.url, item.domain ?? "")) continue;
        if (seenUrls.has(item.url)) continue;
        seenUrls.add(item.url);
        sources.push({
          provider: "dataforseo_serp",
          url: item.url,
          title: item.title || host(item.url),
          excerpt: item.description || undefined,
          // A SERP is observed now, not published: the retrieval time is its date.
          publishedAt: retrievedAt,
          contentHash: hash({ provider: "dataforseo_serp", query, url: item.url }),
          language: input.languageCode,
          metadata: {
            query,
            rank: item.rank,
            domain: resultHost,
            device: input.device ?? "desktop",
            observed_at: retrievedAt,
            locale: `${input.languageCode}:${input.locationCode}`,
            provider_task_id: serp.providerTaskId,
            ...(item.rank != null ? { organic_rank: item.rank } : {}),
            ...(item.rankAbsolute != null ? { rank_absolute: item.rankAbsolute } : {}),
            ...(rawResponseId ? { raw_response_id: rawResponseId } : {}),
          },
        });
      }
    } catch (error) {
      if (error instanceof DispatchLeaseError) throw error.cause;
      failedCalls++;
      reportFailure(`DataForSEO SERP lookup failed for query ${queryIndex + 1}.`);
    }
  }

  // 2. Which domains cover the query set. Labs returns ten domains for three
  //    keywords and none for one or two, so it needs a real query set.
  if (queries.length < 3) {
    if (successfulCalls === 0 && failedCalls > 0) throw new Error(ALL_OPERATIONS_FAILED);
    return sources;
  }
  let competitorCall;
  try {
    competitorCall = await withResearchBudget(input.projectId, {
      operation: "dataforseo:research_competitors",
      detail: { queries, locale: `${input.languageCode}:${input.locationCode}` },
      run: () =>
        executeDataForSeoLabsSerpCompetitors({
          projectId: input.projectId,
          keywords: queries,
          languageCode: input.languageCode,
          locationCode: input.locationCode,
          limit: input.limit ?? 10,
        }),
      costOf: (result) => result.costMicros ?? 0,
      costKnown: (result) => result.costMicros != null,
      beforeDispatch: async () => {
        try { await input.beforeDispatch?.(); }
        catch (error) { throw new DispatchLeaseError(error); }
      },
    });
  } catch (error) {
    if (error instanceof DispatchLeaseError) throw error.cause;
    reportFailure("DataForSEO Labs competitor lookup failed.");
    if (successfulCalls === 0) throw new Error(ALL_OPERATIONS_FAILED);
    return sources;
  }
  const competitors = competitorCall.result;
  let rawResponseId: string | undefined;
  if (input.db) {
    try {
      const stored = await input.db.rawProviderResponse.create({
        data: {
          provider: "dataforseo",
          product: "dataforseo_labs",
          endpoint: "serp_competitors/live",
          providerTaskId: competitors.providerTaskId,
          locale: `${input.languageCode}:${input.locationCode}`,
          requestedAt: new Date(),
          deliveredAt: new Date(),
          costMicros: competitorCall.actualMicros === null ? null : BigInt(competitorCall.actualMicros),
          status: "succeeded",
          payload: { queries, items: competitors.result } as never,
        },
      });
      rawResponseId = stored.id;
    } catch {
      reportFailure("DataForSEO Labs raw-response storage failed.");
    }
  }
  if (competitors.result.length === 0) {
    console.warn(`[competitor] Labs returned no domains for ${queries.length} queries`);
  }
  const competitorLimit = input.limit ?? 10;
  if (competitors.result.length > competitorLimit) {
    input.onTruncation?.("competitorResultsOmitted", competitors.result.length - competitorLimit);
  }

  for (const competitor of competitors.result.slice(0, competitorLimit)) {
    const domain = normalizeSiteDomain(competitor.domain);
    if (!domain) continue;
    const url = `https://${domain}/`;
    if (!httpPageHost(url) || !attributable(url, domain) || isSiteResult(url, own)) continue;
    sources.push({
      provider: "dataforseo_labs",
      url,
      title: `${competitor.domain} covers ${competitor.keywordsCount ?? "?"} of the ${queries.length} researched queries`,
      excerpt: [
        competitor.keywordsCount != null ? `${competitor.keywordsCount} keywords` : null,
        competitor.avgPosition != null ? `average position ${Math.round(competitor.avgPosition)}` : null,
        competitor.etv != null ? `estimated traffic ${Math.round(competitor.etv)}` : null,
      ].filter(Boolean).join(" · ") || undefined,
      publishedAt: retrievedAt,
      contentHash: hash({ provider: "dataforseo_labs", queries, domain: competitor.domain }),
      language: input.languageCode,
      metadata: {
        query_keys: queries,
        domain,
        keywords_count: competitor.keywordsCount,
        avg_position: competitor.avgPosition,
        etv: competitor.etv,
        observed_at: retrievedAt,
        locale: `${input.languageCode}:${input.locationCode}`,
        provider_task_id: competitors.providerTaskId,
        ...(rawResponseId ? { raw_response_id: rawResponseId } : {}),
      },
    });
  }

  return sources;
}
