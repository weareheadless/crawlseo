import type { CompetitiveObservationResult } from "./competitive-observations";

// Keep independent budgets so a deep ranking response cannot hide a whole
// surface. The original rows remain retrievable through the scoped lookup.
const PLAN_BYTES_PER_SURFACE = 12 * 1024;

export function planCompetition(history: CompetitiveObservationResult) {
  const omitted = { organic: 0, localPack: 0, maps: 0, ranked_keywords: 0, relevant_pages: 0 };
  type Surface = keyof typeof omitted;
  const bytes = { ...omitted };
  const rows: Array<{ surface: Surface; observation: unknown }> = [];
  function add(surface: Surface, observation: unknown) {
    const row = { surface, observation };
    const size = Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes[surface] + size > PLAN_BYTES_PER_SURFACE) {
      omitted[surface]++;
      return;
    }
    bytes[surface] += size;
    rows.push(row);
  }
  // Prefer recent evidence, preserving provider order within each response.
  const newest = (a: { observedAt: string }, b: { observedAt: string }) =>
    b.observedAt.localeCompare(a.observedAt);
  for (const item of [...history.organic].sort(newest)) {
    add("organic", { ...item, url: item.attribution === "exact_url" ? item.url : null });
  }
  for (const item of [...history.localPack].sort(newest)) add("localPack", item);
  for (const snapshot of [...history.competitiveSnapshots].sort(newest)) {
    const { evidenceId, rawResponseId, sourceEvidenceIds, observedAt, availableAt, supersededById,
      pointId, request, status, omissions, mapsItems, rankedKeywordItems, relevantPageItems } = snapshot;
    const entries = [...mapsItems, ...rankedKeywordItems, ...relevantPageItems];
    for (const entry of entries.length ? entries : [null]) {
      add(request.kind, { evidenceId, rawResponseId, sourceEvidenceIds, observedAt, availableAt,
        supersededById, pointId, request, status, omissions, entry });
    }
  }
  // AI text and citations are already passed by readPlanSearchObservations.
  return { coverage: history.coverage, omitted, rows };
}
