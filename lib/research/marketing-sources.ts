import { collections, optionalSources, type Snapshot } from "./opportunity-session";

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function publicLink(value: unknown) {
  if (typeof value !== "string" || !URL.canParse(value)) return;
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return;
  // Only link to the page itself. Do not forward query parameters or fragments.
  url.search = url.hash = "";
  return url.href;
}

/** Keep the display fields beside the exact decision. Never expose the capture,
 * raw responses, private context, or a similarly named record from another run. */
export function citedSources(snapshot: Snapshot, references: string[]) {
  const wanted = new Set(references);
  const result: { source: string; label: string; url?: string; date?: string }[] = [];
  for (const name of [...collections, ...optionalSources]) {
    if (name === "totals") continue;
    for (const record of snapshot[name] ?? []) {
      const row = record as Record<string, unknown>;
      const source = `${name}:${row.id}`;
      if (!wanted.has(source)) continue;
      const search = name === "search" || name === "earlierSearch";
      const date = text(search ? row.date : name === "pages" ? (snapshot.context.crawl as {finishedAt?: string})?.finishedAt :
        name === "research" ? row.publishedAt ?? row.retrievedAt : name === "ga4" ? row.periodEnd :
        name === "monthly" ? row.cutoff : name === "findings" ? row.createdAt : row.observedAt);
      const url = publicLink(search ? row.page : row.url);
      const label = search ? `Search Console · ${text(row.query) ?? url ?? "Page"} · ${row.clicks} clicks, ${row.impressions} impressions` :
        name === "keywords" ? text((row.dimensions as {query?: string})?.query) :
        name === "monthly" ? "Monthly review" : name === "ga4" ? "Google Analytics" :
        text(row.title) ?? text(row.summary) ?? text(row.query) ?? url;
      result.push({ source, label: label ?? source, ...(url && { url }),
        ...(date && Number.isFinite(Date.parse(date)) && { date }) });
    }
  }
  return result;
}
