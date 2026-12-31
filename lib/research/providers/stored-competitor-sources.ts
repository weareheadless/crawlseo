import type { PrismaClient } from "@prisma/client";
import { DATAFORSEO_LOCATION_CODES } from "@/lib/dataforseo/locale";
import { attributableHost, isAttributableResult, isSiteResult } from "@/lib/dataforseo/serp-attribution";
import { normalizeQuery } from "@/lib/funnel/cluster-resolver";
import type { ResearchProviderSource } from "@/lib/research/providers/types";

/** Read observations the SERP collector already paid for, never a provider catalog. */
export async function loadStoredCompetitorSources(
  db: Pick<PrismaClient, "evidenceRecord">,
  input: {
    projectId: string; siteId: string; domain: string; queries: string[];
    country: string | null; language: string; recencyDays: number;
  }
) {
  const languageCode = input.language.trim().toLowerCase().split("-", 1)[0];
  const locationCode = input.country ? DATAFORSEO_LOCATION_CODES[input.country] : undefined;
  const locale = locationCode && languageCode ? `${languageCode}:${locationCode}` : null;
  const sources: ResearchProviderSource[] = [];
  const noCompetitorAhead = new Map<string, string[]>();
  if (!locale) return { locale, sources, noCompetitorAhead };

  const now = new Date();
  const queries = new Set(input.queries.map(normalizeQuery));
  const rows = await db.evidenceRecord.findMany({
    where: {
      siteId: input.siteId,
      projectId: input.projectId,
      kind: { in: ["competitor_rank", "serp_snapshot"] },
      observedAt: { gte: new Date(now.getTime() - input.recencyDays * 86_400_000), lte: now },
      supersededById: null,
      dimensions: { path: ["locale"], equals: locale },
      rawResponse: { is: { provider: "dataforseo", product: "serp", status: "succeeded", locale } },
    },
    orderBy: [{ observedAt: "desc" }, { id: "asc" }],
    select: { id: true, kind: true, dimensions: true, observedAt: true, rawResponseId: true },
  });
  for (const row of rows) {
    const dimensions = row.dimensions;
    if (!dimensions || typeof dimensions !== "object" || Array.isArray(dimensions)) continue;
    if (typeof dimensions.query !== "string") continue;
    const key = normalizeQuery(dimensions.query);
    if (!queries.has(key)) continue;
    if (row.kind === "serp_snapshot") {
      // Absent coverage is unobserved, not a measured negative.
      if (dimensions.competitorCovered === "false") {
        noCompetitorAhead.set(key, [...(noCompetitorAhead.get(key) ?? []), row.id]);
      }
      continue;
    }

    const domain = typeof dimensions.domain === "string" ? dimensions.domain.trim().toLowerCase().replace(/^www\./, "") : "";
    const observedUrl = typeof dimensions.url === "string" ? dimensions.url : null;
    // A domain-only observation may link to the domain as a reference, not as
    // the ranking page; the exact URL stays null in its provenance.
    const url = observedUrl ?? `https://${domain}/`;
    if (!domain || attributableHost(url) !== domain || !/^https?:\/\//i.test(url) ||
        !isAttributableResult(url) || isSiteResult(url, input.domain)) continue;
    const rank = dimensions.rankAbsolute;
    if (typeof rank !== "number" || !Number.isInteger(rank) || rank < 1) continue;
    const observedAt = row.observedAt.toISOString();
    sources.push({
      provider: "dataforseo_serp",
      url,
      title: `${domain} — observed rank ${rank}`,
      excerpt: `Position ${rank} for “${dimensions.query}” on a stored ${locale} SERP.${observedUrl ? "" : " The ranking page URL was not attributable; the link identifies the domain only."}`,
      publishedAt: observedAt,
      language: languageCode,
      contentHash: `evidence:${row.id}`,
      metadata: {
        query: dimensions.query, locale, domain, rank, observed_at: observedAt,
        retrieved_at: observedAt, observed_url: observedUrl, device: dimensions.device,
        evidence_id: row.id, raw_response_id: row.rawResponseId, reused: true,
      },
    });
  }
  return { locale, sources, noCompetitorAhead };
}
