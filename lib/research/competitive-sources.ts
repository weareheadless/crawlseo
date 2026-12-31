import { attributableHost, isAttributableResult } from "@/lib/dataforseo/serp-attribution";
import type { CompetitiveObservationResult } from "./competitive-observations";

export type Source = {
  evidenceId: string;
  queries: string[];
  targets: string[];
  observation: unknown;
};

function targets(domain: unknown, ...urls: unknown[]): string[] {
  const found = new Set<string>();
  if (typeof domain === "string" && !/[/…]|\.\.\./.test(domain) && isAttributableResult(null, domain)) found.add(domain);
  for (const url of urls) {
    if (typeof url !== "string" || !isAttributableResult(url) || /…|\.\.\./.test(url)) continue;
    const host = attributableHost(url);
    if (!host) continue;
    found.add(host);
    if (url.startsWith("https://")) found.add(url);
  }
  return [...found];
}

/** Read and purchase use the same attributable identities. A breadcrumb cannot establish an exact page. */
export function measurementSources(observations: Omit<CompetitiveObservationResult, "coverage">): Source[] {
  const rows: Source[] = [];
  for (const item of observations.organic) {
    rows.push({ evidenceId: item.evidenceId, queries: [item.query], observation: item,
      targets: targets(item.domain, item.attribution === "exact_url" ? item.url : null) });
  }
  for (const item of observations.localPack) {
    rows.push({ evidenceId: item.evidenceId, queries: [item.query], observation: item, targets: targets(item.domain, item.url) });
  }
  for (const item of observations.aiAnswers) {
    rows.push({ evidenceId: item.evidenceId, queries: [item.query], observation: item, targets: targets(null, ...item.citedLinks) });
  }
  for (const snapshot of observations.competitiveSnapshots) {
    const { evidenceId, observedAt, availableAt, supersededById, request, status, omissions,
      mapsItems, rankedKeywordItems, relevantPageItems } = snapshot;
    const items = [...mapsItems, ...rankedKeywordItems, ...relevantPageItems];
    // Include the receipt even for an empty result. Split large Labs pages at item boundaries.
    for (const entry of items.length ? items : [null]) {
      const item = entry?.item as Record<string, unknown> | undefined;
      rows.push({
        evidenceId,
        queries: request.kind === "maps" ? [request.keyword] : typeof item?.keyword === "string" ? [item.keyword] : [],
        targets: [...new Set([
          ...(request.kind === "maps" ? [] : [request.target]),
          ...targets(item?.domain, item?.url, item?.page_address),
        ])],
        observation: { observedAt, availableAt, supersededById, request, status, omissions, entry },
      });
    }
  }
  return rows;
}
