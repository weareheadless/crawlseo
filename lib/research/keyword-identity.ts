/**
 * Keyword identity.
 *
 * Canonical identity applies only language-independent text normalization:
 * case, accents and whitespace. It does not infer that different spellings,
 * word boundaries, punctuation, scripts, or singular/plural forms are variants.
 * Distinct demand is the maximum valid reported volume for each exact normalized
 * key; the raw sum is reported beside it.
 */

export type VolumeBearingQuery = { query: string; volume: number | null };

export function canonicalKeyword(query: string): string {
  return query
    .normalize("NFD")
    .toLowerCase()
    .replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
    .trim()
    .replace(/\s+/g, " ");
}

/** Distinct demand: the highest reported volume per canonical keyword, summed. */
export function distinctVolume(queries: VolumeBearingQuery[]): number {
  const byKey = new Map<string, number>();
  for (const query of queries) {
    if (query.volume == null || !Number.isFinite(query.volume) || query.volume < 0) continue;
    const key = canonicalKeyword(query.query);
    if (!key) continue;
    byKey.set(key, Math.max(byKey.get(key) ?? 0, query.volume));
  }
  return [...byKey.values()].reduce((sum, value) => sum + value, 0);
}
