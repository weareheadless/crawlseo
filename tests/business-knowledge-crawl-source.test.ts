import { afterEach, describe, expect, it, vi } from "vitest";

const writeBusinessKnowledge = vi.hoisted(() => vi.fn(async () => ({
  documentId: "business-p1", revision: 5, state: "created",
})));
vi.mock("@/lib/projects/business-knowledge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/projects/business-knowledge")>()),
  writeBusinessKnowledge,
}));

import {
  ensureBusinessKnowledge,
  extractBusinessKnowledgeFromSite,
  BusinessKnowledgeMissingError,
} from "@/lib/projects/business-knowledge-extract";

/**
 * The extractor must read the text the crawl already stored. Refetching the same
 * pages was both slower and the main reason extraction failed on sites behind a
 * WAF, so the page source is asserted here, not assumed.
 */

const pages = [
  { url: "https://example.test/", title: "Atelier", contentScore: 90, contentText: "Atelier Céramique in Lyon. Handmade stoneware lamps." },
  { url: "https://example.test/services/lampes", title: "Lampes", contentScore: 70, contentText: "Lampes artisanales en grès, faites main à Lyon." },
  { url: "https://example.test/blog/entretien", title: "Entretien", contentScore: 40, contentText: "Comment entretenir une lampe en grès." },
];

function llm() {
  return new Response(JSON.stringify({
    choices: [{
      message: {
        content: JSON.stringify({
          contentLanguage: "fr",
          businessName: "Atelier Céramique",
          services: ["Lampes artisanales"],
          location: "Lyon",
          // Paraphrased by the model: no page contains this verbatim.
          differentiators: ["Small groups"],
        }),
      },
    }],
  }), { status: 200, headers: { "Content-Type": "application/json" } });
}

function stubFetch(options: { sitemap?: string; page?: boolean } = {}) {
  return vi.fn(async (input: unknown, _init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/sitemap.xml")) return new Response(options.sitemap ?? "<urlset></urlset>", { status: 200 });
    if (url.includes("/chat/completions")) return llm();
    if (options.page === false) throw new Error("network blocked");
    return new Response("<html><head><title>Page</title></head><body>Contenu</body></html>", { status: 200 });
  });
}

function db(crawlPages: typeof pages | null) {
  return {
    project: { findUniqueOrThrow: vi.fn(async () => ({ id: "p1", workspaceId: "w1", name: "Atelier", sites: [{ id: "s1", domain: "example.test" }] })) },
    evidenceRecord: { findMany: vi.fn(async (): Promise<Array<{ dimensions: { url: string }; metrics: object }>> => []) },
    crawl: { findFirst: vi.fn(async () => (crawlPages ? { id: "c1" } : null)) },
    auditPage: {
      findMany: vi.fn(async (args: { select?: { contentText?: unknown } }) => {
        if (!crawlPages) return [];
        return args.select?.contentText
          ? crawlPages.map((page) => ({ url: page.url, title: page.title, contentText: page.contentText }))
          : crawlPages.map((page) => ({ url: page.url, contentScore: page.contentScore }));
      }),
    },
    businessKnowledgeDocument: { findUnique: vi.fn(async () => null) },
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("business knowledge extraction source", () => {
  it("checks an optional research dispatch before extraction work", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const fake = {
      ...db(pages),
      researchRun: { findUnique: vi.fn(async () => null) },
    };
    await expect(ensureBusinessKnowledge(fake as never, {
      projectId: "p1",
      siteId: "s1",
      dispatch: { runId: "run-1", projectId: "p1", siteId: "s1" },
    })).rejects.toThrow("RESEARCH_RUN_DISPATCH_LOST");
    expect(fetch).not.toHaveBeenCalled();
    expect(fake.project.findUniqueOrThrow).not.toHaveBeenCalled();
  });

  it("passes a verified dispatch through extraction to the transactional knowledge write", async () => {
    vi.stubEnv("CONTENT_LLM_API_KEY", "test-key");
    vi.stubEnv("CONTENT_LLM_BASE_URL", "https://llm.test/v1");
    vi.stubEnv("CONTENT_LLM_MODEL", "test-model");
    vi.stubGlobal("fetch", stubFetch());
    const dispatch = { runId: "run-1", projectId: "p1", siteId: "s1" };
    const fake = {
      ...db(pages),
      researchRun: { findUnique: vi.fn(async () => ({ id: "run-1" })) },
    };
    await ensureBusinessKnowledge(fake as never, { projectId: "p1", siteId: "s1", dispatch });
    expect(writeBusinessKnowledge).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Object),
      undefined,
      expect.objectContaining({ siteId: "s1", dispatch }),
    );
  });

  it("rechecks dispatch immediately before fallback fetches and inference", async () => {
    vi.stubEnv("CONTENT_LLM_API_KEY", "test-key");
    vi.stubEnv("CONTENT_LLM_BASE_URL", "https://llm.test/v1");
    vi.stubEnv("CONTENT_LLM_MODEL", "test-model");
    const fetch = stubFetch();
    vi.stubGlobal("fetch", fetch);
    const findUnique = vi.fn(async () => ({ id: "run-1" }));
    const fake = { ...db(null), researchRun: { findUnique } };
    const dispatch = { runId: "run-1", projectId: "p1", siteId: "s1" };

    await extractBusinessKnowledgeFromSite(fake as never, {
      projectId: "p1", siteId: "s1", dryRun: true, dispatch,
    });

    expect(findUnique).toHaveBeenCalledTimes(fetch.mock.calls.length);
    expect(fetch.mock.calls.map(([url]) => String(url))).toContain("https://example.test/sitemap.xml");
    expect(fetch.mock.calls.some(([url]) => String(url).includes("/chat/completions"))).toBe(true);
  });

  it("does not swallow dispatch loss from a fallback page fetch", async () => {
    vi.stubEnv("CONTENT_LLM_API_KEY", "test-key");
    const fetch = vi.fn(async () => new Response("<urlset></urlset>", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const findUnique = vi.fn()
      .mockResolvedValueOnce({ id: "run-1" })
      .mockResolvedValueOnce(null);
    const fake = { ...db(null), researchRun: { findUnique } };

    await expect(extractBusinessKnowledgeFromSite(fake as never, {
      projectId: "p1", siteId: "s1", dryRun: true,
      dispatch: { runId: "run-1", projectId: "p1", siteId: "s1" },
    })).rejects.toThrow("RESEARCH_RUN_DISPATCH_LOST");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects a dispatch for another site before checking authority", async () => {
    const findUnique = vi.fn();
    const fake = { ...db(pages), researchRun: { findUnique } };
    await expect(ensureBusinessKnowledge(fake as never, {
      projectId: "p1",
      siteId: "s1",
      dispatch: { runId: "run-1", projectId: "p1", siteId: "s2" },
    })).rejects.toThrow("RESEARCH_RUN_DISPATCH_MISMATCH");
    expect(findUnique).not.toHaveBeenCalled();
  });

  it("keeps traffic and sitemap fallbacks on the requested active site", async () => {
    vi.stubEnv("CONTENT_LLM_API_KEY", "test-key");
    vi.stubEnv("CONTENT_LLM_BASE_URL", "https://llm.test/v1");
    vi.stubEnv("CONTENT_LLM_MODEL", "test-model");
    const fetch = stubFetch({ sitemap: "<loc>https://other.example.test/blog</loc>" });
    vi.stubGlobal("fetch", fetch);
    const client = db(null);
    client.evidenceRecord.findMany.mockResolvedValue([
      { dimensions: { url: "https://example.test/offers" }, metrics: {} },
      { dimensions: { url: "https://other.example.test/offers" }, metrics: {} },
    ]);
    const result = await extractBusinessKnowledgeFromSite(client as never, { projectId: "p1", siteId: "s1", dryRun: true });
    expect(client.evidenceRecord.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { projectId: "p1", siteId: "s1", kind: "gsc_page", supersededById: null,
        site: { projectId: "p1", retiredAt: null, project: { retiredAt: null } } },
    }));
    expect(result.pageUrls).toEqual(["https://example.test/", "https://example.test/offers"]);
    expect(fetch.mock.calls.some(([url]) => String(url).includes("other.example.test"))).toBe(false);
  });

  it("reads the crawl's stored text instead of refetching the site", async () => {
    vi.stubEnv("CONTENT_LLM_API_KEY", "test-key");
    vi.stubEnv("CONTENT_LLM_BASE_URL", "https://llm.test/v1");
    vi.stubEnv("CONTENT_LLM_MODEL", "test-model");
    const fetch = stubFetch();
    vi.stubGlobal("fetch", fetch);

    const result = await extractBusinessKnowledgeFromSite(db(pages) as never, { projectId: "p1", siteId: "s1", dryRun: true });

    expect(result.pagesFromCrawl).toBe(3);
    expect(result.extracted).toContain("differentiators");
    expect(result.unattributed).toEqual(["differentiators"]);
    expect(result.pagesFetched).toBe(0);
    expect(result.pagesUnreadable).toBe(0);
    expect(result.extracted).toEqual(["businessName", "services", "location", "differentiators"]);
    // Only the sitemap and the model were called: no page was re-fetched.
    const pageFetches = fetch.mock.calls.map(([url]) => String(url)).filter((url) => url === "https://example.test/");
    expect(pageFetches).toHaveLength(0);
  });

  it("uses the fullest stored duplicate and reports omitted crawl pages and characters", async () => {
    vi.stubEnv("CONTENT_LLM_API_KEY", "test-key");
    vi.stubEnv("CONTENT_LLM_BASE_URL", "https://llm.test/v1");
    vi.stubEnv("CONTENT_LLM_MODEL", "test-model");
    const fetch = stubFetch({ sitemap: "<urlset></urlset>" });
    vi.stubGlobal("fetch", fetch);
    const crawlRows = Array.from({ length: 11 }, (_, index) => ({
      url: `https://example.test/section-${index}`,
      title: `Short ${index}`,
      contentScore: 50 - index,
      contentText: `short ${index}`,
      wordCount: 2,
    }));
    crawlRows.push({
      url: "https://example.test/section-0",
      title: "Full copy",
      contentScore: 1,
      contentText: `${"Canonical complete business facts. ".repeat(230)}TAIL`,
      wordCount: 800,
    });
    const client = db(null);
    client.crawl.findFirst.mockResolvedValue({ id: "c1" });
    client.auditPage.findMany.mockImplementation(async (args: { select?: { contentText?: unknown } }) =>
      args.select?.contentText
        ? crawlRows.map(({ url, title, contentText, wordCount }) => ({ id: url + title, url, title, contentText, wordCount }))
        : crawlRows.map(({ url, contentScore }) => ({ url, contentScore })));

    const result = await extractBusinessKnowledgeFromSite(client as never, {
      projectId: "p1", siteId: "s1", dryRun: true,
    });
    expect(result.pagesFromCrawl).toBe(10);
    expect(result.crawlPagesNotSent).toBe(1);
    expect(result.pageUrls).toContain("https://example.test/section-0");
    expect(result.charactersNotSent).toBeGreaterThan(0);
    expect(result.pagesRead).toBe(10);
    expect(fetch.mock.calls.some(([url]) => String(url).includes("/section-0"))).toBe(false);
    const modelCall = fetch.mock.calls.find(([url]) => String(url).includes("/chat/completions"));
    expect(modelCall).toBeDefined();
    const body = JSON.parse(String(modelCall?.[1]?.body)) as {
      messages: Array<{ content: string }>;
    };
    expect(body.messages.some(({ content }) => content.includes("Full copy"))).toBe(true);
    expect(body.messages.some(({ content }) => content.includes("TAIL"))).toBe(false);
  });

  it("counts crawl candidates omitted by the page budget without fetching them", async () => {
    vi.stubEnv("CONTENT_LLM_API_KEY", "test-key");
    vi.stubEnv("CONTENT_LLM_BASE_URL", "https://llm.test/v1");
    vi.stubEnv("CONTENT_LLM_MODEL", "test-model");
    const locs = Array.from({ length: 12 }, (_, i) => `<loc>https://example.test/section-${i}/</loc>`).join("");
    const fetch = stubFetch({ sitemap: `<urlset>${locs}</urlset>` });
    vi.stubGlobal("fetch", fetch);
    const client = db(pages.slice(0, 1));
    const result = await extractBusinessKnowledgeFromSite(client as never, {
      projectId: "p1", siteId: "s1", dryRun: true,
    });
    expect(result.fetchCandidatesNotSent).toBeGreaterThan(0);
    expect(result.pagesFetched).toBeLessThanOrEqual(9);
    expect(fetch.mock.calls.filter(([url]) => String(url).includes("/section-")).length)
      .toBe(result.pagesFetched);
  });

  it("follows same-host redirects but never fetches an off-site redirect target", async () => {
    vi.stubEnv("CONTENT_LLM_API_KEY", "test-key");
    vi.stubEnv("CONTENT_LLM_BASE_URL", "https://llm.test/v1");
    vi.stubEnv("CONTENT_LLM_MODEL", "test-model");
    const urls: string[] = [];
    const fetch = vi.fn(async (input: unknown) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("/sitemap.xml")) return new Response(
        "<urlset><loc>https://example.test/redirect</loc><loc>https://example.test/offsite</loc></urlset>",
        { status: 200 },
      );
      if (url.includes("/redirect")) return new Response(null, {
        status: 302, headers: { location: "/final" },
      });
      if (url.endsWith("/offsite")) return new Response(null, {
        status: 302, headers: { location: "https://evil.test/landing" },
      });
      if (url.endsWith("/final")) return new Response(
        "<html><title>Final</title><body>Useful page text on the final destination.</body></html>",
        { status: 200 },
      );
      if (url.includes("/chat/completions")) return llm();
      return new Response("<html><body>Home page text.</body></html>", { status: 200 });
    });
    vi.stubGlobal("fetch", fetch);
    const result = await extractBusinessKnowledgeFromSite(db(null) as never, {
      projectId: "p1", siteId: "s1", dryRun: true,
    });
    expect(urls).toContain("https://example.test/final");
    expect(urls).not.toContain("https://evil.test/landing");
    expect(result.pageUrls).toContain("https://example.test/final");
  });

  it("falls back to fetching only when the site has no crawl", async () => {
    vi.stubEnv("CONTENT_LLM_API_KEY", "test-key");
    vi.stubEnv("CONTENT_LLM_BASE_URL", "https://llm.test/v1");
    vi.stubEnv("CONTENT_LLM_MODEL", "test-model");
    vi.stubGlobal("fetch", stubFetch());

    const result = await extractBusinessKnowledgeFromSite(db(null) as never, { projectId: "p1", siteId: "s1", dryRun: true });

    expect(result.pagesFromCrawl).toBe(0);
    expect(result.pagesFetched).toBeGreaterThan(0);
  });

  it("keeps a usable document and extracts nothing new", async () => {
    vi.stubEnv("CONTENT_LLM_API_KEY", "test-key");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const fake = db(null);
    (fake as unknown as { businessKnowledgeDocument: { findUnique: () => Promise<unknown> } }).businessKnowledgeDocument = {
      findUnique: vi.fn(async () => ({
        logicalId: "business-p1",
        revision: 3,
         revisions: [{ revision: 3, fields: { services: { value: ["Lampes artisanales"], provenance: { kind: "owner_input", status: "owner_confirmed" }, publicationUse: "approved" } } }],
      })),
    };

    const result = await ensureBusinessKnowledge(fake as never, { projectId: "p1", siteId: "s1" });

    expect(result.state).toBe("existing");
    expect(result.revision).toBe(3);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects a malformed pinned document revision before fetching or inference", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const fake = db(pages);
    fake.businessKnowledgeDocument.findUnique.mockResolvedValue({
      logicalId: "business-p1", revision: 4,
      revisions: [{ revision: 3, fields: {} }],
    } as never);
    await expect(extractBusinessKnowledgeFromSite(fake as never, {
      projectId: "p1", siteId: "s1",
    })).rejects.toThrow(/Current document revision is missing/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects invalid snapshot fields before fetching", async () => {
    const fake = db(pages);
    fake.businessKnowledgeDocument.findUnique.mockResolvedValue({
      logicalId: "business-p1", revision: 4,
      revisions: [{ revision: 4, fields: [] }],
    } as never);
    await expect(extractBusinessKnowledgeFromSite(fake as never, {
      projectId: "p1", siteId: "s1",
    })).rejects.toThrow(/Invalid current document fields/);
  });

  it("preserves existing fields and writes with the original source and pinned revision", async () => {
    vi.stubEnv("CONTENT_LLM_API_KEY", "test-key");
    vi.stubEnv("CONTENT_LLM_BASE_URL", "https://llm.test/v1");
    vi.stubEnv("CONTENT_LLM_MODEL", "test-model");
    vi.stubGlobal("fetch", stubFetch());
    writeBusinessKnowledge.mockClear();
    const client = db(pages);
    client.businessKnowledgeDocument.findUnique.mockResolvedValue({
      logicalId: "business-p1", revision: 8,
      revisions: [{ revision: 8, fields: {
        services: { value: ["Owner-approved service"], provenance: { kind: "owner_input" }, publicationUse: "approved" },
      } }],
    } as never);
    const result = await extractBusinessKnowledgeFromSite(client as never, { projectId: "p1", siteId: "s1" });
    expect(result.preserved).toContain("services");
    const [writeInput, _auth, _actor, source] = writeBusinessKnowledge.mock.calls[0] as unknown as [
      Record<string, unknown>, unknown, unknown, Record<string, unknown>,
    ];
    expect(writeInput.expectedRevision).toBe(8);
    expect((writeInput.changes as Record<string, unknown>).services).toBeUndefined();
    expect(source).toMatchObject({ client: client, siteId: "s1", domain: "example.test" });
  });

  it.each([
    { contentLanguage: "fr" },
    {},
  ])("does not write when inference yields no business fields: %j", async (payload) => {
    vi.stubEnv("CONTENT_LLM_API_KEY", "test-key");
    vi.stubEnv("CONTENT_LLM_BASE_URL", "https://llm.test/v1");
    vi.stubEnv("CONTENT_LLM_MODEL", "test-model");
    const fetch = stubFetch();
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) =>
      String(input).includes("/chat/completions")
        ? new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }] }), { status: 200 })
        : fetch(input)));
    writeBusinessKnowledge.mockClear();
    const result = await extractBusinessKnowledgeFromSite(db(pages) as never, {
      projectId: "p1", siteId: "s1",
    });
    expect(result.state).toBe("unchanged");
    expect(writeBusinessKnowledge).not.toHaveBeenCalled();
  });

  it("does not write in language-only mode", async () => {
    vi.stubEnv("CONTENT_LLM_API_KEY", "test-key");
    vi.stubEnv("CONTENT_LLM_BASE_URL", "https://llm.test/v1");
    vi.stubEnv("CONTENT_LLM_MODEL", "test-model");
    vi.stubGlobal("fetch", stubFetch());
    writeBusinessKnowledge.mockClear();
    await extractBusinessKnowledgeFromSite(db(pages) as never, {
      projectId: "p1", siteId: "s1", languageOnly: true,
    });
    expect(writeBusinessKnowledge).not.toHaveBeenCalled();
  });

  it("fails with a named reason when no page can be read", async () => {
    vi.stubEnv("CONTENT_LLM_API_KEY", "test-key");
    vi.stubEnv("CONTENT_LLM_BASE_URL", "https://llm.test/v1");
    vi.stubEnv("CONTENT_LLM_MODEL", "test-model");
    vi.stubGlobal("fetch", stubFetch({ page: false }));

    await expect(ensureBusinessKnowledge(db(null) as never, { projectId: "p1", siteId: "s1" }))
      .rejects.toBeInstanceOf(BusinessKnowledgeMissingError);
    await expect(ensureBusinessKnowledge(db(null) as never, { projectId: "p1", siteId: "s1" }))
      .rejects.toThrow("BUSINESS_KNOWLEDGE_MISSING");
  });
});

describe("business knowledge facts without a page source", () => {
  it("accepts a null evidence URI: no page contained the value verbatim", async () => {
    const { businessKnowledgeFieldsSchema } = await import("@/lib/projects/business-knowledge");
    const parsed = businessKnowledgeFieldsSchema.safeParse({
      differentiators: {
        value: ["Small groups"],
        provenance: {
          kind: "ai_observation",
          sourceId: "crawler-extractor",
          originSystem: "crawlseo",
          originRecordId: "abc123",
          originRevision: null,
          actor: { type: "model", id: "crawler-extractor" },
          status: "assumed",
          recordedAt: "2026-11-21T10:00:00.000Z",
          observedAt: "2026-11-21T10:00:00.000Z",
          evidenceUri: null,
        },
        publicationUse: "internal_only",
      },
    });
    expect(parsed.success).toBe(true);
  });
});
