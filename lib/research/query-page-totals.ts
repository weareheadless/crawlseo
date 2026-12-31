type SearchRow = {
  id: string; query: string; page: string; date: Date;
  clicks: number; impressions: number; position: number;
};

/** Exact pairs across all returned countries and devices. Preserve the
 * underlying row IDs: a single observation is not a period total. */
export function queryPageTotals(rows: SearchRow[]) {
  const pairs = new Map<string, {
    query: string; page: string; rowIds: string[]; days: Set<string>;
    impressions: number; clicks: number; weighted: number;
  }>();
  for (const row of rows) {
    const key = JSON.stringify([row.query, row.page]);
    let pair = pairs.get(key);
    if (!pair) {
      pair = { query: row.query, page: row.page, rowIds: [], days: new Set(), impressions: 0, clicks: 0, weighted: 0 };
      pairs.set(key, pair);
    }
    pair.rowIds.push(row.id);
    pair.days.add(row.date.toISOString().slice(0, 10));
    pair.impressions += row.impressions;
    pair.clicks += row.clicks;
    pair.weighted += row.position * row.impressions;
  }
  return Array.from(pairs.values(), ({ weighted, days, ...pair }) => ({
    ...pair, observedDays: days.size,
    weightedPosition: pair.impressions ? weighted / pair.impressions : null,
  }));
}
