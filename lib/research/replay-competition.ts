import type { CompetitiveObservationResult } from "./competitive-observations";

/** One citation per result, even when several rankings came from one SERP.
 * The suffix is local to the frozen capture. Preserve the provider lineage. */
export function competitionRows(history: CompetitiveObservationResult) {
  const rows = [
    ...history.organic.map(row => ({ surface: "organic", ...row })),
    ...history.localPack.map(row => ({ surface: "localPack", ...row })),
    ...history.aiAnswers,
    ...history.competitiveSnapshots.map(row => ({ surface: row.requestKind, ...row })),
  ];
  const counts = new Map<string, number>();
  return rows.map(row => {
    const key = `${row.evidenceId}:${row.surface}`;
    const index = counts.get(key) ?? 0;
    counts.set(key, index + 1);
    return { id: `${key}:${index}`, ...row };
  });
}
