import { normalizeQuery } from "@/lib/funnel/cluster-resolver";

/**
 * Query hygiene: remove funnel-stage labels that an upstream export or an old
 * research run appended to a search query, and reject a row that is only a label.
 *
 * These labels describe our own pipeline (top/middle/bottom of funnel), never
 * what a buyer searched. Removing them is a fact about the record, not a guess
 * about the query's meaning: the query words and their order are untouched.
 * The same rule applies in every language and for every tenant.
 */

const FUNNEL_WORD =
  "(?:tofu|mofu|bofu|top[- ]?funnel|middle[- ]?funnel|bottom[- ]?funnel|" +
  "informational|informacional|transactional|transaccional|commercial|comercial|navigational|navegacional)";
const FUNNEL_SUFFIX = new RegExp(
  `(?:\\s+${FUNNEL_WORD})?(?:\\s*[-–—]\\s*${FUNNEL_WORD})+\\s*$`,
  "i"
);
// A label written without an internal dash, e.g. "roof repair (tofu)".
const FUNNEL_PAREN = new RegExp(`\\s*\\(\\s*${FUNNEL_WORD}\\s*\\)\\s*$`, "i");

export function isFunnelLabeledQuery(query: string): boolean {
  return FUNNEL_SUFFIX.test(query) || FUNNEL_PAREN.test(query);
}

/** The query without a trailing funnel-stage annotation; empty when only a label remains. */
export function cleanQuery(query: string): string {
  const trimmed = query.replace(/^\s+|\s+$/g, "");
  if (!trimmed) return "";
  if (!FUNNEL_SUFFIX.test(trimmed) && !FUNNEL_PAREN.test(trimmed)) return trimmed;
  const cleaned = trimmed.replace(FUNNEL_SUFFIX, "").replace(FUNNEL_PAREN, "").trim();
  const normalized = normalizeQuery(cleaned);
  if (!normalized || new RegExp(`^${FUNNEL_WORD}$`, "i").test(normalized)) return "";
  return cleaned;
}

/** Normalize a cleaned query for comparison (case, accents, whitespace only). */
export function cleanQueryKey(query: string): string {
  return normalizeQuery(cleanQuery(query));
}
