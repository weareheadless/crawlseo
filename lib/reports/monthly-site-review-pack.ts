/**
 * The monthly site review's data pack (docs/SPEC.md §4).
 *
 * One deterministic object, identical for every tenant, computed from data
 * CrawlSEO already stores. It is the analyst's whole world: everything the
 * review cites must be a number in here, and the validator checks that against
 * the `citations` index this module builds last.
 *
 * Two rules shape the code:
 *
 * - Code computes facts (sums, windows, counts). It never decides what a page
 *   is. Segments come from the page-type rules the topic map's model wrote; a
 *   page the model did not classify is counted as unassigned and the count is
 *   reported. An empty rule set is a finding, not a licence to guess from the
 *   URL — that is exactly the bug AGENTS.md forbids.
 * - Nothing is capped silently. Every list that is shortened records how many
 *   entries it dropped in `truncations`.
 */
import { db as defaultDb } from "@/lib/db";
import { pageIdentity } from "@/lib/opportunities/page-identity";
import { loadTopicTaxonomy } from "@/lib/research/topic-taxonomy";
import { pageType } from "@/lib/research/topic-map";
import type { TopicPageType, TopicPageTypeRule } from "@/lib/research/topic-taxonomy";
import { coreUpdatesInMonth } from "@/lib/reports/google-core-updates";
import { buildMonthlyMarketEvidence } from "@/lib/reports/monthly-market-evidence";
import { IntegrationProvider } from "@prisma/client";
import { getProjectGoogleProvider } from "@/lib/integrations/google/connections";
import { fetchChannelSources, fetchKeyEventPages } from "@/lib/integrations/google/ga4";
import { fetchPageAnalytics, fetchSearchAnalytics } from "@/lib/google/gsc-client";
import { readBrandscriptStory } from "@/lib/brandscript/story";
import { keptCrawlIds } from "@/lib/crawler/retention";
import { fullestStoredCopyBy, pickStoredCopy } from "@/lib/crawler/stored-copy";

export const MONTHLY_SITE_REVIEW_PACK_SCHEMA_VERSION = 1;

/** Window lengths the plan names. */
const TREND_MONTHS = 16;
const MOVER_WINDOW_DAYS = 90;
const MOVER_BASELINE_STRIDE_DAYS = 7;
const MOVERS_PER_SIDE = 20;
const INVENTORY_PAGES = 150;
/**
 * Zero-click pages are named, not only counted: the archive decision is about
 * which pages, and a 12-month list of them is the analyst's whole evidence for
 * it. 150 is a listing bound, and the pack reports how many more there were.
 */
const ZERO_CLICK_PAGES = 150;
const PAGE_TEXT_LIMIT = 3_500;
const PAGE_TEXT_PAGES = 45;
/**
 * Path-prefix sections are a fact table, so the only reason to bound them is
 * payload size on a site with thousands of one-off prefixes; the pack reports
 * how many sections it did not list.
 */
const PATH_GROUP_LIMIT = 60;
const QUERIES_PER_PAGE = 8;
/**
 * Crawl-to-crawl change detection is bounded by count, not by payload: the
 * newest crawls are compared one by one and anything older is compared at the
 * monthly granularity the trend already uses. A site crawled daily for 16 months
 * would otherwise put ~480 crawls' URL sets in memory to answer one question.
 */
const SITE_CHANGE_CRAWL_LIMIT = 40;
const SITE_CHANGE_RECENT_CRAWLS = 20;
const SITE_CHANGE_SAMPLES_RECENT = 15;
const SITE_CHANGE_SAMPLES_OLDER = 5;
const SITE_CHANGE_DETAIL_PAIRS = 10;
/**
 * A fingerprint attribute is reported as changed only above these moves; below
 * them a crawler or a template's ordinary variation would read as a relaunch.
 */
const FINGERPRINT_SHARE_FLOOR = 0.2;
const FINGERPRINT_MEDIAN_FLOOR = 0.25;
/**
 * When the number of stored pages moves this much between two crawls, the two
 * URL sets are not the same survey of the site: a crawl that discovered 40 URLs
 * one day and 500 the next added pages to its frontier, it did not see the site
 * publish 460.
 */
const COVERAGE_RATIO_FLOOR = 1.5;
const GA4_KEY_EVENT_LIMIT = 200;
const GA4_CHANNEL_LIMIT = 100;
const GA4_CHANNELS_KEPT = 12;
const AEO_OBSERVATION_LIMIT = 500;

/**
 * AI assistants have their own names in every analytics property; the list is
 * about products, not about a tenant. GA4's own default channel group already
 * carries "AI Assistant" for the major ones, so this only adds the source-level
 * check for the smaller ones and for properties that have not adopted it.
 */
const AI_REFERRER_SOURCES = [
  "chatgpt",
  "openai",
  "perplexity",
  "gemini",
  "copilot",
  "claude",
  "grok",
  "deepseek",
];

export type PackDb = {
  site: { findUnique: (args: unknown) => Promise<unknown> };
  keyword: { findMany: (args: unknown) => Promise<unknown> };
  page: { findMany: (args: unknown) => Promise<unknown> };
  crawl: { findFirst: (args: unknown) => Promise<unknown>; findMany: (args: unknown) => Promise<unknown> };
  auditPage: { findMany: (args: unknown) => Promise<unknown> };
  evidenceRecord: { findMany: (args: unknown) => Promise<unknown> };
  rawProviderResponse?: { findMany: (args: unknown) => Promise<unknown> };
  researchRun?: { findMany: (args: unknown) => Promise<unknown> };
  siteProfile: { findUnique: (args: unknown) => Promise<unknown> };
  monthlySiteReview?: { findFirst: (args: unknown) => Promise<unknown> };
  businessKnowledgeDocument?: { findUnique: (args: unknown) => Promise<unknown> };
};

export type KeywordRow = {
  query: string;
  date: Date;
  clicks: number;
  impressions: number;
  position: number;
  page: string;
};

export type PageRow = { url: string; date: Date; clicks: number; impressions: number; position: number };

type MonthTotals = { clicks: number; impressions: number };

export type MonthlyReviewPackInput = {
  projectId: string;
  siteId: string;
  /** Last day included. Data dated after it is never read. */
  cutoff: Date;
  db?: PackDb;
  /**
   * Where the Search Console history comes from.
   *
   * Default is the live API: the synced `Page` rows only reach back as far as
   * the sync worker's `daysBack` window, so a year-over-year trend built from
   * them would present a hole as a history. `"stored"` exists for offline tests
   * and for a tenant whose grant cannot be read; the pack reports which source
   * produced every figure either way.
   */
  gsc?: {
    source?: "live" | "stored";
    pageRows?: (range: { startDate: string; endDate: string }) => Promise<PageRow[]>;
    queryRows?: (range: { startDate: string; endDate: string }) => Promise<KeywordRow[]>;
    note?: string;
  };
  /** Injectable for tests and offline replays; defaults to the live GA4 API. */
  ga4?: {
    keyEventPages?: (range: { startDate: string; endDate: string }) => Promise<Array<{ pagePath: string; eventName: string; keyEvents: number; eventCount: number }>>;
    channelSources?: (range: { startDate: string; endDate: string }) => Promise<Array<{ channel: string; source: string; sessions: number; users: number }>>;
    note?: string;
  };
  /** The clock the crawl-history rule is applied at. Default: now. */
  now?: Date;
};

function dayKey(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function monthKey(value: Date): string {
  return value.toISOString().slice(0, 7);
}

function monthStart(month: string): Date {
  return new Date(`${month}-01T00:00:00.000Z`);
}

function nextMonth(month: string): string {
  const start = monthStart(month);
  start.setUTCMonth(start.getUTCMonth() + 1);
  return start.toISOString().slice(0, 7);
}

function lastDayOfMonth(month: string): Date {
  const start = monthStart(nextMonth(month));
  start.setUTCDate(start.getUTCDate() - 1);
  return start;
}

function round(value: number, places = 0): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname || "/";
  } catch {
    return url.startsWith("/") ? url : `/${url}`;
  }
}

/**
 * The comparison key for an initiative page: the shared same-site page identity
 * with the path in one case (the initiative stores paths and Search Console rows
 * are URLs). Query identity is preserved.
 */
function initiativePageKey(path: string): string {
  const identity = pageIdentity(path);
  if (!identity) return "/";
  const queryIndex = identity.indexOf("?");
  const pathname = (queryIndex >= 0 ? identity.slice(0, queryIndex) : identity).toLowerCase() || "/";
  const search = queryIndex >= 0 ? identity.slice(queryIndex) : "";
  return `${pathname}${search}`;
}

/**
 * The leading path segment, used only as a literal label for a section sum.
 * `/` is the root page; `/a/b/c` belongs to the group `/a`.
 */
export function pathGroupOf(path: string): string {
  const segment = path.split("/").filter(Boolean)[0];
  return segment ? `/${segment}` : "/";
}

/** The calendar months the trend covers, oldest first, ending at the cutoff month. */
export function trendMonths(cutoff: Date, count = TREND_MONTHS): string[] {
  const months: string[] = [];
  const end = new Date(Date.UTC(cutoff.getUTCFullYear(), cutoff.getUTCMonth(), 1));
  for (let index = count - 1; index >= 0; index -= 1) {
    const cursor = new Date(end);
    cursor.setUTCMonth(cursor.getUTCMonth() - index);
    months.push(cursor.toISOString().slice(0, 7));
  }
  return months;
}

function emptyTotals(): MonthTotals {
  return { clicks: 0, impressions: 0 };
}

/**
 * Monthly click and impression totals from page-level rows.
 *
 * A page×date read is the complete property total. A query-dimension read is
 * not: Google withholds anonymized queries, and a month can lose a third of the
 * rows it had the month before without losing a third of its clicks. Summing
 * page rows is what the owner sees in Search Console, so clicks and impressions
 * come from here, and only the per-query figures come from the query rows.
 */
function monthlyPageTotals(rows: PageRow[], months: string[]): Map<string, MonthTotals> {
  const totals = new Map<string, MonthTotals>();
  for (const month of months) totals.set(month, emptyTotals());
  for (const row of rows) {
    const bucket = totals.get(monthKey(row.date));
    if (!bucket) continue;
    bucket.clicks += row.clicks;
    bucket.impressions += row.impressions;
  }
  for (const [month, bucket] of totals) {
    totals.set(month, { clicks: round(bucket.clicks, 2), impressions: round(bucket.impressions, 2) });
  }
  return totals;
}

/**
 * Queries whose impression-weighted monthly position was 10 or better.
 *
 * Per-row positions are averages already; weighting by impressions is the same
 * arithmetic Google uses for a monthly average and is the only way the number is
 * reproducible from the rows. Query-level coverage varies month to month as
 * Google withholds more or fewer anonymized queries, so this figure is a signal
 * about rankings, not a share of the page totals.
 */
function monthlyTop10(rows: KeywordRow[], months: string[]): Map<string, number> {
  const perQuery = new Map<string, Map<string, { impressions: number; weighted: number }>>();
  const top10 = new Map<string, number>();
  for (const month of months) top10.set(month, 0);
  for (const row of rows) {
    const month = monthKey(row.date);
    if (!top10.has(month)) continue;
    const queryBuckets = perQuery.get(row.query) ?? new Map();
    const queryBucket = queryBuckets.get(month) ?? { impressions: 0, weighted: 0 };
    queryBucket.impressions += row.impressions;
    queryBucket.weighted += row.position * row.impressions;
    queryBuckets.set(month, queryBucket);
    perQuery.set(row.query, queryBuckets);
  }
  for (const queryBuckets of perQuery.values()) {
    for (const [month, bucket] of queryBuckets) {
      if (bucket.impressions > 0 && bucket.weighted / bucket.impressions <= 10) {
        top10.set(month, (top10.get(month) ?? 0) + 1);
      }
    }
  }
  return top10;
}

function monthSeries(pages: Map<string, MonthTotals>, top10: Map<string, number>, months: string[]) {
  return months.map((month) => {
    const bucket = pages.get(month) ?? emptyTotals();
    return {
      month,
      clicks: round(bucket.clicks, 2),
      impressions: round(bucket.impressions, 2),
      top10_queries: top10.get(month) ?? 0,
    };
  });
}

/**
 * The period total of a month series, added up once.
 *
 * A review says "this section earned N clicks over the year", and if the pack
 * holds only the monthly rows the model has to add them itself — which produces
 * a number the pack does not contain, and the citation check rejects it (rightly:
 * an unmatched figure cannot be told apart from an invented one). Summing the
 * same rows in code is arithmetic, and arithmetic is code's job.
 */
function seriesTotals(series: Array<{ clicks: number; impressions: number }>) {
  let clicks = 0;
  let impressions = 0;
  for (const month of series) {
    clicks += month.clicks;
    impressions += month.impressions;
  }
  return { clicks: round(clicks, 2), impressions: round(impressions, 2) };
}

type PageDay = { t: number; clicks: number; impressions: number; position: number };

function windowSum(days: PageDay[], startMs: number, endMs: number) {
  let clicks = 0;
  let impressions = 0;
  let weighted = 0;
  for (const day of days) {
    if (day.t < startMs || day.t > endMs) continue;
    clicks += day.clicks;
    impressions += day.impressions;
    weighted += day.position * day.impressions;
  }
  return {
    clicks,
    impressions,
    position: impressions > 0 ? round(weighted / impressions, 2) : null,
    /** Rows the window actually held; an empty window is not a comparison. */
    entries: days.filter((day) => day.t >= startMs && day.t <= endMs).length,
  };
}

function topQueriesForPage(
  rows: KeywordRow[],
  pageUrl: string,
  startMs: number,
  endMs: number
): Array<{ query: string; clicks: number; impressions: number; position: number }> {
  const buckets = new Map<string, { clicks: number; impressions: number; weighted: number }>();
  const targetKey = pageIdentity(pageUrl);
  if (!targetKey) return [];
  for (const row of rows) {
    if (typeof row.page !== "string" || pageIdentity(row.page) !== targetKey) continue;
    const t = row.date.getTime();
    if (t < startMs || t > endMs) continue;
    const bucket = buckets.get(row.query) ?? { clicks: 0, impressions: 0, weighted: 0 };
    bucket.clicks += row.clicks;
    bucket.impressions += row.impressions;
    bucket.weighted += row.position * row.impressions;
    buckets.set(row.query, bucket);
  }
  return [...buckets.entries()]
    .map(([query, bucket]) => ({
      query,
      clicks: bucket.clicks,
      impressions: bucket.impressions,
      position: bucket.impressions > 0 ? round(bucket.weighted / bucket.impressions, 2) : 0,
    }))
    .filter((row) => row.impressions > 0)
    .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions || a.query.localeCompare(b.query))
    .slice(0, QUERIES_PER_PAGE);
}

/**
 * The naming preference order, most specific first. A reviewer copying an
 * address should not have to know which field the list happened to pick, so the
 * choice is fixed here rather than "the first key that looks unique": `path` for
 * pages and movers, `group` for path groups, `segment` for segments, `month`
 * for month rows. A field that is not unique in the list is skipped, so the rule
 * is still "this names the element", never "this is always present".
 */
const LABEL_FIELDS = ["path", "group", "segment", "month", "query", "url", "key", "id", "name"] as const;

/**
 * Fields that could label a row of an array no single field names. `labelField`
 * refuses a field as soon as one of its values repeats, which leaves a list
 * like demand_trends rows ("freediving record" arrives from two providers)
 * with no name at all — so the analyst has no way to address the row it read.
 * These fields are used only for the per-leaf alias below, never published as
 * the array's name.
 */
function aliasLabelFields(entries: unknown[]): string[] {
  const objects = entries.filter(
    (entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object" && !Array.isArray(entry)
  );
  if (objects.length === 0) return [];
  if (objects.length !== entries.length) return [];
  const present = new Set(Object.keys(objects[0]!));
  return LABEL_FIELDS.filter((key) => {
    if (!present.has(key)) return false;
    return objects.every((entry) => {
      const value = entry[key];
      return typeof value === "string" && value.length > 0 && value.length <= 200;
    });
  });
}

function labelField(entries: unknown[]): string | null {
  if (entries.length === 0) return null;
  const objects = entries.filter(
    (entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object" && !Array.isArray(entry)
  );
  if (objects.length !== entries.length) return null;
  const present = new Set(Object.keys(objects[0]!));
  for (const key of LABEL_FIELDS) {
    if (!present.has(key)) continue;
    const values = objects.map((entry) => entry[key]);
    if (!values.every((value): value is string => typeof value === "string" && value.length > 0 && value.length <= 200)) continue;
    if (new Set(values).size !== values.length) continue;
    return key;
  }
  return null;
}

type CitationWalk = {
  citations: CitationIndex;
  /**
   * For every array whose rows are named rather than counted: the field that
   * names them. The field is data-dependent by necessity — `path` unless some
   * two rows share a path, then `url`; never `page`, which is a bare path on
   * GA4 lead pages and collides in intent with `path` — so it is published
   * instead of left for the reader to guess. A citation address that guesses
   * differently is rejected, and the rejection says which field this pack names
   * the array by.
   */
  labels: Record<string, string>;
};

/** A value the pack can be cited for: numbers, strings and booleans are facts. */
export type CitationValue = number | string | boolean;
export type CitationIndex = Record<string, CitationValue>;

const HTML_NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  deg: "\u00b0",
  plusmn: "\u00b1",
  middot: "\u00b7",
  times: "\u00d7",
  divide: "\u00f7",
  bull: "\u2022",
  hellip: "\u2026",
  ndash: "\u2013",
  mdash: "\u2014",
  lsquo: "\u2018",
  rsquo: "\u2019",
  sbquo: "\u201a",
  ldquo: "\u201c",
  rdquo: "\u201d",
  bdquo: "\u201e",
  laquo: "\u00ab",
  raquo: "\u00bb",
  lsaquo: "\u2039",
  rsaquo: "\u203a",
  euro: "\u20ac",
  pound: "\u00a3",
  yen: "\u00a5",
  cent: "\u00a2",
  curren: "\u00a4",
  sect: "\u00a7",
  para: "\u00b6",
  micro: "\u00b5",
  iexcl: "\u00a1",
  iquest: "\u00bf",
  ordf: "\u00aa",
  ordm: "\u00ba",
  sup1: "\u00b9",
  sup2: "\u00b2",
  sup3: "\u00b3",
  frac14: "\u00bc",
  frac12: "\u00bd",
  frac34: "\u00be",
  shy: "\u00ad",
  zwj: "\u200d",
  zwnj: "\u200c",
  lrm: "\u200e",
  rlm: "\u200f",
  ensp: "\u2002",
  emsp: "\u2003",
  thinsp: "\u2009",
  Aacute: "\u00c1",
  aacute: "\u00e1",
  Acirc: "\u00c2",
  acirc: "\u00e2",
  Agrave: "\u00c0",
  agrave: "\u00e0",
  Aring: "\u00c5",
  aring: "\u00e5",
  Atilde: "\u00c3",
  atilde: "\u00e3",
  Auml: "\u00c4",
  auml: "\u00e4",
  AElig: "\u00c6",
  aelig: "\u00e6",
  Ccedil: "\u00c7",
  ccedil: "\u00e7",
  Eacute: "\u00c9",
  eacute: "\u00e9",
  Ecirc: "\u00ca",
  ecirc: "\u00ea",
  Egrave: "\u00c8",
  egrave: "\u00e8",
  Euml: "\u00cb",
  euml: "\u00eb",
  Iacute: "\u00cd",
  iacute: "\u00ed",
  Icirc: "\u00ce",
  icirc: "\u00ee",
  Igrave: "\u00cc",
  igrave: "\u00ec",
  Iuml: "\u00cf",
  iuml: "\u00ef",
  Ntilde: "\u00d1",
  ntilde: "\u00f1",
  Oacute: "\u00d3",
  oacute: "\u00f3",
  Ocirc: "\u00d4",
  ocirc: "\u00f4",
  Ograve: "\u00d2",
  ograve: "\u00f2",
  Oslash: "\u00d8",
  oslash: "\u00f8",
  Otilde: "\u00d5",
  otilde: "\u00f5",
  Ouml: "\u00d6",
  ouml: "\u00f6",
  Uacute: "\u00da",
  uacute: "\u00fa",
  Ucirc: "\u00db",
  ucirc: "\u00fb",
  Ugrave: "\u00d9",
  ugrave: "\u00f9",
  Uuml: "\u00dc",
  uuml: "\u00fc",
  Yacute: "\u00dd",
  yacute: "\u00fd",
  yuml: "\u00ff",
  szlig: "\u00df",
  OElig: "\u0152",
  oelig: "\u0153",
  Scaron: "\u0160",
  scaron: "\u0161",
  Zcaron: "\u017d",
  zcaron: "\u017e",
  Yuml: "\u0178",
  fnof: "\u0192",
  circ: "\u02c6",
  tilde: "\u02dc",
  larr: "\u2190",
  uarr: "\u2191",
  rarr: "\u2192",
  darr: "\u2193",
  harr: "\u2194",
  nwarr: "\u2196",
  nearr: "\u2197",
  searr: "\u2198",
  swarr: "\u2199",
};

/**
 * Decode HTML character references once, as an encoding fact: a stored page
 * text or URL can spell the same character as `&#x27;`, `&#39;`, `&eacute;` or
 * `&amp;`, and a reader quoting it writes the character, not the reference.
 * Unknown names are left untouched and the decoded result is never rescanned,
 * so `&amp;lt;` stays the literal text `&lt;`.
 */
export function decodeHtmlCharacterReferences(value: string): string {
  return value.replace(/&(?:#([0-9]+)|#[xX]([0-9A-Fa-f]+)|([A-Za-z][A-Za-z0-9]+));/g, (match, dec, hex, name) => {
    if (typeof dec === "string" && dec.length > 0) {
      const codePoint = Number.parseInt(dec, 10);
      return codePoint >= 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : match;
    }
    if (typeof hex === "string" && hex.length > 0) {
      const codePoint = Number.parseInt(hex, 16);
      return codePoint >= 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : match;
    }
    if (typeof name === "string" && name.length > 0) {
      const decoded = HTML_NAMED_ENTITIES[name];
      return decoded ?? match;
    }
    return match;
  });
}

/**
 * The page identity of a URL used as a name in a citation address, or null
 * when the label is not an absolute http(s) URL.
 *
 * Only the origin's host scope and the pathname are a page's identity here:
 * query parameters and fragments are dropped because a tracking variant of the
 * same page (`?utm_source=…&amp;utm_medium=…`) is the same page. That is an
 * addressing fact, not a value check: the cited leaf still has to equal the
 * value the pack stores at the matched row.
 */
export function citationUrlIdentity(value: string): string | null {
  const decoded = decodeHtmlCharacterReferences(value.trim());
  if (!/^https?:\/\//i.test(decoded)) return null;
  try {
    const parsed = new URL(decoded);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    const authority = parsed.port ? `${host}:${parsed.port}` : host;
    const path = pageIdentity(parsed.pathname);
    if (!path) return null;
    return `${authority}${path}`;
  } catch {
    return null;
  }
}

/**
 * Every numeric/string/boolean leaf of the pack, keyed by its dotted path, plus the
 * field that names each named array.
 *
 * An array is also addressable by name. A position is not information the model
 * can see: to cite the fourth path group it has to count elements in a pack it
 * reads once, and a miscount yields a real number from the wrong place, which no
 * check can tell apart from an invented one. So when an array's elements share a
 * field that is unique within it (`group`, `month`, `url`, `path`, `segment`),
 * every leaf is also indexed as `trends.path_groups[group=/post].totals.clicks`.
 * Both forms read the same stored value, so the check stays an equality test;
 * only the address got more honest. Positional paths are still indexed.
 *
 * Only the first array on a path is named. A named element can contain another
 * array (a path group holds months), and naming that one too would give
 * `path_groups[group=/post].months[month=2026-11]` — true, but longer and no
 * easier to copy than the position the model can see in that row. Inside a named
 * element, position is used: `trends.path_groups[group=/post].months.11.clicks`.
 */

function walkCitations(pack: unknown): CitationWalk {
  const index: CitationIndex = {};
  const labels: Record<string, string> = {};
  const put = (path: string, value: CitationValue) => {
    index[path] = value;
  };
  const walk = (value: unknown, path: string, named: string, namedUsed: boolean) => {
    if (typeof value === "number") {
      if (Number.isFinite(value)) {
        put(path, value);
        if (named !== path) put(named, value);
      }
      return;
    }
    if (typeof value === "boolean") {
      put(path, value);
      if (named !== path) put(named, value);
      return;
    }
    if (typeof value === "string") {
      // Long prose (page text) is not a citation; everything else is, so a page
      // path or a query can be cited by the same mechanism as a click count.
      if (value.length <= 160) {
        put(path, value);
        if (named !== path) put(named, value);
      }
      return;
    }
    if (Array.isArray(value)) {
      const field = namedUsed ? null : labelField(value);
      if (field && path) labels[path] = field;
      // Rows of an array that no single field names are still addressable by a
      // field of their own whenever that field's value picks out the value
      // being cited. Two rows can share `query` and disagree on `product`, yet
      // both store the same `recentVolume`: citing the number through the
      // shared query is then exact, while citing `product` through it is not.
      // The alias is indexed leaf by leaf and only where every row carrying the
      // label agrees, so the check remains an equality test and an ambiguous
      // leaf stays uncited instead of silently taking one row's value.
      const aliasFields = field === null && !namedUsed && path ? aliasLabelFields(value) : [];
      const rowKeys: string[][] = [];
      value.forEach((entry, position) => {
        const label =
          field && entry && typeof entry === "object" ? (entry as Record<string, unknown>)[field] : undefined;
        const byName = typeof label === "string";
        const before = Object.keys(index).length;
        walk(
          entry,
          `${path}.${position}`,
          byName ? `${named}[${field}=${label}]` : `${named}.${position}`,
          namedUsed || byName
        );
        rowKeys.push(Object.keys(index).slice(before));
      });
      for (const aliasField of aliasFields) {
        const groups = new Map<string, number[]>();
        value.forEach((entry, position) => {
          const label = (entry as Record<string, unknown>)[aliasField];
          if (typeof label !== "string") return;
          const positions = groups.get(label) ?? [];
          positions.push(position);
          groups.set(label, positions);
        });
        for (const [label, positions] of groups) {
          const leaves = new Map<string, CitationValue>();
          const conflicting = new Set<string>();
          for (const position of positions) {
            const head = `${path}.${position}.`;
            for (const key of rowKeys[position] ?? []) {
              if (!key.startsWith(head)) continue;
              const suffix = key.slice(head.length);
              if (!suffix || conflicting.has(suffix)) continue;
              const stored = index[key]!;
              if (!leaves.has(suffix)) {
                leaves.set(suffix, stored);
              } else if (leaves.get(suffix) !== stored) {
                leaves.delete(suffix);
                conflicting.add(suffix);
              }
            }
          }
          for (const [suffix, stored] of leaves) {
            const alias = `${path}[${aliasField}=${label}].${suffix}`;
            if (!Object.prototype.hasOwnProperty.call(index, alias)) index[alias] = stored;
          }
        }
      }
      return;
    }
    if (value && typeof value === "object") {
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        walk(entry, path ? `${path}.${key}` : key, named ? `${named}.${key}` : key, namedUsed);
      }
    }
  };
  walk(pack, "", "", false);
  return { citations: index, labels };
}

/** The address index alone: every leaf of the pack, positional and by name. */
export function citationIndex(pack: unknown): CitationIndex {
  return walkCitations(pack).citations;
}

/** Which field names the rows of each named array, as the pack publishes it. */
export function citationLabels(pack: unknown): Record<string, string> {
  return walkCitations(pack).labels;
}

/**
 * Attach the address index and its label map to a finished pack. Both describe
 * the same walk, computed before either is attached so neither indexes the
 * other.
 */
export function finalizePack<T extends object>(
  pack: T
): T & { citation_labels: Record<string, string>; citations: CitationIndex } {
  const { citations, labels } = walkCitations(pack);
  return { ...pack, citation_labels: labels, citations };
}

/**
 * Resolve a citation path against the pack. Returns the value, or `undefined`
 * when the path does not exist, so the validator can distinguish "wrong number"
 * from "number from nowhere".
 *
 * A named row whose field is a URL can be cited by the page's canonical URL
 * (scheme + host + path, without a tracking query string or HTML escaping) when
 * the pack's stored label carries a UTM/query suffix such as
 * `?utm_source=…&amp;utm_medium=…`. That fallback is an address only and applies
 * only when exactly one row of the array matches that canonical URL; an exact
 * path always wins, and two rows sharing the canonical URL stay ambiguous.
 */
export function readCitation(citations: CitationIndex, path: string): CitationValue | undefined {
  if (Object.prototype.hasOwnProperty.call(citations, path)) return citations[path];
  const named = /^(.*)\[([A-Za-z_]+)=([^\]]*)\](\..+)$/.exec(path);
  if (!named) return undefined;
  const [, arrayPath, field, rawLabel, leaf] = named;
  if (!arrayPath || !field || !rawLabel || !leaf) return undefined;
  if (field !== "url" && field !== "path") return undefined;
  const wanted = citationUrlIdentity(rawLabel);
  if (!wanted) return undefined;
  const prefix = `${arrayPath}[${field}=`;
  const matchedLabels = new Set<string>();
  for (const key of Object.keys(citations)) {
    if (!key.startsWith(prefix) || !key.endsWith(leaf)) continue;
    const labelEnd = key.length - leaf.length - 1;
    if (labelEnd < prefix.length || key[labelEnd] !== "]") continue;
    const label = key.slice(prefix.length, labelEnd);
    if (citationUrlIdentity(label) === wanted) matchedLabels.add(label);
  }
  if (matchedLabels.size !== 1) return undefined;
  const [label] = matchedLabels;
  return citations[`${prefix}${label}]${leaf}`];
}

/**
 * Why a citation address did not resolve, and the address that would.
 *
 * Two cases, both facts about the pack rather than a judgement of the review:
 * an array is named by another field than the one the analyst used, or the
 * array has no name at all because a field's values repeat, in which case the
 * row is still addressable by position. The second case is what leaves an
 * analyst with a bare "is not a path" and no way to correct it in one repair
 * turn, so the hint names the exact positional addresses that carry the value
 * it used.
 */
export function citationAddressHint(
  cite: string,
  citations: CitationIndex,
  labels: Record<string, string> | undefined
): string | null {
  const match = /^(.*)\[([A-Za-z_]+)=([^\]]*)\](.*)$/.exec(cite);
  if (!match) return null;
  const [, arrayPath, field, rawLabel, leaf] = match;
  if (!arrayPath || !field) return null;
  const names = labels?.[arrayPath];
  if (names && names !== field) {
    return `this pack names ${arrayPath} rows by \`${names}\`, not \`${field}\` (see citation_labels), so the address is \`${arrayPath}[${names}=…]\``;
  }
  if (names === field) return null;
  // Unnamed array: the row is addressable by its position. Find the positions
  // that carry the label the analyst used, mirroring how the walk indexes a
  // row's own fields.
  const positions: number[] = [];
  const keyed = new Map<string, string>();
  for (const key of Object.keys(citations)) {
    const head = `${arrayPath}.`;
    if (!key.startsWith(head)) continue;
    if (!key.endsWith(`.${field}`)) continue;
    const middle = key.slice(head.length, key.length - field.length - 1);
    if (!/^\d+$/.test(middle)) continue;
    keyed.set(middle, key);
  }
  for (const [middle, key] of keyed) {
    if (String(citations[key]) === rawLabel) positions.push(Number(middle));
  }
  if (positions.length === 0) return null;
  const shown = positions
    .slice(0, 3)
    .map((position) => `\`${arrayPath}.${position}${leaf}\``)
    .join(", ");
  const more = positions.length > 3 ? ` and ${positions.length - 3} more` : "";
  return `this pack names no rows of ${arrayPath} (the \`${field}\` value repeats), so cite the row by position: ${shown}${more}`;
}

async function chunkedRows<T>(
  fetchPage: (from: Date, to: Date) => Promise<T[]>,
  from: Date,
  to: Date
): Promise<T[]> {
  const rows: T[] = [];
  let cursor = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 1));
  while (cursor <= to) {
    const end = lastDayOfMonth(monthKey(cursor));
    const upper = end > to ? to : end;
    rows.push(...(await fetchPage(cursor, upper)));
    cursor = new Date(monthStart(nextMonth(monthKey(cursor))));
  }
  return rows;
}

export type MonthlyReviewPack = Awaited<ReturnType<typeof buildMonthlyReviewPack>>;

/** One stored crawl, as the change timeline needs it. */
type CrawlRow = { id: string; finishedAt: Date | null; pagesFound: number; maxPages: number };

/** The stored attributes of one crawled page that the fingerprint reads. */
type CrawlPageRow = {
  crawlId: string;
  url: string;
  statusCode: number;
  redirectUrl: string | null;
  contentHash: string | null;
  wordCount: number;
  byteSize: number;
  internalLinks: number;
  imageCount: number;
  imagesMissingAlt: number;
  responseTimeMs: number;
  robotsMeta: string | null;
  hreflangTags: unknown;
  hasSchema: boolean;
  title: string | null;
  description: string | null;
  canonical: string | null;
  indexable: boolean;
  h1Count: number;
};

function median(value: number[]): number | null {
  if (value.length === 0) return null;
  const sorted = [...value].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
}

function isRedirect(page: Pick<CrawlPageRow, "statusCode" | "redirectUrl">): boolean {
  return (page.statusCode >= 300 && page.statusCode < 400) || Boolean(page.redirectUrl);
}

/**
 * What the crawl's stored attributes say about how the pages were produced.
 *
 * This is a proxy, not a platform detector: the stored crawl carries no raw
 * HTML, no response headers and no generator meta tag, so a relaunch can only
 * be seen as these attributes moving together — hreflang appearing, robots meta
 * vanishing, byte size collapsing, schema coverage jumping. That is enough to
 * place a change in time and say it was a templating change; it is not enough to
 * name the platform, and the pack says so rather than guessing.
 */
function crawlFingerprint(crawl: CrawlRow, rows: CrawlPageRow[]) {
  const total = rows.length;
  const shareOf = (count: number) => (total > 0 ? round(count / total, 3) : 0);
  const count = (predicate: (page: CrawlPageRow) => boolean) => rows.filter(predicate).length;
  return {
    crawl_id: crawl.id,
    date: crawl.finishedAt ? dayKey(crawl.finishedAt) : null,
    pages: total,
    capped: total >= crawl.maxPages || crawl.pagesFound >= crawl.maxPages,
    share: {
      robots_meta: shareOf(count((page) => Boolean(page.robotsMeta && page.robotsMeta.trim()))),
      hreflang: shareOf(count((page) => Array.isArray(page.hreflangTags) && page.hreflangTags.length > 0)),
      schema: shareOf(count((page) => page.hasSchema)),
      description: shareOf(count((page) => Boolean(page.description && page.description.trim()))),
      canonical: shareOf(count((page) => Boolean(page.canonical))),
      indexable: shareOf(count((page) => page.indexable)),
      h1: shareOf(count((page) => page.h1Count > 0)),
      content_hash: shareOf(count((page) => Boolean(page.contentHash))),
    },
    median: {
      word_count: round(median(rows.map((page) => page.wordCount)) ?? 0),
      byte_size: round(median(rows.map((page) => page.byteSize)) ?? 0),
      internal_links: round(median(rows.map((page) => page.internalLinks)) ?? 0),
      image_count: round(median(rows.map((page) => page.imageCount)) ?? 0),
      response_time_ms: round(median(rows.map((page) => page.responseTimeMs)) ?? 0),
    },
  };
}

function fingerprintChanges(
  from: ReturnType<typeof crawlFingerprint>,
  to: ReturnType<typeof crawlFingerprint>
): Array<{ attribute: string; from: number; to: number; unit: "share_of_pages" | "median" }> {
  const changes: Array<{ attribute: string; from: number; to: number; unit: "share_of_pages" | "median" }> = [];
  for (const key of Object.keys(from.share) as Array<keyof typeof from.share>) {
    const before = from.share[key];
    const after = to.share[key];
    if (Math.abs(after - before) >= FINGERPRINT_SHARE_FLOOR) {
      changes.push({ attribute: key, from: before, to: after, unit: "share_of_pages" });
    }
  }
  for (const key of Object.keys(from.median) as Array<keyof typeof from.median>) {
    const before = from.median[key];
    const after = to.median[key];
    const moved = before > 0 ? Math.abs(after - before) / before >= FINGERPRINT_MEDIAN_FLOOR : after > 0;
    if (moved) changes.push({ attribute: key, from: before, to: after, unit: "median" });
  }
  return changes;
}

/**
 * The crawls the timeline compares.
 *
 * Every crawl that fits is compared. Past the bound, the newest crawls keep
 * their one-by-one comparison and everything older is probed once per calendar
 * month, which is the granularity the traffic trend is drawn at: a change in
 * July needs a July pair, not every daily pair of that July. The dropped count
 * is reported, and every pair repeats its own two dates, so no reader has to
 * infer an interval the pack did not measure.
 */
function selectChangeCrawls(crawls: CrawlRow[]): { kept: CrawlRow[]; dropped: number } {
  if (crawls.length <= SITE_CHANGE_CRAWL_LIMIT) return { kept: crawls, dropped: 0 };
  const recent = crawls.slice(-SITE_CHANGE_RECENT_CRAWLS);
  const older = crawls.slice(0, crawls.length - SITE_CHANGE_RECENT_CRAWLS);
  const perMonth = new Map<string, CrawlRow>();
  for (const crawl of older) {
    if (!crawl.finishedAt) continue;
    // Ascending input, so the last crawl written for a month is the one kept.
    perMonth.set(monthKey(crawl.finishedAt), crawl);
  }
  const kept = [...perMonth.values(), ...recent].sort(
    (a, b) => (a.finishedAt?.getTime() ?? 0) - (b.finishedAt?.getTime() ?? 0)
  );
  return { kept, dropped: crawls.length - kept.length };
}

/**
 * Site changes, derived from the crawls already stored.
 *
 * No manual change log and no per-tenant configuration: what can be known is
 * what two stored crawls differ in, and the dates are the crawls' own. The
 * section reports counts and dates only; whether a change explains a traffic
 * break is the analyst's judgement.
 */
async function buildSiteChanges(input: {
  client: PackDb;
  siteId: string;
  windowStart: Date;
  cutoff: Date;
  now: Date;
  truncations: Array<{ what: string; kept: number; dropped: number | null }>;
}) {
  const { client, siteId, windowStart, cutoff, truncations } = input;
  const crawls = (await client.crawl.findMany({
    where: { siteId, status: "COMPLETED", finishedAt: { gte: windowStart, lte: cutoff } },
    orderBy: { finishedAt: "asc" },
    select: { id: true, finishedAt: true, pagesFound: true, maxPages: true },
  })) as CrawlRow[];
  // Only crawls the history keeps pages for are compared, chosen by the rule and
  // not by which rows happen to be stored, so the section is the same before and
  // after a prune. The rule is applied no earlier than the month after the
  // cutoff: by then every crawl the section compares is one the prune keeps.
  const asOf = new Date(
    Math.max(input.now.getTime(), Date.UTC(cutoff.getUTCFullYear(), cutoff.getUTCMonth() + 1, 1))
  );
  const keptIds = keptCrawlIds(
    crawls.map((crawl) => ({ id: crawl.id, status: "COMPLETED", finishedAt: crawl.finishedAt })),
    asOf
  );
  const withPages = crawls.filter((crawl) => keptIds.has(crawl.id));
  const summaryOnly = crawls.length - withPages.length;

  const unavailable = [
    {
      what: "raw_html",
      note: "The crawl stores extracted text, not the HTML document, so a template marker or a generator meta tag cannot be read or compared.",
    },
    {
      what: "response_headers",
      note: "Status codes are stored; response headers, server software and CDN headers are not, so a host or platform move cannot be shown from headers.",
    },
    {
      what: "generator_meta",
      note: "No generator or framework meta tag is stored, so the CMS or builder is never named by the pack.",
    },
    {
      what: "deploy_or_release_events",
      note: "CrawlSEO stores no deployment, release or cutover event for a site, so a change is only ever visible as a difference between two crawls, never as a dated deploy.",
    },
    {
      what: "manual_change_log",
      note: "There is no hand-maintained change log by design; a change the crawler did not see is not in this section.",
    },
  ];

  if (crawls.length === 0) {
    return {
      status: "unavailable" as const,
      basis:
        "Site changes are derived from consecutive stored crawls; this section reports counts and dates only and never decides what caused a traffic break.",
      crawls_in_window: 0,
      unavailable,
      pairs: [],
      note:
        "No completed crawl of the period is stored, so no site change can be measured. The review must say that, and must not explain a traffic break with a change it cannot see.",
    };
  }

  const { kept, dropped } = selectChangeCrawls(withPages);
  if (dropped > 0) {
    truncations.push({ what: "site_changes.crawls", kept: kept.length, dropped });
  }

  const rows = (await client.auditPage.findMany({
    where: { crawlId: { in: kept.map((crawl) => crawl.id) } },
    select: {
      crawlId: true,
      url: true,
      statusCode: true,
      redirectUrl: true,
      contentHash: true,
      wordCount: true,
      byteSize: true,
      internalLinks: true,
      imageCount: true,
      imagesMissingAlt: true,
      responseTimeMs: true,
      robotsMeta: true,
      hreflangTags: true,
      hasSchema: true,
      title: true,
      description: true,
      canonical: true,
      indexable: true,
      h1Count: true,
    },
  })) as CrawlPageRow[];

  const rowsByCrawl = new Map<string, CrawlPageRow[]>();
  for (const row of rows) {
    const bucket = rowsByCrawl.get(row.crawlId) ?? [];
    bucket.push(row);
    rowsByCrawl.set(row.crawlId, bucket);
  }

  const fingerprintOf = (crawl: CrawlRow) => crawlFingerprint(crawl, rowsByCrawl.get(crawl.id) ?? []);
  const pairCount = Math.max(kept.length - 1, 0);
  const pairs: Array<Record<string, unknown>> = [];

  for (let index = 1; index < kept.length; index += 1) {
    const fromCrawl = kept[index - 1]!;
    const toCrawl = kept[index]!;
    const fromRows = rowsByCrawl.get(fromCrawl.id) ?? [];
    const toRows = rowsByCrawl.get(toCrawl.id) ?? [];
    const fromByUrl = new Map(fromRows.map((page) => [pageIdentity(page.url), page]));
    const toByUrl = new Map(toRows.map((page) => [pageIdentity(page.url), page]));

    const addedRows = toRows.filter((page) => !fromByUrl.has(pageIdentity(page.url)));
    const removedRows = fromRows.filter((page) => !toByUrl.has(pageIdentity(page.url)));
    const added = addedRows.map((page) => page.url);
    const removed = removedRows.map((page) => page.url);
    const shared = toRows.flatMap((page) => {
      const before = fromByUrl.get(pageIdentity(page.url));
      return before ? [{ page, before }] : [];
    });
    const statusChanged = shared.filter(({ before, page }) => before.statusCode !== page.statusCode);
    const nowRedirecting = shared.filter(({ before, page }) => isRedirect(page) && !isRedirect(before));
    const contentChanged = shared.filter(({ before, page }) =>
      Boolean(page.contentHash && before.contentHash && page.contentHash !== before.contentHash)
    );

    const fromPrint = fingerprintOf(fromCrawl);
    const toPrint = fingerprintOf(toCrawl);
    /** Newest pairs get readable samples; older ones keep the counts and a short sample. */
    const detail = index > pairCount - SITE_CHANGE_DETAIL_PAIRS;
    const sampleLimit = detail ? SITE_CHANGE_SAMPLES_RECENT : SITE_CHANGE_SAMPLES_OLDER;

    const capped = fromPrint.capped || toPrint.capped;
    const coverageRatio = toRows.length / Math.max(fromRows.length, 1);
    const coverageMoved = coverageRatio >= COVERAGE_RATIO_FLOOR || coverageRatio <= 1 / COVERAGE_RATIO_FLOOR;
    const notes: string[] = [];
    if (capped) {
      const which = fromPrint.capped ? "the earlier crawl" : "the later crawl";
      notes.push(
        `${which} reached its page cap (${fromPrint.capped ? fromCrawl.maxPages : toCrawl.maxPages} pages), so the stored URL set is not the whole site`
      );
    }
    if (coverageMoved && !capped) {
      notes.push(
        `the crawl stored ${fromRows.length} pages and then ${toRows.length}, which is as likely to be the crawler reaching more of the site as the site publishing or deleting that many pages`
      );
    }
    if (fromCrawl.maxPages !== toCrawl.maxPages) {
      notes.push(`the two crawls ran with different page caps (${fromCrawl.maxPages} and ${toCrawl.maxPages})`);
    }

    pairs.push({
      from: { crawl_id: fromCrawl.id, date: fromPrint.date, pages: fromRows.length, capped: fromPrint.capped },
      to: { crawl_id: toCrawl.id, date: toPrint.date, pages: toRows.length, capped: toPrint.capped },
      days_apart:
        fromCrawl.finishedAt && toCrawl.finishedAt
          ? round((toCrawl.finishedAt.getTime() - fromCrawl.finishedAt.getTime()) / (24 * 60 * 60 * 1000), 2)
          : null,
      added: added.length,
      removed: removed.length,
      status_changed: statusChanged.length,
      now_redirecting: nowRedirecting.length,
      content_changed: contentChanged.length,
      url_set_comparable: !capped && !coverageMoved,
      url_set_note: notes.length > 0 ? `${notes.join("; ")}.` : null,
      fingerprint_changes: fingerprintChanges(fromPrint, toPrint),
      sample_limit: sampleLimit,
      added_sample: added.slice(0, sampleLimit).map(pathOf),
      removed_sample: removed.slice(0, sampleLimit).map(pathOf),
      status_changed_sample: statusChanged.slice(0, sampleLimit).map(({ before, page }) => ({
        path: pathOf(page.url),
        was: before.statusCode,
        now: page.statusCode,
      })),
      redirect_sample: nowRedirecting.slice(0, sampleLimit).map(({ page }) => ({
        path: pathOf(page.url),
        redirects_to: page.redirectUrl ?? null,
      })),
      content_changed_sample: contentChanged.slice(0, sampleLimit).map(({ page }) => pathOf(page.url)),
    });
  }

  const firstCrawl = kept[0]!;
  const lastCrawl = kept[kept.length - 1]!;
  const coversPeriodStart =
    firstCrawl.finishedAt !== null && firstCrawl.finishedAt.getTime() <= windowStart.getTime() + 24 * 60 * 60 * 1000;
  const firstCrawlPrint = fingerprintOf(firstCrawl);

  return {
    status: kept.length >= 2 ? ("ready" as const) : ("single_crawl" as const),
    basis:
      "Site changes are the differences between consecutive stored crawls of the period: which URLs appeared, which disappeared, which changed status, which started redirecting, which changed body text, and how the stored attribute fingerprint (robots meta, hreflang, schema, description, canonical, indexable, H1 presence, content hash, and the medians of word count, byte size, internal links, images and response time) moved. A pair's two dates bracket a change; they do not date the deploy, and a change below the fingerprint floors is not reported.",
    available_attributes: [
      "url",
      "status_code",
      "redirect_url",
      "content_hash",
      "word_count",
      "byte_size",
      "internal_links",
      "image_count",
      "images_missing_alt",
      "response_time_ms",
      "robots_meta",
      "hreflang_tags",
      "has_schema",
      "title",
      "description",
      "canonical",
      "indexable",
      "h1_count",
    ],
    unavailable,
    crawls_in_window: crawls.length,
    crawls_with_pages: withPages.length,
    crawls_compared: kept.length,
    crawl_selection_note:
      (summaryOnly > 0
        ? `${summaryOnly} crawls of the period keep only their summary row: crawl history keeps pages for every crawl of the last two calendar months and for the first and last crawl of each older month. `
        : "") +
      (dropped > 0
        ? `${dropped} older crawls were not compared one by one; the newest ${SITE_CHANGE_RECENT_CRAWLS} crawls were, and each earlier calendar month is probed by its last crawl.`
        : summaryOnly > 0
          ? "Every crawl with stored pages is compared with the next one."
          : "Every completed crawl of the period is compared with the next one."),
    covers_period_start: coversPeriodStart,
    first_crawl: { crawl_id: firstCrawl.id, date: firstCrawlPrint.date, pages: firstCrawlPrint.pages },
    last_crawl: { crawl_id: lastCrawl.id, date: dayKey(lastCrawl.finishedAt ?? cutoff), pages: (rowsByCrawl.get(lastCrawl.id) ?? []).length },
    pairs,
    note:
      (coversPeriodStart
        ? ""
        : `The first compared crawl is ${firstCrawlPrint.date}, after the period started, so a change between the period start and that date has no baseline here and must be reported as unmeasured rather than as unchanged. `) +
      "Counts and dates are facts from the crawls; whether a change explains a traffic break is a judgement the review must make and state, and a pair whose url_set_comparable is false cannot support an added or removed claim on its own.",
  };
}

export async function buildMonthlyReviewPack(input: MonthlyReviewPackInput) {
  const client = (input.db ?? (defaultDb as unknown as PackDb)) as PackDb;
  const cutoff = new Date(Date.UTC(input.cutoff.getUTCFullYear(), input.cutoff.getUTCMonth(), input.cutoff.getUTCDate(), 23, 59, 59, 999));
  const months = trendMonths(cutoff);
  const windowStart = monthStart(months[0]!);
  /**
   * A dropped count is only knowable when the source says how many there were.
   * GA4 and the evidence table are read with a limit and do not, so `null` says
   * "at least the kept count, more may exist" instead of a false zero.
   */
  const truncations: Array<{ what: string; kept: number; dropped: number | null }> = [];

  const site = (await client.site.findUnique({
    where: { id: input.siteId },
    select: { id: true, domain: true, projectId: true, gscProperty: true },
  })) as { id: string; domain: string; projectId: string | null; gscProperty: string | null } | null;
  if (!site) throw new Error("Site not found");
  if (!site.projectId || site.projectId !== input.projectId) {
    throw new Error("Site does not belong to the requested project");
  }

  const taxonomy = await loadTopicTaxonomy(client as never, input.siteId);
  const rules: TopicPageTypeRule[] = taxonomy?.pageTypeRules ?? [];
  // The owner's accepted brandscript is trusted business context. An AI draft
  // is carried only as a draft story, unconfirmed; never as an owner fact.
  const brandscriptStory = await readBrandscriptStory(client as never, site.projectId);

  // --- Search Console history ----------------------------------------------
  // Live by default. The sync worker stores only its own `daysBack` window, so
  // a trend built from stored rows begins where sync began and shows a flat
  // zero before it — a hole the analyst would read as a history. The stored
  // rows stay as the fallback when the grant cannot be read, and `coverage`
  // names the source that produced every figure either way.
  const gscRange = { startDate: dayKey(windowStart), endDate: dayKey(cutoff) };
  const readStoredHistory = async () => ({
    keywords: await chunkedRows<KeywordRow>(
      (from, to) =>
        client.keyword.findMany({
          where: { siteId: input.siteId, date: { gte: from, lte: to } },
          orderBy: [{ date: "asc" }, { page: "asc" }, { query: "asc" }],
          select: { query: true, date: true, clicks: true, impressions: true, position: true, page: true },
        }) as Promise<KeywordRow[]>,
      windowStart,
      cutoff
    ),
    pages: await chunkedRows<PageRow>(
      (from, to) =>
        client.page.findMany({
          where: { siteId: input.siteId, date: { gte: from, lte: to } },
          orderBy: [{ date: "asc" }, { url: "asc" }],
          select: { url: true, date: true, clicks: true, impressions: true, position: true },
        }) as Promise<PageRow[]>,
      windowStart,
      cutoff
    ),
  });
  const readLiveHistory = async () => ({
    pages: input.gsc?.pageRows
      ? await input.gsc.pageRows(gscRange)
      : await liveGscPageRows(input.projectId, input.siteId, gscRange),
    keywords: input.gsc?.queryRows
      ? await input.gsc.queryRows(gscRange)
      : await liveGscQueryRows(input.projectId, input.siteId, gscRange),
  });

  let keywordRows: KeywordRow[] = [];
  let pageRows: PageRow[] = [];
  let gscSource: "live" | "stored" = "stored";
  let gscError: string | null = null;
  if ((input.gsc?.source ?? "live") === "live") {
    try {
      const history = await readLiveHistory();
      keywordRows = history.keywords;
      pageRows = history.pages;
      gscSource = "live";
    } catch (error) {
      gscError = error instanceof Error ? error.message.slice(0, 200) : "Search Console read failed";
      const history = await readStoredHistory();
      keywordRows = history.keywords;
      pageRows = history.pages;
    }
  } else {
    const history = await readStoredHistory();
    keywordRows = history.keywords;
    pageRows = history.pages;
  }

  // A reader is untrusted about the window: nothing dated after the cutoff is
  // ever used, so a review cannot see what was fixed after the month it reviews.
  const inWindow = (value: Date) => value.getTime() >= windowStart.getTime() && value.getTime() <= cutoff.getTime();
  keywordRows = keywordRows.filter((row) => inWindow(row.date));
  pageRows = pageRows.filter((row) => inWindow(row.date));
  // Live Search Console responses and database reads do not promise an order.
  // Canonicalise it here so two runs over the same data hand the analyst byte-
  // identical rows (same dates, pages, queries) before any aggregation.
  keywordRows.sort(
    (a, b) =>
      a.date.getTime() - b.date.getTime() ||
      (a.page ?? "").localeCompare(b.page ?? "") ||
      a.query.localeCompare(b.query)
  );
  pageRows.sort(
    (a, b) => a.date.getTime() - b.date.getTime() || a.url.localeCompare(b.url)
  );

  // What the window actually holds. The trend is drawn for all 16 months; a
  // month with no rows is a gap the analyst must see, not a zero it can average.
  const gscDays = new Set(pageRows.map((row) => dayKey(row.date)));
  const gscFirstDay = pageRows.length
    ? dayKey(pageRows.reduce((min, row) => (row.date < min ? row.date : min), pageRows[0]!.date))
    : null;
  const gscLastDay = pageRows.length
    ? dayKey(pageRows.reduce((max, row) => (row.date > max ? row.date : max), pageRows[0]!.date))
    : null;
  const monthsWithData = months.filter((month) => pageRows.some((row) => monthKey(row.date) === month)).length;

  // --- Trends: whole site, then by the model's page types ------------------
  const siteMonths = monthlyPageTotals(pageRows, months);
  const siteTop10 = monthlyTop10(keywordRows, months);

  const urlSegment = new Map<string, TopicPageType>();
  const pathSegment = new Map<string, TopicPageType>();
  for (const row of pageRows) {
    const key = pageIdentity(row.url);
    if (urlSegment.has(key)) continue;
    const path = pathOf(row.url);
    const type = pageType(path, rules);
    urlSegment.set(key, type);
    if (!pathSegment.has(path)) pathSegment.set(path, type);
  }
  const segmentPageRows = new Map<TopicPageType, PageRow[]>();
  for (const row of pageRows) {
    const type = pageType(pathOf(row.url), rules);
    const bucket = segmentPageRows.get(type) ?? [];
    bucket.push(row);
    segmentPageRows.set(type, bucket);
  }
  const segmentQueryRows = new Map<TopicPageType, KeywordRow[]>();
  for (const row of keywordRows) {
    const type = row.page ? urlSegment.get(pageIdentity(row.page)) ?? pathSegment.get(pathOf(row.page)) ?? "other" : "other";
    const bucket = segmentQueryRows.get(type) ?? [];
    bucket.push(row);
    segmentQueryRows.set(type, bucket);
  }

  // Counting pages needs each page's total, not the daily rows; fold them once.
  const pageClicksBySegment = new Map<TopicPageType, { pages: number; pagesWithClicks: number; clicks: number }>();
  const pageTotals = new Map<string, { clicks: number; impressions: number }>();
  for (const row of pageRows) {
    const bucket = pageTotals.get(row.url) ?? { clicks: 0, impressions: 0 };
    bucket.clicks += row.clicks;
    bucket.impressions += row.impressions;
    pageTotals.set(row.url, bucket);
  }
  for (const [url, totals] of pageTotals) {
    const type = pageType(pathOf(url), rules);
    const entry = pageClicksBySegment.get(type) ?? { pages: 0, pagesWithClicks: 0, clicks: 0 };
    entry.pages += 1;
    entry.clicks += totals.clicks;
    if (totals.clicks > 0) entry.pagesWithClicks += 1;
    pageClicksBySegment.set(type, entry);
  }

  const segments = [...new Set<TopicPageType>([...segmentQueryRows.keys(), ...pageClicksBySegment.keys()])]
    .map((type) => {
      const stats = pageClicksBySegment.get(type) ?? { pages: 0, pagesWithClicks: 0, clicks: 0 };
      const series = monthSeries(
        monthlyPageTotals(segmentPageRows.get(type) ?? [], months),
        monthlyTop10(segmentQueryRows.get(type) ?? [], months),
        months
      );
      return {
        segment: type,
        assigned_pages: stats.pages,
        pages_with_clicks: stats.pagesWithClicks,
        totals: seriesTotals(series),
        months: series,
      };
    })
    .sort((a, b) => a.segment.localeCompare(b.segment));

  const unassigned = pageClicksBySegment.get("other") ?? { pages: 0, pagesWithClicks: 0, clicks: 0 };
  const assignedPages = [...pageClicksBySegment.entries()].filter(([type]) => type !== "other" && type !== "home");
  const unassignedShare =
    assignedPages.reduce((sum, [, entry]) => sum + entry.pages, 0) + unassigned.pages > 0
      ? round(
          unassigned.pages /
            (assignedPages.reduce((sum, [, entry]) => sum + entry.pages, 0) + unassigned.pages),
          3
        )
      : 0;

  // --- Path groups: the site's own URL sections, summed ---------------------
  // The first path segment is a stored fact, not a classification: `/post` and
  // `/real-estate-listings` are the prefixes the publisher chose. Summing a
  // prefix is arithmetic, so the analyst can say "this section fell" and cite a
  // number instead of adding pages up itself and guessing. No rule here decides
  // what a section *is* — the label is the literal prefix.
  const groupPages = new Map<string, PageRow[]>();
  const groupQueries = new Map<string, KeywordRow[]>();
  for (const row of pageRows) {
    const group = pathGroupOf(pathOf(row.url));
    const bucket = groupPages.get(group) ?? [];
    bucket.push(row);
    groupPages.set(group, bucket);
  }
  for (const row of keywordRows) {
    if (!row.page) continue;
    const group = pathGroupOf(pathOf(row.page));
    const bucket = groupQueries.get(group) ?? [];
    bucket.push(row);
    groupQueries.set(group, bucket);
  }
  const groupCounts = new Map<string, { pages: number; pagesWithClicks: number }>();
  for (const [group, rows] of groupPages) {
    const urls = new Map<string, number>();
    for (const row of rows) urls.set(row.url, (urls.get(row.url) ?? 0) + row.clicks);
    groupCounts.set(group, {
      pages: urls.size,
      pagesWithClicks: [...urls.values()].filter((clicks) => clicks > 0).length,
    });
  }
  const rankGroup = (group: string) => groupPages.get(group)?.reduce((sum, row) => sum + row.clicks, 0) ?? 0;
  const allGroups = [...groupPages.keys()].sort((a, b) => rankGroup(b) - rankGroup(a) || a.localeCompare(b));
  if (allGroups.length > PATH_GROUP_LIMIT) {
    truncations.push({ what: "trends.path_groups", kept: PATH_GROUP_LIMIT, dropped: allGroups.length - PATH_GROUP_LIMIT });
  }
  const pathGroups = allGroups.slice(0, PATH_GROUP_LIMIT).map((group) => {
    const counts = groupCounts.get(group) ?? { pages: 0, pagesWithClicks: 0 };
    const series = monthSeries(
      monthlyPageTotals(groupPages.get(group) ?? [], months),
      monthlyTop10(groupQueries.get(group) ?? [], months),
      months
    );
    return {
      group,
      pages: counts.pages,
      pages_with_clicks: counts.pagesWithClicks,
      totals: seriesTotals(series),
      months: series,
    };
  });

  // --- Movers: last 90 days against the best 90 days before it -------------
  const cutoffMs = Date.UTC(cutoff.getUTCFullYear(), cutoff.getUTCMonth(), cutoff.getUTCDate());
  const currentStartMs = cutoffMs - (MOVER_WINDOW_DAYS - 1) * 24 * 60 * 60 * 1000;
  const baselineEndMs = currentStartMs - 24 * 60 * 60 * 1000;
  const byUrl = new Map<string, PageDay[]>();
  for (const row of pageRows) {
    const list = byUrl.get(row.url) ?? [];
    list.push({ t: row.date.getTime(), clicks: row.clicks, impressions: row.impressions, position: row.position });
    byUrl.set(row.url, list);
  }

  type Mover = {
    url: string;
    path: string;
    segment: TopicPageType;
    baseline_clicks: number;
    baseline_window: { start: string; end: string } | null;
    current_clicks: number;
    current_window: { start: string; end: string };
    delta_clicks: number;
    baseline_impressions: number;
    current_impressions: number;
    position_then: number | null;
    position_now: number | null;
    top_queries_then: ReturnType<typeof topQueriesForPage>;
    top_queries_now: ReturnType<typeof topQueriesForPage>;
  };

  const movers: Mover[] = [];
  for (const [url, days] of byUrl) {
    const current = windowSum(days, currentStartMs, cutoffMs);
    let best = {
      clicks: 0,
      impressions: 0,
      position: null as number | null,
      startMs: baselineEndMs,
      endMs: baselineEndMs,
      found: false,
    };
    for (let endMs = baselineEndMs; endMs - (MOVER_WINDOW_DAYS - 1) * 24 * 60 * 60 * 1000 >= windowStart.getTime(); endMs -= MOVER_BASELINE_STRIDE_DAYS * 24 * 60 * 60 * 1000) {
      const startMs = endMs - (MOVER_WINDOW_DAYS - 1) * 24 * 60 * 60 * 1000;
      const sum = windowSum(days, startMs, endMs);
      // A window with no row at all is not a comparison period; naming its dates
      // would claim the page was measured then, when Google reported nothing.
      if (sum.entries === 0) continue;
      if (!best.found || sum.clicks > best.clicks || (sum.clicks === best.clicks && sum.impressions > best.impressions)) {
        best = { ...sum, startMs, endMs, found: true };
      }
    }
    if (best.clicks === 0 && current.clicks === 0) continue;
    movers.push({
      url,
      path: pathOf(url),
      segment: pageType(pathOf(url), rules),
      baseline_clicks: best.clicks,
      // A page with no earlier clicks has no baseline window to name; reporting
      // the empty range as if it were the comparison would invent a date.
      baseline_window: best.found ? { start: dayKey(new Date(best.startMs)), end: dayKey(new Date(best.endMs)) } : null,
      current_clicks: current.clicks,
      current_window: { start: dayKey(new Date(currentStartMs)), end: dayKey(new Date(cutoffMs)) },
      delta_clicks: current.clicks - best.clicks,
      baseline_impressions: best.impressions,
      current_impressions: current.impressions,
      position_then: best.position,
      position_now: current.position,
      top_queries_then: best.found ? topQueriesForPage(keywordRows, url, best.startMs, best.endMs) : [],
      top_queries_now: topQueriesForPage(keywordRows, url, currentStartMs, cutoffMs),
    });
  }
  movers.sort((a, b) => a.delta_clicks - b.delta_clicks || a.url.localeCompare(b.url));
  const losers = movers.filter((mover) => mover.delta_clicks < 0).slice(0, MOVERS_PER_SIDE);
  const winners = [...movers].reverse().filter((mover) => mover.delta_clicks > 0).slice(0, MOVERS_PER_SIDE);
  if (movers.filter((mover) => mover.delta_clicks < 0).length > MOVERS_PER_SIDE) {
    truncations.push({
      what: "movers.losers",
      kept: MOVERS_PER_SIDE,
      dropped: movers.filter((mover) => mover.delta_clicks < 0).length - MOVERS_PER_SIDE,
    });
  }

  // --- Concentration, last 12 months --------------------------------------
  const twelveMonthsAgo = new Date(cutoffMs);
  twelveMonthsAgo.setUTCMonth(twelveMonthsAgo.getUTCMonth() - 12);
  const recentPageTotals = new Map<string, { clicks: number; impressions: number }>();
  for (const row of pageRows) {
    if (row.date.getTime() < twelveMonthsAgo.getTime()) continue;
    const bucket = recentPageTotals.get(row.url) ?? { clicks: 0, impressions: 0 };
    bucket.clicks += row.clicks;
    bucket.impressions += row.impressions;
    recentPageTotals.set(row.url, bucket);
  }
  const rankedPages = [...recentPageTotals.entries()].sort(
    (a, b) => b[1].clicks - a[1].clicks || b[1].impressions - a[1].impressions || a[0].localeCompare(b[0])
  );
  const totalClicks = rankedPages.reduce((sum, [, entry]) => sum + entry.clicks, 0);
  const top10Clicks = rankedPages.slice(0, 10).reduce((sum, [, entry]) => sum + entry.clicks, 0);
  const pagesWithImpressions = rankedPages.filter(([, entry]) => entry.impressions > 0);
  const zeroClick = pagesWithImpressions
    .filter(([, entry]) => entry.clicks === 0)
    .sort((a, b) => b[1].impressions - a[1].impressions || a[0].localeCompare(b[0]));
  if (zeroClick.length > ZERO_CLICK_PAGES) {
    truncations.push({
      what: "concentration.zero_click_pages",
      kept: ZERO_CLICK_PAGES,
      dropped: zeroClick.length - ZERO_CLICK_PAGES,
    });
  }
  const concentration = {
    window: { start: dayKey(twelveMonthsAgo), end: dayKey(cutoff) },
    total_clicks: totalClicks,
    top10_pages: rankedPages.slice(0, 10).map(([url, entry]) => ({ url, path: pathOf(url), clicks: entry.clicks })),
    top10_share_of_clicks: totalClicks > 0 ? round(top10Clicks / totalClicks, 3) : null,
    pages_with_impressions: pagesWithImpressions.length,
    pages_without_clicks: zeroClick.length,
    // The archive question ("which pages should be rewritten, merged or
    // removed?") needs the pages themselves, not a count of them.
    zero_click_pages: zeroClick.slice(0, ZERO_CLICK_PAGES).map(([url, entry]) => ({
      url,
      path: pathOf(url),
      segment: pageType(pathOf(url), rules),
      impressions: entry.impressions,
    })),
    note:
      "pages_without_clicks counts pages that had impressions in the window and no clicks; zero_click_pages names them, largest impression count first. A page that used to earn clicks and lost them all is ranked here too, so being on this list is not by itself a reason to delete it.",
  };

  // --- Page inventory: who earned what, month by month --------------------
  const monthlyByUrl = new Map<string, Map<string, { clicks: number; impressions: number }>>();
  for (const row of pageRows) {
    const perMonth = monthlyByUrl.get(row.url) ?? new Map<string, { clicks: number; impressions: number }>();
    const month = monthKey(row.date);
    const bucket = perMonth.get(month) ?? { clicks: 0, impressions: 0 };
    bucket.clicks += row.clicks;
    bucket.impressions += row.impressions;
    perMonth.set(month, bucket);
    monthlyByUrl.set(row.url, perMonth);
  }
  const inventory = rankedPages
    .slice(0, INVENTORY_PAGES)
    .map(([url]) => {
      const monthly = monthlyByUrl.get(url) ?? new Map<string, { clicks: number; impressions: number }>();
      return {
        url,
        path: pathOf(url),
        segment: pageType(pathOf(url), rules),
        months: months.map((month) => ({
          month,
          clicks: monthly.get(month)?.clicks ?? 0,
          impressions: monthly.get(month)?.impressions ?? 0,
        })),
      };
    });
  if (rankedPages.length > INVENTORY_PAGES) {
    truncations.push({ what: "pages.inventory", kept: INVENTORY_PAGES, dropped: rankedPages.length - INVENTORY_PAGES });
  }

  // --- GA4: which pages produced the key events ---------------------------
  const siteOrigin = site.domain.startsWith("http") ? site.domain.replace(/\/$/, "") : `https://${site.domain}`;
  const ga4Range = { startDate: dayKey(new Date(currentStartMs)), endDate: dayKey(new Date(cutoffMs)) };
  let ga4: Record<string, unknown>;
  try {
    const keyEventPages = input.ga4?.keyEventPages
      ? await input.ga4.keyEventPages(ga4Range)
      : await liveKeyEventPages(input.projectId, input.siteId, ga4Range);
    const channelSources = (
      input.ga4?.channelSources
        ? await input.ga4.channelSources(ga4Range)
        : await liveChannelSources(input.projectId, input.siteId, ga4Range)
    ).slice().sort(
      (a, b) =>
        b.sessions - a.sessions ||
        a.channel.localeCompare(b.channel) ||
        a.source.localeCompare(b.source)
    );
    const byPage = new Map<string, { keyEvents: number; events: Record<string, number> }>();
    for (const row of keyEventPages) {
      const bucket = byPage.get(row.pagePath) ?? { keyEvents: 0, events: {} };
      bucket.keyEvents += row.keyEvents;
      bucket.events[row.eventName] = (bucket.events[row.eventName] ?? 0) + row.keyEvents;
      byPage.set(row.pagePath, bucket);
    }
    const leadPages = [...byPage.entries()]
      .map(([page, bucket]) => ({
        page,
        path: pathOf(page),
        key_events: bucket.keyEvents,
        events: bucket.events,
      }))
      .sort((a, b) => b.key_events - a.key_events || a.page.localeCompare(b.page));
    if (channelSources.length > GA4_CHANNELS_KEPT) {
      truncations.push({ what: "ga4.channels", kept: GA4_CHANNELS_KEPT, dropped: channelSources.length - GA4_CHANNELS_KEPT });
    }
    if (keyEventPages.length >= GA4_KEY_EVENT_LIMIT) {
      truncations.push({ what: "ga4.key_event_pages", kept: GA4_KEY_EVENT_LIMIT, dropped: null });
    }
    if (channelSources.length >= GA4_CHANNEL_LIMIT) {
      truncations.push({ what: "ga4.channel_sources", kept: GA4_CHANNEL_LIMIT, dropped: null });
    }
    ga4 = {
      status: "ready",
      window: ga4Range,
      key_events_total: leadPages.reduce((sum, row) => sum + row.key_events, 0),
      lead_pages: leadPages,
      key_event_pages_read: keyEventPages.length,
      ai_referrers: channelSources.filter((row) =>
        AI_REFERRER_SOURCES.some((product) => row.source.toLowerCase().includes(product))
      ),
      channels: channelSources.slice(0, GA4_CHANNELS_KEPT),
      note: input.ga4?.note ?? null,
    };
  } catch (error) {
    ga4 = {
      status: "unavailable",
      window: ga4Range,
      error: error instanceof Error ? error.message.slice(0, 200) : "GA4 report failed",
      note: "No GA4 rows in the pack; the review must not claim a page produced leads it cannot see.",
    };
  }

  // --- AEO: last month's observations -------------------------------------
  const monthStartDate = monthStart(monthKey(cutoff));
  const observations = (await client.evidenceRecord.findMany({
    where: {
      projectId: input.projectId,
      siteId: input.siteId,
      kind: "ai_visibility_observation",
      observedAt: { gte: monthStartDate, lte: cutoff },
      supersededById: null,
    },
    orderBy: [{ observedAt: "desc" }, { id: "asc" }],
    take: AEO_OBSERVATION_LIMIT + 1,
    select: {
      id: true,
      observedAt: true,
      dimensions: true,
      metrics: true,
      rawResponse: { select: { payload: true } },
    },
  })) as Array<{
    id: string;
    observedAt: Date;
    dimensions: Record<string, unknown>;
    metrics: Record<string, unknown>;
    rawResponse: { payload: unknown } | null;
  }>;

  const aeoObservations = observations.slice(0, AEO_OBSERVATION_LIMIT).map((observation) => {
    const payload = (observation.rawResponse?.payload ?? {}) as Record<string, unknown>;
    const citations = Array.isArray(payload.citations) ? payload.citations : [];
    return {
      question: String(observation.dimensions.question ?? ""),
      surface: observation.dimensions.surface ?? null,
      locale: observation.dimensions.locale ?? null,
      device: observation.dimensions.device ?? null,
      provider: observation.dimensions.provider ?? null,
      observed_at: dayKey(observation.observedAt),
      brand_present: payload.brandPresent === true,
      cited: citations.length > 0,
      citations,
      answer_text: typeof payload.answerText === "string" ? payload.answerText.slice(0, 4_000) : null,
      referenced_domains: Array.isArray(payload.referencedDomains) ? payload.referencedDomains : [],
    };
  });
  const aeo = {
    window: { start: dayKey(monthStartDate), end: dayKey(cutoff) },
    observations: aeoObservations.length,
    questions: new Set(aeoObservations.map((observation) => observation.question)).size,
    brand_named_count: aeoObservations.filter((observation) => observation.brand_present).length,
    cited_count: aeoObservations.filter((observation) => observation.cited).length,
    items: aeoObservations,
    note:
      aeoObservations.some((observation) => observation.brand_present)
        ? "brand_present means the answer named the site; answer_text carries the sentence it was named in."
        : "No observation this month named the site, so there is no sentence to quote; the review must say it was not named.",
  };
  if (observations.length > AEO_OBSERVATION_LIMIT) {
    truncations.push({ what: "aeo.items", kept: AEO_OBSERVATION_LIMIT, dropped: null });
  }

  // --- Existing market evidence: stored provider observations ------------
  const marketEvidence = await buildMonthlyMarketEvidence({
    db: client,
    projectId: site.projectId,
    siteId: input.siteId,
    windowStart,
    cutoff,
    movers: { losers, winners },
    truncations,
  });

  // --- Page text from the crawl inside the period -------------------------
  const crawl = (await client.crawl.findFirst({
    where: { siteId: input.siteId, status: "COMPLETED", finishedAt: { lte: cutoff } },
    orderBy: { finishedAt: "desc" },
    select: { id: true, finishedAt: true, pagesFound: true },
  })) as { id: string; finishedAt: Date | null; pagesFound: number } | null;

  const textUrls: string[] = [];
  const addTextUrl = (url: string | undefined) => {
    if (url && !textUrls.includes(url)) textUrls.push(url);
  };
  for (const mover of [...losers, ...winners]) addTextUrl(mover.url);
  for (const page of (ga4.lead_pages as Array<{ page: string }> | undefined) ?? []) {
    const match = rankedPages.find(([url]) => pageIdentity(url) === pageIdentity(page.page));
    addTextUrl(match?.[0] ?? (page.page.startsWith("http") ? page.page : `${siteOrigin}${page.page}`));
  }
  for (const [url] of rankedPages.slice(0, 10)) addTextUrl(url);
  const textSelected = textUrls.slice(0, PAGE_TEXT_PAGES);
  if (textUrls.length > PAGE_TEXT_PAGES) {
    truncations.push({ what: "page_text", kept: PAGE_TEXT_PAGES, dropped: textUrls.length - PAGE_TEXT_PAGES });
  }

  type StoredPageText = {
    id: string;
    url: string;
    statusCode?: number | null;
    title: string | null;
    h1s: unknown;
    wordCount: number;
    contentText: string | null;
    contentHash: string | null;
  };
  const isStoredCopy = (page: StoredPageText) =>
    typeof page.statusCode !== "number" || (page.statusCode >= 200 && page.statusCode < 300);
  const storedPageSelect = {
    id: true,
    url: true,
    statusCode: true,
    title: true,
    h1s: true,
    wordCount: true,
    contentText: true,
    contentHash: true,
  } as const;
  const auditPages = crawl
    ? (((await client.auditPage.findMany({
        where: {
          crawlId: crawl.id,
          statusCode: { gte: 200, lt: 300 },
          url: { in: textSelected },
        },
        select: storedPageSelect,
      })) as StoredPageText[]).filter(isStoredCopy))
    : [];
  // A retried crawl can hold two stored copies of one page; the pack, the
  // analyst's read_page and the judge must all read the same one.
  const auditByKey = fullestStoredCopyBy(auditPages, (page) => pageIdentity(page.url));
  if (crawl) {
    const missingKeys = new Set(
      textSelected.map((url) => pageIdentity(url)).filter((key): key is string => Boolean(key) && !auditByKey.has(key))
    );
    if (missingKeys.size > 0) {
      const storedUrls = (await client.auditPage.findMany({
        where: { crawlId: crawl.id, statusCode: { gte: 200, lt: 300 } },
        select: { url: true, statusCode: true },
      })) as Array<{ url: string; statusCode?: number | null }>;
      const fallbackUrls = [...new Set(
        storedUrls
          .filter((page) => typeof page.url === "string" && isStoredCopy(page as StoredPageText))
          .filter((page) => missingKeys.has(pageIdentity(page.url)))
          .map((page) => page.url)
      )];
      if (fallbackUrls.length > 0) {
        const fallbackPages = ((await client.auditPage.findMany({
          where: {
            crawlId: crawl.id,
            statusCode: { gte: 200, lt: 300 },
            url: { in: fallbackUrls },
          },
          select: storedPageSelect,
        })) as StoredPageText[]).filter(isStoredCopy);
        for (const page of fallbackPages) {
          const key = pageIdentity(page.url);
          if (key) auditByKey.set(key, pickStoredCopy(auditByKey.get(key), page));
        }
      }
    }
  }
  const pageText = textSelected.map((url) => {
    const page = auditByKey.get(pageIdentity(url));
    const text = page?.contentText ?? null;
    const truncated = text != null && text.length > PAGE_TEXT_LIMIT;
    if (truncated) {
      truncations.push({ what: `page_text:${pathOf(url)}`, kept: PAGE_TEXT_LIMIT, dropped: (text as string).length - PAGE_TEXT_LIMIT });
    }
    return {
      url,
      path: pathOf(url),
      segment: pageType(pathOf(url), rules),
      crawl_id: crawl?.id ?? null,
      status: page ? "stored" : "not_in_crawl",
      title: page?.title ?? null,
      h1s: Array.isArray(page?.h1s) ? page.h1s : [],
      word_count: page?.wordCount ?? null,
      content_hash: page?.contentHash ?? null,
      text: text ? text.slice(0, PAGE_TEXT_LIMIT) : null,
    };
  });

  // --- Site changes: what consecutive crawls say changed -------------------
  const siteChanges = await buildSiteChanges({
    client,
    siteId: input.siteId,
    windowStart,
    cutoff,
    now: input.now ?? new Date(),
    truncations,
  });

  // --- Last month: the initiatives the previous review proposed -----------
  // The measure is why this section exists: the next review must be able to say
  // whether an accepted outcome moved, with numbers it can cite. The pages are
  // the initiative's own list, and the window starts at the month the owner
  // accepted the work rather than the review cutoff, because acceptance is when
  // delivery starts. `before` is the same number of months immediately
  // preceding, so the verdict compares like with like.
  let lastMonth: Record<string, unknown> = {
    status: "empty",
    note: "No earlier monthly review exists, so there is no accepted initiative to measure. The verdict section must say so rather than invent progress.",
    initiatives: [],
  };
  if (client.monthlySiteReview) {
    try {
      const previous = (await client.monthlySiteReview.findFirst({
        where: {
          projectId: site.projectId,
          siteId: site.id,
          status: "valid",
          cutoff: { lt: monthStartDate },
        },
        orderBy: { cutoff: "desc" },
        include: {
          initiatives: {
            include: {
              opportunities: {
                where: { projectId: site.projectId, siteId: site.id },
                select: { id: true, status: true, decidedAt: true },
              },
            },
          },
        },
      })) as
        | {
            cutoff: Date;
            review: unknown;
            initiatives: Array<{
              id: string;
              key: string;
              title: string;
              outcome: string;
              pages: unknown;
              doneWhen: string;
              successMeasure: string;
              reviewDate: Date;
              size: string;
              decision: string;
              decidedAt: Date | null;
              opportunities: Array<{ id: string; status: string; decidedAt: Date | null }>;
            }>;
          }
        | null;
      if (previous) {
        const rowsByPage = new Map<string, PageRow[]>();
        for (const row of pageRows) {
          const key = initiativePageKey(pathOf(row.url));
          const bucket = rowsByPage.get(key) ?? [];
          bucket.push(row);
          rowsByPage.set(key, bucket);
        }
        const queriesByPage = new Map<string, KeywordRow[]>();
        for (const row of keywordRows) {
          if (!row.page) continue;
          const key = initiativePageKey(pathOf(row.page));
          const bucket = queriesByPage.get(key) ?? [];
          bucket.push(row);
          queriesByPage.set(key, bucket);
        }

        lastMonth = {
          status: "available",
          review_cutoff: dayKey(previous.cutoff),
          basis:
            "a measured initiative counts Search Console clicks and impressions for its own page list, by calendar month, from the month the owner accepted it; `before` is the same number of months immediately preceding. A page with no rows contributes nothing and is counted in pages_with_rows, not read as zero traffic.",
          initiatives: previous.initiatives.map((initiative) => {
            const pages = Array.isArray(initiative.pages)
              ? initiative.pages.filter((page): page is string => typeof page === "string")
              : [];
            const pageKeys = [...new Set(pages.map(initiativePageKey).filter(Boolean))];
            const rowsFor = pageKeys.flatMap((key) => rowsByPage.get(key) ?? []);
            const queriesFor = pageKeys.flatMap((key) => queriesByPage.get(key) ?? []);
            const accepted = initiative.decision === "accepted";
            const acceptedMonth = initiative.decidedAt ? monthKey(initiative.decidedAt) : monthKey(previous.cutoff);
            const sinceMonths = accepted ? months.filter((month) => month >= acceptedMonth) : [];
            const sinceIndex = sinceMonths.length > 0 ? months.indexOf(sinceMonths[0]!) : -1;
            const beforeMonths =
              sinceIndex > 0 ? months.slice(Math.max(0, sinceIndex - sinceMonths.length), sinceIndex) : [];
            const series =
              sinceMonths.length > 0
                ? monthSeries(monthlyPageTotals(rowsFor, sinceMonths), monthlyTop10(queriesFor, sinceMonths), sinceMonths)
                : [];
            const beforeSeries =
              beforeMonths.length > 0
                ? monthSeries(monthlyPageTotals(rowsFor, beforeMonths), monthlyTop10(queriesFor, beforeMonths), beforeMonths)
                : [];
            return {
              id: initiative.id,
              key: initiative.key,
              title: initiative.title,
              outcome: initiative.outcome,
              done_when: initiative.doneWhen,
              success_measure: initiative.successMeasure,
              review_date: dayKey(initiative.reviewDate),
              size: initiative.size,
              decision: initiative.decision,
              decided_at: initiative.decidedAt ? dayKey(initiative.decidedAt) : null,
              pages: pages.length,
              pages_with_rows: new Set(rowsFor.map((row) => row.url)).size,
              attached_cards: initiative.opportunities.length,
              accepted_cards: initiative.opportunities.filter(
                (card) => card.status === "accepted" || card.status === "in_progress" || card.status === "delivered"
              ).length,
              measure: !accepted
                ? null
                : sinceMonths.length === 0
                  ? {
                      status: "not_yet_measurable",
                      note: `the owner accepted it in ${acceptedMonth}, which is after the last month this pack reads (${monthKey(cutoff)}); there is no month to measure yet`,
                    }
                  : {
                      status: "measured",
                      from_month: sinceMonths[0],
                      months_measured: sinceMonths.length,
                      window_clipped: acceptedMonth < months[0]!,
                      totals: seriesTotals(series),
                      months: series,
                      before:
                        beforeSeries.length > 0
                          ? {
                              from_month: beforeMonths[0],
                              months_measured: beforeMonths.length,
                              totals: seriesTotals(beforeSeries),
                              months: beforeSeries,
                            }
                          : null,
                    },
            };
          }),
        };
      }
    } catch (error) {
      lastMonth = {
        status: "unavailable",
        note: `The previous review could not be read (${error instanceof Error ? error.message.slice(0, 120) : "unknown error"}); the verdict must say the measure is not available.`,
        initiatives: [],
      };
    }
  }

  const siteSeries = monthSeries(siteMonths, siteTop10, months);
  const pack = {
    schema_version: MONTHLY_SITE_REVIEW_PACK_SCHEMA_VERSION,
    // Deterministic as of the cutoff: the same stored data gives the same pack
    // byte for byte, so two analyst runs read identical input.
    generated_at: cutoff.toISOString(),
    site: { id: site.id, project_id: site.projectId, domain: site.domain, gsc_property: site.gscProperty },
    brandscript: {
      status: brandscriptStory.status,
      source: brandscriptStory.source,
      label: brandscriptStory.label,
      trusted: brandscriptStory.status === "trusted",
      value: brandscriptStory.value,
      ...(brandscriptStory.provenanceNote ? { provenance_note: brandscriptStory.provenanceNote } : {}),
      note:
        brandscriptStory.status === "trusted"
          ? "Owner-accepted brandscript: trusted business context for the story, proof and CTAs."
          : brandscriptStory.status === "unconfirmed"
            ? "Draft story, unconfirmed: an AI proposal in the working revision, not an owner-accepted business fact. Use it as a proposal only and never state it as confirmed."
            : "No brandscript exists for this site; the analyst must not invent an owner story.",
    },
    cutoff: dayKey(cutoff),
    period: {
      start: dayKey(windowStart),
      end: dayKey(cutoff),
      months,
      months_requested: months.length,
      first_month_partial: gscFirstDay === null || gscFirstDay > dayKey(windowStart),
      last_month_partial: cutoff.getUTCDate() < lastDayOfMonth(monthKey(cutoff)).getUTCDate(),
    },
    coverage: {
      gsc_source: gscSource,
      gsc_source_note:
        input.gsc?.note ??
        (gscSource === "live"
          ? "Clicks and impressions are read live from Search Console for the whole window. The last two or three days of a live read are still settling, and the cutoff month is partial by design."
          : "Clicks and impressions come from the synced rows, which only reach back as far as the sync worker's window; a month before it has no data and must not be read as zero traffic."),
      gsc_error: gscError,
      gsc_page_rows: pageRows.length,
      gsc_query_rows: keywordRows.length,
      gsc_first_day: gscFirstDay,
      gsc_last_day: gscLastDay,
      gsc_days: gscDays.size,
      months_with_data: monthsWithData,
      crawl: crawl ? { id: crawl.id, finished_at: crawl.finishedAt ? crawl.finishedAt.toISOString() : null, pages: crawl.pagesFound } : null,
      taxonomy: taxonomy
        ? {
            proposed_by: taxonomy.proposedBy,
            model: taxonomy.model,
            generated_at: taxonomy.generatedAt,
            topics: taxonomy.topics.length,
            page_type_rules: rules.length,
          }
        : null,
      note:
        monthsWithData < months.length
          ? `The trends ask for ${months.length} months; ${gscSource === "live" ? "Search Console returned" : "stored rows hold"} rows in ${monthsWithData}. A year-over-year statement must not be made for months the site did not have data.`
          : null,
    },
    trends: {
      basis:
        "clicks and impressions are page-level Search Console totals summed by calendar month; top10_queries counts distinct queries whose impression-weighted position that month was 10 or better, so it is drawn from query rows — a month where Google withheld more queries shows fewer, and that is why it is not a share of the page totals. `totals` on site, segments and path groups is those same months added up for the window; cite it instead of adding months yourself.",
      months,
      site: siteSeries,
      totals: seriesTotals(siteSeries),
      segments,
      path_groups: pathGroups,
      path_groups_note:
        "path_groups sums each leading path segment, which is a stored fact about the URL, not a judgement about the page. A page belongs to the group its first segment names; the root page is `/`. Use it to say which sections moved before you attribute a change to the whole site. A group is cited by name — trends.path_groups[group=/post].totals.clicks — because its position in this array is not something to count.",
      unassigned: {
        pages: unassigned.pages,
        pages_with_clicks: unassigned.pagesWithClicks,
        share_of_pages: unassignedShare,
        rules_stored: rules.length,
        note:
          rules.length === 0
            ? "The topic map stored no page-type rules for this site, so no page except home has an assigned type. The analyst may group pages from their paths and titles, but the pack will not."
            : `${unassigned.pages} pages are outside every page-type rule and are counted here rather than guessed into a segment.`,
      },
      google_updates: months
        .map((month) => ({ month, updates: coreUpdatesInMonth(month) }))
        .filter((entry) => entry.updates.length > 0),
    },
    movers: {
      basis: `current window is the ${MOVER_WINDOW_DAYS} days ending at the cutoff; baseline is each page's best ${MOVER_WINDOW_DAYS}-day window ending before it, stepped every ${MOVER_BASELINE_STRIDE_DAYS} days.`,
      losers,
      winners,
      losers_total: movers.filter((mover) => mover.delta_clicks < 0).length,
      winners_total: movers.filter((mover) => mover.delta_clicks > 0).length,
    },
    concentration,
    pages: { inventory, inventory_basis: `top ${INVENTORY_PAGES} pages by clicks in the last 12 months` },
    ga4,
    aeo,
    market_evidence: marketEvidence,
    page_text: {
      crawl_id: crawl?.id ?? null,
      crawl_finished_at: crawl?.finishedAt ? crawl.finishedAt.toISOString() : null,
      text_limit_chars: PAGE_TEXT_LIMIT,
      pages: pageText,
      note: "Text is the stored crawl of the period, not the live site: a review of a past month must read what was published then.",
    },
    site_changes: siteChanges,
    last_month: lastMonth,
    truncations,
  };

  return finalizePack(pack);
}

/**
 * GA4 grant resolution is shared with the sync worker: the same project
 * provider and the same host filter, so the pack reads one property the same
 * way the stored snapshots were read.
 */
async function ga4Target(projectId: string, siteId: string) {
  const { grant, provider } = await getProjectGoogleProvider(projectId, IntegrationProvider.GOOGLE_ANALYTICS, { siteId });
  const metadata = (grant.metadata ?? {}) as { hostName?: string };
  return { provider, propertyId: grant.externalResourceId, filter: metadata.hostName ? { hostName: metadata.hostName } : undefined };
}

async function liveKeyEventPages(projectId: string, siteId: string, range: { startDate: string; endDate: string }) {
  const target = await ga4Target(projectId, siteId);
  return fetchKeyEventPages(target.provider, target.propertyId, range, target.filter);
}

async function liveChannelSources(projectId: string, siteId: string, range: { startDate: string; endDate: string }) {
  const target = await ga4Target(projectId, siteId);
  return fetchChannelSources(target.provider, target.propertyId, range, target.filter);
}

/**
 * Search Console grant resolution, the same one the sync worker uses, so the
 * pack reads the property the site is actually verified for.
 */
async function gscTarget(projectId: string, siteId: string) {
  const { grant, provider } = await getProjectGoogleProvider(projectId, IntegrationProvider.GOOGLE_SEARCH_CONSOLE, { siteId });
  if (!grant.externalResourceId) throw new Error("The Search Console grant has no property");
  return { provider, property: grant.externalResourceId };
}

/**
 * Search Console dates are calendar days; reading one as a UTC midnight keeps
 * the same day in every later month bucket and avoids a local-time shift.
 */
function parseGscDay(value: string | undefined): Date | null {
  if (!value) return null;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

async function liveGscPageRows(
  projectId: string,
  siteId: string,
  range: { startDate: string; endDate: string }
): Promise<PageRow[]> {
  const target = await gscTarget(projectId, siteId);
  const rows = await fetchPageAnalytics(target.provider, target.property, range.startDate, range.endDate);
  return rows.flatMap((row) => {
    const date = parseGscDay(row.date);
    if (!date || !row.page) return [];
    return [{ url: row.page, date, clicks: row.clicks, impressions: row.impressions, position: row.position }];
  });
}

async function liveGscQueryRows(
  projectId: string,
  siteId: string,
  range: { startDate: string; endDate: string }
): Promise<KeywordRow[]> {
  const target = await gscTarget(projectId, siteId);
  // Dimensions in this order on purpose: the client maps `row.keys` positionally.
  const rows = await fetchSearchAnalytics(target.provider, target.property, range.startDate, range.endDate, [
    "query",
    "page",
    "date",
  ]);
  return rows.flatMap((row) => {
    const date = parseGscDay(row.date);
    if (!date || !row.query || !row.page) return [];
    return [
      {
        query: row.query,
        page: row.page,
        date,
        clicks: row.clicks,
        impressions: row.impressions,
        position: row.position,
      },
    ];
  });
}
