import { describe, expect, it } from "vitest";

import { pageHostScope, pageIdentity } from "@/lib/opportunities/page-identity";
import {
  buildMonthlyCardEvidence,
  type MonthlyCardEvidenceRow,
} from "@/lib/reports/monthly-card-evidence";
import { normalizeAuditPage } from "@/lib/reports/monthly-action-audit";
import {
  monthlyInterventionDedupKey,
  monthlyInterventionPageKey,
  monthlyInterventionTargetUrl,
} from "@/lib/reports/monthly-intervention-store";
import { interventionPageKey } from "@/lib/reports/monthly-interventions";
import { runTool, type AnalystToolDeps } from "@/lib/reports/monthly-review-analyst";

describe("pageIdentity", () => {
  it("returns path+query without host, fragment or trailing path slash", () => {
    expect(pageIdentity("https://example.test/Guide/#faq")).toBe("/Guide");
    expect(pageIdentity("https://other.test/Guide/?lang=es#faq")).toBe("/Guide?lang=es");
    expect(pageIdentity("/guide?ref=news#faq")).toBe("/guide?ref=news");
    expect(pageIdentity("/guide/")).toBe("/guide");
    expect(pageIdentity("/")).toBe("/");
    expect(pageIdentity("")).toBe("");
    expect(pageHostScope("https://www.Example.test/guide")).toBe("example.test");
    expect(pageHostScope("https://other.test/guide")).toBe("other.test");
    expect(pageHostScope("/guide")).toBeNull();
  });

  it("keeps locale, path case, different hosts' scope and meaningful query params distinct", () => {
    expect(pageIdentity("/es/guide")).not.toBe(pageIdentity("/guide"));
    expect(pageIdentity("/es/guide")).not.toBe(pageIdentity("/fr/guide"));
    expect(pageIdentity("/Guide")).not.toBe(pageIdentity("/guide"));
    expect(pageIdentity("/guide?lang=es")).not.toBe(pageIdentity("/guide"));
    expect(pageIdentity("/guide?a=1&b=2")).not.toBe(pageIdentity("/guide?b=2&a=1"));
    expect(pageIdentity("/guide?page=2")).not.toBe(pageIdentity("/guide?page=3"));
  });

  it("matches Unicode NFC and percent-encoding without decoding reserved delimiters", () => {
    const frenchNfc = "/fr/actualités";
    const frenchNfd = "/fr/actualite\u0301s";
    const encodedNfc = "/fr/actualit%C3%A9s";
    const encodedLowerHex = "/fr/actualit%c3%a9s";
    const encodedNfd = "/fr/actualite%CC%81s";

    expect(pageIdentity(frenchNfc)).toBe(pageIdentity(frenchNfd));
    expect(pageIdentity(frenchNfc)).toBe(pageIdentity(encodedNfc));
    expect(pageIdentity(frenchNfc)).toBe(pageIdentity(encodedLowerHex));
    expect(pageIdentity(frenchNfc)).toBe(pageIdentity(encodedNfd));
    expect(pageIdentity(encodedNfc)).toBe("/fr/actualités");
    expect(pageIdentity("/fr/caf%C3%A9?ville=Saint-Pierre-en-Port")).toBe(
      pageIdentity("/fr/café?ville=Saint-Pierre-en-Port")
    );
    expect(pageIdentity("/fr/actualité")).not.toBe(pageIdentity("/fr/actualite"));

    // Reserved delimiters stay encoded and distinct from their literal delimiter.
    expect(pageIdentity("/fr/a%2Fb")).toBe("/fr/a%2Fb");
    expect(pageIdentity("/fr/a%2Fb")).not.toBe(pageIdentity("/fr/a/b"));
    expect(pageIdentity("/fr/a%2fb")).toBe(pageIdentity("/fr/a%2Fb"));
    expect(pageIdentity("/fr/a%3Fb")).not.toBe(pageIdentity("/fr/a?b"));
    expect(pageIdentity("/fr/a%23b")).not.toBe(pageIdentity("/fr/a"));
    expect(pageIdentity("/page?q=a%26b")).not.toBe(pageIdentity("/page?q=a&b"));
    expect(pageIdentity("/page?q=a%3Db")).not.toBe(pageIdentity("/page?q=a=b"));
    expect(pageIdentity("/page?q=%252F")).toBe("/page?q=%252F");
    expect(pageIdentity("/fr/caf%E9")).toBe("/fr/caf%E9");
    expect(pageIdentity("/fr/caf%E9")).not.toBe(pageIdentity("/fr/café"));
    // Unreserved percent escapes are equivalent to their literal character.
    expect(pageIdentity("/page%7E1")).toBe(pageIdentity("/page~1"));
    expect(pageIdentity("/page/%41")).toBe(pageIdentity("/page/A"));
  });
});

describe("monthly URL comparisons share pageIdentity", () => {
  it("uses the shared identity in the audit, interventions and intervention store", () => {
    expect(normalizeAuditPage("https://example.test/Fr/actualit%C3%A9s/#x")).not.toBe(
      normalizeAuditPage("/fr/actualites") // decomposing accents is not Unicode normalization
    );
    expect(normalizeAuditPage("https://example.test/Fr/actualit%C3%A9s/#x")).toBe(
      normalizeAuditPage("/Fr/actualités")
    );
    expect(normalizeAuditPage("/Fr/actualités")).not.toBe(normalizeAuditPage("/fr/actualités"));
    expect(normalizeAuditPage("/fr/a%2Fb")).not.toBe(normalizeAuditPage("/fr/a/b"));

    expect(interventionPageKey("/fr/actualités")).toBe(interventionPageKey("/fr/actualit%C3%A9s"));
    expect(interventionPageKey("/fr/actualit%C3%A9s?lang=fr")).not.toBe(
      interventionPageKey("/fr/actualités?lang=es")
    );
    expect(interventionPageKey("/fr/actualit%C3%A9s#x")).toBe("/fr/actualités");
    expect(interventionPageKey("/fr/a%2Fb")).not.toBe(interventionPageKey("/fr/a/b"));

    expect(monthlyInterventionPageKey("/fr/actualit%C3%A9s")).toBe("/fr/actualités");
    expect(monthlyInterventionPageKey("/fr/actualit%C3%A9s#top")).toBe("/fr/actualités");
    expect(monthlyInterventionPageKey("https://example.test/fr/caf%C3%A9")).toBe("/fr/café");
    expect(monthlyInterventionPageKey("/fr/actualit%C3%A9s?lang=fr")).not.toBe(
      monthlyInterventionPageKey("/fr/actualités?lang=es")
    );

    const base = { projectId: "p1", siteId: "s1", type: "O1_winnable_rank" };
    expect(monthlyInterventionDedupKey({ ...base, targetPage: "/fr/actualit%C3%A9s" })).toBe(
      monthlyInterventionDedupKey({ ...base, targetPage: "/fr/actualités" })
    );
    expect(monthlyInterventionDedupKey({ ...base, targetPage: "/fr/actualit%C3%A9s" })).not.toBe(
      monthlyInterventionDedupKey({ ...base, targetPage: "/fr/actualités?lang=fr" })
    );
    // The URL written for a stored target keeps its stored spelling.
    expect(monthlyInterventionTargetUrl("/fr/actualit%C3%A9s/#top", "example.test")).toBe(
      "https://example.test/fr/actualit%C3%A9s"
    );
    expect(monthlyInterventionTargetUrl("/fr/actualités/?lang=fr#top", "example.test")).toBe(
      "https://example.test/fr/actualités?lang=fr"
    );
  });

  it("normalizes a card's legacy URL target with the shared identity", () => {
    const row: MonthlyCardEvidenceRow = {
      id: "card-fr",
      title: "Refresh the French guide",
      summary: "The guide needs a current answer.",
      type: "O1_winnable_rank",
      dimension: "content",
      status: "detected",
      scoreValue: null,
      detectedBy: "detector",
      firstDetectedAt: new Date("2026-12-01T00:00:00.000Z"),
      dedupKey: "O1:plages:https://example.test/fr/actualit%C3%A9s/#top",
      evidenceClass: "measured",
      scoreInputs: {},
      recommendationDecision: null,
      opportunityExecutions: [],
      tasks: [],
      _count: { opportunityExecutions: 0, tasks: 0 },
    };
    const [card] = buildMonthlyCardEvidence([row]).cards;
    expect(card?.target).toBe("/fr/actualités");
  });
});

describe("monthly analyst read_page comparison", () => {
  type StoredRow = {
    crawlId: string;
    url: string;
    statusCode: number;
    title: string;
    h1s: string[];
    wordCount: number;
    contentText: string;
  };

  function depsFor(rows: StoredRow[], whereSeen: unknown[] = []): AnalystToolDeps {
    return {
      db: {
        keyword: { findMany: async () => [] },
        crawl: {
          findFirst: async () => ({ id: "crawl-1", finishedAt: new Date("2026-12-16T00:00:00.000Z") }),
        },
        auditPage: {
          findMany: async (args) => {
            const where = (args as { where?: Record<string, unknown> }).where ?? {};
            whereSeen.push(where);
            return rows
              .filter((row) => {
                if (where.crawlId !== undefined && row.crawlId !== where.crawlId) return false;
                const status = where.statusCode as { gte?: number; lt?: number } | undefined;
                if (status?.gte !== undefined && row.statusCode < status.gte) return false;
                if (status?.lt !== undefined && row.statusCode >= status.lt) return false;
                const url = where.url as { in?: string[] } | undefined;
                if (url?.in && !url.in.includes(row.url)) return false;
                return true;
              })
              .map((row) => ({
                url: row.url,
                statusCode: row.statusCode,
                title: row.title,
                h1s: row.h1s,
                wordCount: row.wordCount,
                contentText: row.contentText,
              }));
          },
        },
        opportunity: { findMany: async () => [] },
      },
      projectId: "project-1",
      siteId: "site-1",
      cutoff: new Date("2026-12-17T00:00:00.000Z"),
      languageCode: "fr",
      locationCode: null,
    };
  }

  function read(url: string, deps: AnalystToolDeps) {
    return runTool("read_page", { url }, deps, { toolCalls: 0, paidCalls: 0, costMicros: 0 });
  }

  it("finds a page whether the stored URL or the requested URL is percent-encoded or NFC/NFD", async () => {
    const rows: StoredRow[] = [
      {
        crawlId: "crawl-1",
        url: "https://example.com/fr/actualit%C3%A9s?lang=fr",
        statusCode: 200,
        title: "Actualités",
        h1s: ["Actualités"],
        wordCount: 300,
        contentText: "stored encoded copy with lang fr",
      },
      {
        crawlId: "crawl-1",
        url: "https://example.com/fr/café?lang=es",
        statusCode: 200,
        title: "Café",
        h1s: ["Café"],
        wordCount: 300,
        contentText: "stored literal copy with lang es",
      },
      {
        crawlId: "crawl-1",
        url: "https://example.com/fr/redirect%C3%A9",
        statusCode: 301,
        title: "Redirect",
        h1s: [],
        wordCount: 0,
        contentText: "redirect copy must not qualify",
      },
    ];
    const whereSeen: unknown[] = [];
    const deps = depsFor(rows, whereSeen);

    const literalRequest = await read("https://example.com/fr/actualités/?lang=fr", deps);
    expect(literalRequest).toContain('"status":"stored"');
    expect(literalRequest).toContain("stored encoded copy with lang fr");
    expect(literalRequest).toContain('"url":"https://example.com/fr/actualit%C3%A9s?lang=fr"');

    const encodedRequest = await read("https://example.com/fr/caf%c3%a9?lang=es", deps);
    expect(encodedRequest).toContain('"status":"stored"');
    expect(encodedRequest).toContain("stored literal copy with lang es");

    const nfdRequest = await read("/fr/cafe%CC%81?lang=es", deps);
    expect(nfdRequest).toContain('"status":"stored"');
    expect(nfdRequest).toContain("stored literal copy with lang es");

    // Query params and host scope stay distinct; redirects are not stored copies.
    expect(await read("/fr/actualités?lang=es", deps)).toContain('"status":"not_in_crawl"');
    expect(await read("https://other.test/fr/café?lang=es", deps)).toContain('"status":"not_in_crawl"');
    const redirect = await read("/fr/redirect%C3%A9", deps);
    expect(redirect).toContain('"status":"not_in_crawl"');
    expect(redirect).not.toContain("redirect copy must not qualify");

    // The status-code window is still part of every auditPage query.
    expect(whereSeen.length).toBeGreaterThanOrEqual(2);
    for (const where of whereSeen) {
      expect(where).toMatchObject({ statusCode: { gte: 200, lt: 300 } });
    }
  });
});
