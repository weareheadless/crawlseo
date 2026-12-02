import { REMEDIATION } from "./remediation";

export type HealthIssue = {
  url: string;
  type: string;
  severity: string;
  message?: string;
  details?: unknown;
};

export type IssuePriority = {
  type: string;
  severity: "CRITICAL" | "WARNING" | "INFO";
  affectedPages: number;
  affectedPct: number;
  occurrences: number;
  penalty: number;
  sampleUrl: string;
};

export type IssueEvidence = {
  url: string;
  message: string | null;
  details: Record<string, unknown> | null;
  /** What to do with this specific URL. A mixed group can hold both. */
  action: "fix" | "recrawl" | "setup";
};

export type HealthFixGroup = IssuePriority & {
  title: string;
  howToFix: string;
  /** fix: the site owner edits pages. setup: CrawlSEO needs configuration.
   *  crawl: the crawl was blocked, so re-run it rather than editing pages. */
  guidance: "fix" | "setup" | "crawl";
  pages: IssueEvidence[];
};

/** A group trimmed for the browser: a few URLs, plus the real total. */
export type FixGroupView = Omit<HealthFixGroup, "pages"> & {
  pagesTotal: number;
  pages: Array<Pick<IssueEvidence, "url" | "action"> & { evidence: string | null }>;
};

export function evidenceLabel(details: Record<string, unknown> | null): string | null {
  if (!details) return null;
  if (typeof details.statusCode === "number") return `HTTP ${details.statusCode}`;
  if (details.kind === "orphan") return "no internal inlinks";
  if (typeof details.field === "string" && typeof details.status === "string") {
    return `${details.field}: ${details.status}`;
  }
  if (typeof details.contentScore === "number") {
    return `content score ${details.contentScore}`;
  }
  if (typeof details.title === "string" && details.title) {
    return details.title.length > 70 ? `${details.title.slice(0, 70)}…` : details.title;
  }
  return null;
}

/**
 * Trim a group for the page. The browser gets the first few URLs so the page
 * stays small; the count is explicit and the full list is in the JSON brief.
 */
export function toFixGroupView(group: HealthFixGroup, limit = 8): FixGroupView {
  return {
    ...group,
    pagesTotal: group.pages.length,
    pages: group.pages.slice(0, limit).map((page) => ({
      url: page.url,
      action: page.action,
      evidence: evidenceLabel(page.details),
    })),
  };
}

const SEVERITY_RANK: Record<string, number> = {
  CRITICAL: 0,
  WARNING: 1,
  INFO: 2,
};

const SEVERITY_IMPACT: Record<string, number> = {
  CRITICAL: 20,
  WARNING: 6,
  INFO: 1,
};

/**
 * Per-issue-type weight. These are deliberately not raw issue counts: a site
 * with 200 missing-alt warnings is still a mostly healthy site, while a few
 * broken links are a real technical problem.
 */
const TYPE_IMPACT: Record<string, number> = {
  BROKEN_LINK: 1.3,
  MISSING_TITLE: 1.2,
  MIXED_CONTENT: 1.2,
  MISSING_ROBOTS: 1.0,
  MISSING_SITEMAP: 1.0,
  MISSING_H1: 0.9,
  MISSING_DESCRIPTION: 0.9,
  DUPLICATE_TITLE: 0.9,
  SLOW_PAGE: 0.9,
  MISSING_ALT: 0.7,
  LARGE_PAGE: 0.7,
  MISSING_CANONICAL: 0.6,
  REDIRECT: 0.6,
  MULTIPLE_H1: 0.5,
  DUPLICATE_DESCRIPTION: 0.5,
  MISSING_SCHEMA: 0.4,
};

const DEFAULT_TYPE_IMPACT = 0.8;
const EXCLUDED_DETAIL_KINDS = new Set(["crawl_summary", "content_score"]);

const TYPE_TITLES: Record<string, string> = {
  BROKEN_LINK: "Broken links",
  MISSING_TITLE: "Missing title tags",
  MISSING_DESCRIPTION: "Missing meta descriptions",
  DUPLICATE_TITLE: "Duplicate titles",
  DUPLICATE_DESCRIPTION: "Duplicate meta descriptions",
  MISSING_H1: "Missing H1 headings",
  MULTIPLE_H1: "Multiple H1 headings",
  MISSING_ALT: "Images missing alt text",
  MISSING_CANONICAL: "Missing canonical tags",
  MISSING_ROBOTS: "Missing robots.txt",
  MISSING_SITEMAP: "Pages missing from the sitemap",
  MISSING_SCHEMA: "Structured data",
  SLOW_PAGE: "Slow server responses",
  MIXED_CONTENT: "Mixed content",
  LARGE_PAGE: "Large HTML payloads",
  REDIRECT: "Redirects",
};

function isExcluded(details: unknown): boolean {
  if (!details || typeof details !== "object" || Array.isArray(details)) return false;
  const kind = (details as { kind?: unknown }).kind;
  return typeof kind === "string" && EXCLUDED_DETAIL_KINDS.has(kind);
}

function asRecord(details: unknown): Record<string, unknown> | null {
  if (!details || typeof details !== "object" || Array.isArray(details)) return null;
  const record = details as Record<string, unknown>;
  if (!("howToFix" in record)) return record;
  // The group's fix text is authoritative. A per-URL copy of the old generic
  // advice would contradict it (for example, a 429 listed as a dead link).
  const rest = { ...record };
  delete rest.howToFix;
  return rest;
}

function clampPct(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function severityRank(value: string): number {
  return SEVERITY_RANK[value] ?? 3;
}

type RawGroup = {
  type: string;
  severity: string;
  urls: Map<string, IssueEvidence>;
  occurrences: number;
  sampleUrl: string;
};

/**
 * Group issues by type once, keeping one evidence row per affected URL. Both
 * the score and the fix queue are derived from this grouping so the numbers
 * the page shows always add up to the score it shows.
 */
function groupIssues(issues: HealthIssue[]): RawGroup[] {
  const groups = new Map<string, RawGroup>();
  for (const issue of issues) {
    if (isExcluded(issue.details)) continue;
    const existing = groups.get(issue.type);
    if (existing) {
      existing.occurrences += 1;
      const action = pageAction(issue.type, issue.details);
      const current = existing.urls.get(issue.url);
      // A URL can carry both a real finding and a setup/recrawl finding of the
      // same type. Keep the actionable one so it is not hidden by whichever row
      // happened to be written first.
      if (!current || (action === "fix" && current.action !== "fix")) {
        existing.urls.set(issue.url, {
          url: issue.url,
          message: issue.message ?? null,
          details: asRecord(issue.details),
          action,
        });
      }
      if (severityRank(issue.severity) < severityRank(existing.severity)) {
        existing.severity = issue.severity;
      }
    } else {
      groups.set(issue.type, {
        type: issue.type,
        severity: issue.severity,
        urls: new Map([
          [
            issue.url,
            {
              url: issue.url,
              message: issue.message ?? null,
              details: asRecord(issue.details),
              action: pageAction(issue.type, issue.details),
            },
          ],
        ]),
        occurrences: 1,
        sampleUrl: issue.url,
      });
    }
  }
  return [...groups.values()];
}

function penaltyFor(
  group: RawGroup,
  pagesFound: number,
  affected = group.urls.size,
): IssuePriority {
  const affectedPages = Math.min(affected, pagesFound);
  const prevalence = affectedPages / pagesFound;
  const severityImpact = SEVERITY_IMPACT[group.severity] ?? 1;
  const typeImpact = TYPE_IMPACT[group.type] ?? DEFAULT_TYPE_IMPACT;
  // Half the weight applies as soon as the issue exists; the other half
  // scales with how much of the site is affected.
  const penalty = severityImpact * typeImpact * (0.5 + 0.5 * prevalence);
  return {
    type: group.type,
    severity: (["CRITICAL", "WARNING", "INFO"].includes(group.severity)
      ? group.severity
      : "INFO") as IssuePriority["severity"],
    affectedPages,
    affectedPct: clampPct(prevalence * 100),
    occurrences: group.occurrences,
    penalty: Math.round(penalty * 10) / 10,
    sampleUrl: group.sampleUrl,
  };
}

function sortPriorities(a: IssuePriority, b: IssuePriority): number {
  return (
    b.penalty - a.penalty ||
    severityRank(a.severity) - severityRank(b.severity) ||
    b.affectedPages - a.affectedPages ||
    a.type.localeCompare(b.type)
  );
}

export function buildIssuePriorities(
  issues: HealthIssue[],
  pagesFound: number,
): IssuePriority[] {
  if (pagesFound <= 0 || issues.length === 0) return [];
  return groupIssues(issues)
    .map((group) => penaltyFor(group, pagesFound))
    .sort(sortPriorities);
}

function pageAction(
  type: string,
  details: unknown,
): IssueEvidence["action"] {
  const record = asRecord(details);
  if (
    type === "MISSING_SCHEMA" &&
    record?.kind === "business_schema_semantics" &&
    record?.status !== "mismatch"
  ) {
    return "setup";
  }
  if (Number(record?.statusCode) === 429) return "recrawl";
  return "fix";
}

const SETUP_TEXT =
  "CrawlSEO could not audit structured data because no accepted business knowledge revision is available for this site. Accept a business knowledge revision, then re-crawl. Do not edit page markup for this item.";

const RATE_LIMIT_TEXT =
  "These URLs returned HTTP 429 (the server's rate limit or bot challenge) after retries, so they were not audited. Re-crawl once the limit clears. Do not edit links for these URLs.";

function groupTitle(type: string, guidance: HealthFixGroup["guidance"]): string {
  const base = TYPE_TITLES[type] ?? type.replaceAll("_", " ").toLowerCase();
  if (guidance === "setup") {
    return type === "MISSING_SCHEMA" ? "Schema audit unavailable" : `${base} — audit unavailable`;
  }
  if (guidance === "crawl") return "Rate-limited pages";
  return base;
}

/**
 * Split one issue type into the work each URL actually needs. The type's
 * penalty is carried by the group that can recover it (fix, then re-crawl,
 * then setup), so the queue still adds up to the score exactly once.
 */
function splitGroup(group: RawGroup, pagesFound: number): HealthFixGroup[] {
  const pages = [...group.urls.values()];
  const fixable = pages.filter((page) => page.action === "fix");
  const setup = pages.filter((page) => page.action === "setup");
  const recrawl = pages.filter((page) => page.action === "recrawl");

  const baseFix =
    REMEDIATION[group.type]?.howToFix ??
    "Review the affected pages and fix the underlying template or content issue.";

  const out: HealthFixGroup[] = [];
  const emit = (
    guidance: HealthFixGroup["guidance"],
    subset: IssueEvidence[],
    howToFix: string,
  ) => {
    if (subset.length === 0) return;
    const priority = penaltyFor(group, pagesFound, subset.length);
    out.push({
      ...priority,
      /* Only a page defect costs health points. A 429 was never audited and a
         missing business-knowledge revision is our own setup gap: neither is
         something the site owner can fix on the page, so neither belongs in
         the score. They stay in the queue as coverage work. */
      penalty: guidance === "fix" ? priority.penalty : 0,
      title: groupTitle(group.type, guidance),
      howToFix,
      guidance,
      pages: subset,
    });
  };

  emit("fix", fixable, baseFix);
  emit("setup", setup, SETUP_TEXT);
  emit("crawl", recrawl, RATE_LIMIT_TEXT);

  return out;
}

/**
 * The fix queue behind the score: one group per issue type and action, ordered
 * by the points it costs, with every affected URL and the fix that applies.
 */
export function buildHealthFixes(
  issues: HealthIssue[],
  pagesFound: number,
): HealthFixGroup[] {
  if (pagesFound <= 0 || issues.length === 0) return [];
  return groupIssues(issues)
    .reduce<HealthFixGroup[]>(
      (groups, group) => groups.concat(splitGroup(group, pagesFound)),
      [],
    )
    .sort(sortPriorities);
}

/**
 * Page-normalized technical health score.
 *
 * Raw issue count is not used directly. Each issue type contributes once,
 * weighted by severity and the share of crawled pages it affects. This keeps
 * repeated warnings on a large site from collapsing the score to zero while
 * still surfacing critical problems.
 */
export function computeHealthScore(
  issues: HealthIssue[],
  pagesFound: number,
): number {
  if (pagesFound <= 0) return 0;
  /* The score is exactly the points the fix queue says are recoverable by
     editing pages. Setup gaps (no business knowledge) and crawl gaps (429s)
     are reported separately and cost nothing: the owner cannot fix them on a
     page, and counting them made a throttled crawl look like a broken site. */
  const penalties = buildHealthFixes(issues, pagesFound).filter(
    (group) => group.guidance === "fix",
  );
  const score = 100 - penalties.reduce((sum, item) => sum + item.penalty, 0);
  return Math.max(0, Math.min(100, Math.round(score)));
}
