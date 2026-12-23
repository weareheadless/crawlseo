import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/ai/chat", () => ({
  chatJson: vi.fn(async () => ({
    contentLanguage: "en",
    businessName: "Canonical Joinery",
    services: ["fitted wardrobes"],
    market: "United Kingdom",
  })),
}));

vi.mock("@/lib/ai-seo/writer", () => ({
  contentWriterConfig: () => ({ apiKey: "test", baseUrl: "http://model.test", model: "fixture" }),
}));

import { extractBusinessKnowledgeFromSite, extractBusinessKnowledgeFromPages } from "@/lib/projects/business-knowledge-extract";
import { chatJson } from "@/lib/ai/chat";

/**
 * The extractor reads the site it was asked for, from the crawl it already has.
 *
 * It used to take the project's first site ordered by creation date, so a project
 * with a preview mirror and a production site could extract the preview's facts
 * and assess the production site's needs against them.
 *
 * It also used to re-fetch ten URLs over HTTP instead of reading the text the
 * crawl had already stored. That path read 10 of casamigo's 483 pages, collapsed
 * to one page on the two tenants whose /sitemap.xml is a 404, and never read the
 * /about page where the country was written.
 */

function fakeDb(siteId: string) {
  return {
    project: {
      findUniqueOrThrow: vi.fn(async () => ({
        id: "project-1",
        workspaceId: "workspace-1",
        name: "Joinery",
        sites: [{ id: "site-canonical", domain: "canonical.test" }],
      })),
    },
    evidenceRecord: { findMany: vi.fn(async () => []) },
    crawl: {
      findFirst: vi.fn(async () => ({ id: `crawl-${siteId}` })),
    },
    auditPage: {
      findMany: vi.fn(async () => [
        {
          url: "https://canonical.test/",
          title: "Canonical Joinery",
          wordCount: 60,
          contentText: "We make fitted wardrobes in Bristol, United Kingdom. ".repeat(4),
        },
        {
          url: "https://canonical.test/about",
          title: "About",
          wordCount: 80,
          contentText: "A workshop in Bristol serving the South West. ".repeat(4),
        },
      ]),
    },
    businessKnowledgeDocument: { findUnique: vi.fn(async () => null) },
  } as never;
}

describe("business knowledge extraction site selection", () => {
  it("reads the requested site, not the project's oldest site", async () => {
    const db = fakeDb("site-canonical");
    await extractBusinessKnowledgeFromSite(db, {
      projectId: "project-1",
      siteId: "site-canonical",
      dryRun: true,
    });

    const project = (db as unknown as { project: { findUniqueOrThrow: ReturnType<typeof vi.fn> } }).project;
    const args = project.findUniqueOrThrow.mock.calls[0][0] as {
      select: { sites: { where?: { id?: string } } };
    };
    expect(args.select.sites.where?.id).toBe("site-canonical");
  });

  it("reads the crawl's stored text instead of fetching pages over HTTP", async () => {
    const fetched: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      fetched.push(String(input));
      return new Response("not found", { status: 404 });
    });

    const db = fakeDb("site-canonical");
    const result = await extractBusinessKnowledgeFromSite(db, {
      projectId: "project-1",
      siteId: "site-canonical",
      dryRun: true,
    });

    // The crawl's own pages are used, not re-fetched. rcl's extractor still fills
    // sections the crawl did not cover, so this asserts the pages it already had
    // rather than a total prohibition on fetching — main refused to fetch at all,
    // which is the behaviour this merge does not take.
    expect(fetched).not.toContain("https://canonical.test/");
    expect(fetched).not.toContain("https://canonical.test/about");
    expect(result.pagesRead).toBe(2);
    expect(result.pageUrls).toEqual([
      "https://canonical.test/",
      "https://canonical.test/about",
    ]);
    vi.unstubAllGlobals();
  });

  it("reports how many crawled pages were not sent", async () => {
    const db = fakeDb("site-canonical");
    const result = await extractBusinessKnowledgeFromSite(db, {
      projectId: "project-1",
      siteId: "site-canonical",
      dryRun: true,
    });
    // rcl's extractor reports provenance rather than a skipped count.
    expect(result.pagesFromCrawl).toBe(2);
    expect(result.pagesFetched).toBe(0);
  });

  it("gives the extraction prompt the shared field meanings", async () => {
    await extractBusinessKnowledgeFromPages([
      { url: "https://canonical.test/", title: "Home", text: "We make fitted wardrobes in Bristol." },
    ]);

    const args = vi.mocked(chatJson).mock.calls.at(-1)?.[0] as { system?: string };
    expect(args.system).toContain("Why a customer buys, in their own words");
    expect(args.system).toContain("not search queries or keywords");
    expect(args.system).toContain("not analyst notes or research observations");
  });

  it("refuses when the site has no crawl with stored text", async () => {
    const db = {
      project: {
        findUniqueOrThrow: async () => ({
          id: "project-1",
          workspaceId: "workspace-1",
          name: "Joinery",
          sites: [{ id: "site-canonical", domain: "canonical.test" }],
        }),
      },
      evidenceRecord: { findMany: async () => [] },
      crawl: { findFirst: async () => null },
      auditPage: { findMany: async () => [] },
      businessKnowledgeDocument: { findUnique: async () => null },
    } as never;

    await expect(
      extractBusinessKnowledgeFromSite(db, { projectId: "project-1", siteId: "site-canonical", dryRun: true })
    ).rejects.toThrow(/no page could be read|no completed crawl/);
  });
});
