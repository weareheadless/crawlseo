import {
  buildHealthFixes,
  computeHealthScore,
  type HealthFixGroup,
  type HealthIssue,
} from "./health";

export type CrawlHealthCoverage = {
  /** Audited pages by HTTP status. */
  byStatus: Array<{ statusCode: number; count: number }>;
  /** URLs the server refused with 429; they were not audited. */
  rateLimited: string[];
  sitemapUrls: number | null;
  missingFromSitemap: number | null;
};

export type CrawlHealthBriefInput = {
  site: { id: string; domain: string };
  crawl: {
    id: string;
    startedAt: string | null;
    finishedAt: string | null;
    pagesFound: number;
    issuesFound: number;
    healthScore: number | null;
    maxPages: number | null;
  };
  issues: HealthIssue[];
  coverage: CrawlHealthCoverage;
};

export type CrawlHealthBrief = {
  kind: "crawl_health_brief";
  version: 1;
  generatedAt: string;
  site: { id: string; domain: string };
  crawl: CrawlHealthBriefInput["crawl"];
  score: {
    stored: number | null;
    computed: number;
    /** False when the stored score and the stored issues disagree. */
    reconciled: boolean;
    pointsLost: number;
  };
  coverage: CrawlHealthCoverage;
  /** Page changes the site owner can make, ordered by points recovered. */
  fixes: HealthFixGroup[];
  /** CrawlSEO configuration gaps that block an audit. */
  setupGaps: HealthFixGroup[];
  /** Pages the crawl could not reach; re-crawl instead of editing them. */
  crawlGaps: HealthFixGroup[];
  instructions: string;
};

/**
 * Build the machine-readable crawl-health brief: the score, what it is made
 * of, and the exact URLs and fix for each problem. This is the same data the
 * crawl-health tab renders, so an AI reading the JSON and a person reading the
 * page are looking at one truth.
 */
export function buildCrawlHealthBrief(input: CrawlHealthBriefInput): CrawlHealthBrief {
  const { site, crawl, issues, coverage } = input;
  const groups = buildHealthFixes(issues, crawl.pagesFound);
  const computed = computeHealthScore(issues, crawl.pagesFound);
  const pointsLost = Math.round(
    groups.reduce((sum, group) => sum + group.penalty, 0) * 10,
  ) / 10;

  const fixes = groups.filter((group) => group.guidance === "fix");
  const setupGaps = groups.filter((group) => group.guidance === "setup");
  const crawlGaps = groups.filter((group) => group.guidance === "crawl");

  return {
    kind: "crawl_health_brief",
    version: 1,
    generatedAt: new Date().toISOString(),
    site,
    crawl,
    score: {
      stored: crawl.healthScore,
      computed,
      reconciled: crawl.healthScore == null || crawl.healthScore === computed,
      pointsLost,
    },
    coverage,
    fixes,
    setupGaps,
    crawlGaps,
    instructions:
      `Fix crawl problems on ${site.domain}. Work through "fixes" in order: each entry lists the affected URLs, the evidence, and the fix to apply to every URL in that group. ` +
      `Do not invent URLs or issues outside this brief. "setupGaps" are CrawlSEO configuration problems, not page edits. "crawlGaps" are pages the crawl could not reach; re-crawl them instead of editing them. ` +
      `Report which URLs you changed and which you could not.`,
  };
}

/** Compact form for prompts and logs: one line per group, no URL list. */
export function formatCrawlHealthBrief(brief: CrawlHealthBrief): string {
  const lines = [
    `${brief.site.domain}: crawl health ${brief.score.stored ?? "?"}/100 (${brief.score.pointsLost} points lost, ${brief.crawl.pagesFound} pages)`,
    "",
    "Fix queue:",
  ];
  for (const [index, group] of brief.fixes.entries()) {
    lines.push(
      `${index + 1}. ${group.title} — ${group.affectedPages} pages, -${group.penalty} pts (${group.severity}). ${group.howToFix}`,
    );
  }
  if (brief.setupGaps.length) {
    lines.push("", "Setup gaps:");
    for (const group of brief.setupGaps) {
      lines.push(`- ${group.title} — ${group.affectedPages} pages. ${group.howToFix}`);
    }
  }
  if (brief.crawlGaps.length) {
    lines.push("", "Crawl gaps:");
    for (const group of brief.crawlGaps) {
      lines.push(`- ${group.title} — ${group.affectedPages} pages. ${group.howToFix}`);
    }
  }
  return lines.join("\n");
}
