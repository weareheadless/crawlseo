import { createHash } from "node:crypto";

type RecordRow = { id: string; url?: string | null };
type Source = "pages" | "search" | "ga4" | "competition" | "research" | "work";

/** Compare only captured fields. A crawl allocates new page IDs even for
 * unchanged URLs. Missing records may simply have left the capture window. */
export function compareCapture(source: Source, current: RecordRow[], previous?: RecordRow[]) {
  const identify = (row: RecordRow) => source === "pages" ? row.url : row.id;
  const version = (row: RecordRow) => createHash("sha256")
    .update(JSON.stringify(source === "pages" ? { ...row, id: undefined } : row)).digest("hex");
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
