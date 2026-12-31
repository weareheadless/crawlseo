import { createHash } from "node:crypto";

type RecordRow = { id: string; url?: string | null };
type Source = "pages" | "search" | "ga4" | "competition" | "research" | "work" | "findings" | "keywords";

/** Compare only captured fields. A crawl allocates new page IDs even for
 * unchanged URLs. Missing records may simply have left the capture window. */
export function compareCapture(source: Source, current: RecordRow[], previous?: RecordRow[]) {
  const identify = (row: RecordRow) => source === "pages" ? row.url : row.id;
  const version = (row: RecordRow) => createHash("sha256")
    .update(JSON.stringify(source === "pages" ? { ...row, id: undefined }
      : source === "findings" ? { ...row, queryMatches: undefined }
      : source === "keywords" ? { ...row, searchRows: undefined } : row)).digest("hex");
  const old = new Map((previous ?? []).map(row => [identify(row), version(row)]));
  const seen = new Set<string>();
  if (previous && (old.size !== previous.length || old.has(undefined) || old.has(null))) throw new Error(`Invalid previous ${source} identity`);
  const changes = [];
  for (const row of current) {
    const key = identify(row);
    if (!key || seen.has(key)) throw new Error(`Invalid ${source} identity`);
    seen.add(key);
    const before = old.get(key);
    old.delete(key);
    if (previous && before !== version(row)) {
      changes.push({ source, id: row.id, change: before ? "changed" : "added" });
    }
  }
  return { changes, absent: old.size };
}

/** Only adjacent crawls have both originals in this snapshot. Link them by
 * exact URL so a reader can retrieve either version without guessing an ID. */
export function compareCrawls<T extends RecordRow>(current: T[], previous?: T[]) {
  const comparison = compareCapture("pages", current, previous);
  const earlier = new Map(previous?.map(row => [row.url, row]));
  const latest = new Map(current.map(row => [row.id, row]));
  const changes = comparison.changes.map(pointer => {
    const after = latest.get(pointer.id)!;
    const before = earlier.get(after.url);
    if (!before) return pointer;
    const fields = new Set([...Object.keys(before), ...Object.keys(after)]);
    fields.delete("id");
    const changedFields = Array.from(fields).filter(key =>
      JSON.stringify(before[key as keyof T]) !== JSON.stringify(after[key as keyof T]));
    return { ...pointer, previousId: before.id, changedFields };
  });
  const present = new Set(current.map(row => row.url));
  const absent = [];
  for (const row of earlier.values()) {
    if (!present.has(row.url)) absent.push({ source: "previousPages", id: row.id, change: "absent" } as const);
  }
  return { ...comparison, changes: [...changes, ...absent] };
}
