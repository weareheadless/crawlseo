import { describe, expect, it } from "vitest";
import {
  buildHealthFixes,
  computeHealthScore,
  type HealthIssue,
} from "@/lib/crawler/health";
import {
  buildCrawlHealthBrief,
  formatCrawlHealthBrief,
} from "@/lib/crawler/health-brief";

function issue(
  type: string,
  severity: string,
  url: string,
  details?: unknown,
  message?: string,
): HealthIssue {
  return { type, severity, url, details, message };
}

const crawl = {
  id: "crawl-1",
  startedAt: "2026-12-02T01:45:00.000Z",
  finishedAt: "2026-12-02T02:15:00.000Z",
  pagesFound: 500,
  issuesFound: 0,
  healthScore: null,
  maxPages: 500,
};

const coverage = {
  byStatus: [{ statusCode: 200, count: 500 }],
  rateLimited: [],
  sitemapUrls: 171,
  missingFromSitemap: 327,
};

describe("crawl health fix queue", () => {
  it("lists every affected URL, not a sample", () => {
    const issues = Array.from({ length: 1500 }, (_, index) =>
      issue("MISSING_ALT", "WARNING", `https://example.com/page-${index}`),
    );
    const [group] = buildHealthFixes(issues, 1500);
    expect(group.pages).toHaveLength(1500);
    expect(group.affectedPages).toBe(1500);
  });

  it("sums the queue penalties to the score it shows", () => {
    const issues = [
      ...Array.from({ length: 40 }, (_, index) =>
        issue("BROKEN_LINK", "CRITICAL", `https://example.com/dead-${index}`, { statusCode: 404 }),
      ),
      ...Array.from({ length: 120 }, (_, index) =>
        issue("MISSING_ALT", "WARNING", `https://example.com/page-${index}`),
      ),
      ...Array.from({ length: 30 }, (_, index) =>
        issue("DUPLICATE_TITLE", "WARNING", `https://example.com/dup-${index}`),
      ),
    ];
    const groups = buildHealthFixes(issues, 500);
    const penalty = groups.reduce((sum, group) => sum + group.penalty, 0);
    // The score is rounded to a whole number; the queue keeps one decimal.
    expect(Math.round(100 - penalty)).toBe(computeHealthScore(issues, 500));
  });

  it("treats a 429 as a crawl gap, not a broken link to edit", () => {
    const issues = Array.from({ length: 48 }, (_, index) =>
      issue("BROKEN_LINK", "CRITICAL", `https://example.com/blocked-${index}`, {
        statusCode: 429,
      }),
    );
    const [group] = buildHealthFixes(issues, 500);
    expect(group.guidance).toBe("crawl");
    expect(group.howToFix).toMatch(/do not edit links/i);
  });

  it("keeps a real 404 as a page fix", () => {
    const [group] = buildHealthFixes(
      [issue("BROKEN_LINK", "CRITICAL", "https://example.com/gone", { statusCode: 404 })],
      500,
    );
    expect(group.guidance).toBe("fix");
    expect(group.howToFix).toMatch(/301 redirects/i);
  });

  it("marks an unavailable schema audit as setup, not a page edit", () => {
    const [group] = buildHealthFixes(
      [
        issue("MISSING_SCHEMA", "INFO", "https://example.com/a", {
          kind: "business_schema_semantics",
          status: "unknown",
          code: "BUSINESS_KNOWLEDGE_UNAVAILABLE",
        }),
      ],
      500,
    );
    expect(group.guidance).toBe("setup");
    expect(group.howToFix).toMatch(/business knowledge/i);
    expect(group.howToFix).toMatch(/do not edit page markup/i);
  });
});

describe("crawl health brief", () => {
  it("splits page fixes, setup gaps and crawl gaps", () => {
    const issues = [
      issue("BROKEN_LINK", "CRITICAL", "https://example.com/dead", { statusCode: 404 }),
      issue("SLOW_PAGE", "WARNING", "https://example.com/blocked", { statusCode: 429 }),
      issue("MISSING_SCHEMA", "INFO", "https://example.com/a", {
        kind: "business_schema_semantics",
        status: "unknown",
      }),
    ];
    const brief = buildCrawlHealthBrief({
      site: { id: "site-1", domain: "example.com" },
      crawl: { ...crawl, healthScore: computeHealthScore(issues, 500) },
      issues,
      coverage,
    });

    expect(brief.kind).toBe("crawl_health_brief");
    expect(brief.fixes.map((group) => group.guidance)).toEqual(["fix"]);
    expect(brief.setupGaps).toHaveLength(1);
    expect(brief.crawlGaps).toHaveLength(1);
    expect(brief.score.reconciled).toBe(true);
  });

  it("keeps a real finding visible when a setup gap shares its URL", () => {
    const issues = [
      issue("MISSING_SCHEMA", "INFO", "https://example.com/a", {
        kind: "business_schema_semantics",
        status: "unknown",
      }),
      issue("MISSING_SCHEMA", "INFO", "https://example.com/a", {
        kind: "identity_jsonld_absence",
      }),
    ];
    const [group] = buildHealthFixes(issues, 500);
    expect(group.pages).toHaveLength(1);
    expect(group.pages[0].action).toBe("fix");
    expect(group.guidance).toBe("fix");
  });

  it("splits a mixed group into page fixes and not-audited URLs", () => {
    const issues = [
      issue("BROKEN_LINK", "CRITICAL", "https://example.com/dead", { statusCode: 404 }),
      issue("BROKEN_LINK", "CRITICAL", "https://example.com/blocked", { statusCode: 429 }),
    ];
    const groups = buildHealthFixes(issues, 500);
    const fix = groups.find((group) => group.guidance === "fix");
    const crawl = groups.find((group) => group.guidance === "crawl");
    expect(fix?.pages.map((page) => page.url)).toEqual(["https://example.com/dead"]);
    expect(crawl?.pages.map((page) => page.url)).toEqual(["https://example.com/blocked"]);
    expect(fix?.penalty).toBeGreaterThan(0);
    expect(crawl?.penalty).toBe(0);
    expect(groups.reduce((sum, group) => sum + group.penalty, 0)).toBe(fix?.penalty);
  });

  it("reports when the stored score cannot be reproduced from the stored issues", () => {
    const issues = [issue("MISSING_ALT", "WARNING", "https://example.com/a")];
    const brief = buildCrawlHealthBrief({
      site: { id: "site-1", domain: "example.com" },
      crawl: { ...crawl, healthScore: 42 },
      issues,
      coverage,
    });
    expect(brief.score.stored).toBe(42);
    expect(brief.score.computed).toBe(computeHealthScore(issues, 500));
    expect(brief.score.reconciled).toBe(false);
  });

  it("produces a prompt-ready text form", () => {
    const issues = [
      issue("MISSING_ALT", "WARNING", "https://example.com/a"),
      issue("MISSING_ALT", "WARNING", "https://example.com/b"),
    ];
    const brief = buildCrawlHealthBrief({
      site: { id: "site-1", domain: "example.com" },
      crawl,
      issues,
      coverage,
    });
    const text = formatCrawlHealthBrief(brief);
    expect(text).toContain("example.com");
    expect(text).toContain("Fix queue:");
    expect(text).toContain("2 pages");
  });
});
