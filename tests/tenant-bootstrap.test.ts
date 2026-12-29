import { readFileSync } from "node:fs";

import { beforeEach, describe, expect, it, vi } from "vitest";

const extract = vi.hoisted(() =>
  vi.fn(async () => ({
    extracted: ["services"],
    unattributed: [],
    pagesRead: 1,
    pageUrls: ["https://site.test/"],
    contentLanguage: "en",
    fields: { services: { value: ["Fitted wardrobes"] } },
    revision: 1,
  }))
);
const resolveContext = vi.hoisted(() => vi.fn(async () => ({
  siteId: "s1", projectId: "p1", domain: "site.test",
  language: "en", country: "GB", audienceCountry: null,
  audience: null, market: null, audienceMarket: null, location: null,
  source: { country: "GB", audienceCountry: null },
})));
const readKnowledge = vi.hoisted(() => vi.fn(async (): Promise<{
  revision: number;
  trustedFields: Record<string, unknown>;
  unconfirmedFields: Record<string, unknown>;
}> => ({
  revision: 1, trustedFields: {}, unconfirmedFields: {},
})));
const createResearchRun = vi.hoisted(() => vi.fn(async () => ({ id: "new-run", status: "QUEUED" })));
const lockKnowledgeSource = vi.hoisted(() => vi.fn(async () => undefined));
const refreshFunnelForSite = vi.hoisted(() => vi.fn(async () => undefined));
const runAcquisitionPlan = vi.hoisted(() => vi.fn(async () => ({})));
const runJoinFollowUps = vi.hoisted(() => vi.fn(async () => ({ joined: [], skipped: [], spentMicros: 0 })));
const buildJoinCollectors = vi.hoisted(() => vi.fn(async () => null));
const currentPerformanceWindow = vi.hoisted(() => vi.fn(async () => null));
const readQueryPagePerformance = vi.hoisted(() => vi.fn(async () => []));

vi.mock("@/lib/projects/business-knowledge-extract", () => ({
  extractBusinessKnowledgeFromSite: extract,
}));
vi.mock("@/lib/site/context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/site/context")>();
  return {
    ...actual,
    MissingSiteContextError: class MissingSiteContextError extends Error {},
    resolveSiteContext: resolveContext,
    readBusinessKnowledgeSplit: readKnowledge,
  };
});
vi.mock("@/lib/projects/business-knowledge", () => ({ lockKnowledgeSource }));
vi.mock("@/lib/research/service", () => ({ createResearchRun }));
vi.mock("@/lib/funnel/backfill", () => ({ refreshFunnelForSite }));
vi.mock("@/lib/funnel/acquisition", () => ({ runAcquisitionPlan: runAcquisitionPlan }));
vi.mock("@/lib/funnel/join-runner", () => ({ runJoinFollowUps }));
vi.mock("@/lib/dataforseo/join-collectors", () => ({ buildJoinCollectors }));
vi.mock("@/lib/funnel/gsc-performance", () => ({
  currentPerformanceWindow, readQueryPagePerformance,
}));

import { ensureTenantAnalysis, inspectTenant } from "@/lib/tenants/analysis";
import { MissingSiteContextError } from "@/lib/site/context";

function tenantDb(fields: Record<string, unknown> | null, retired: "site" | "project" | null = null) {
  const siteProfileUpsert = vi.fn(async () => ({}));
  const siteProfileUpdateMany = vi.fn(async () => ({ count: 1 }));
  const siteProfileCreateMany = vi.fn(async () => ({ count: 1 }));
  const siteProfileFindUnique = vi.fn(async () => ({
    projectId: "p1",
    topics: ["Fitted wardrobes"],
    audience: null,
  }));
  const tx = {
    $queryRaw: vi.fn(async () => [{ id: "s1" }]),
    siteProfile: { updateMany: siteProfileUpdateMany, createMany: siteProfileCreateMany },
  };
  const db = {
    $transaction: vi.fn(async (callback: (value: unknown) => Promise<unknown>) => callback(tx)),
    site: {
      findUnique: vi.fn(async () => ({
        id: "s1",
        domain: "site.test",
        projectId: "p1",
        userId: "u1",
        retiredAt: retired === "site" ? new Date() : null,
        project: { retiredAt: retired === "project" ? new Date() : null },
        siteProfile: null,
        researchPolicy: { enabled: true, revision: 7, cadence: "monthly", providers: [], recencyDays: 90 },
      })),
      findUniqueOrThrow: vi.fn(async () => ({
        id: "s1",
        domain: "site.test",
        projectId: "p1",
        userId: "u1",
        siteProfile: null,
        project: { researchBudgetTimeZone: "UTC" },
        researchPolicy: { enabled: true, revision: 7, cadence: "monthly" },
      })),
      count: vi.fn(async () => 0),
    },
    businessKnowledgeDocument: {
      findUnique: vi.fn(async () => ({
        revision: 1,
        acceptedRevision: null,
         revisions: [{ revision: 1, fields }],
      })),
    },
    crawl: {
      findFirst: vi.fn(async () => ({ id: "c1", finishedAt: new Date(), pagesFound: 10, maxPages: 500 })),
    },
    researchRun: {
      findFirst: vi.fn(async () => ({
        id: "r1",
        status: "COMPLETED",
        createdAt: new Date(),
        findingCount: 1,
        sourceCount: 1,
        errorCode: null,
      })),
    },
    opportunity: { count: vi.fn(async () => 1) },
    siteProfile: { upsert: siteProfileUpsert, findUnique: siteProfileFindUnique },
    keyword: { findMany: vi.fn(async () => []), groupBy: vi.fn(async () => []) },
  };
  return { db, siteProfileUpsert, siteProfileUpdateMany, siteProfileCreateMany, siteProfileFindUnique, tx };
}

describe("tenant business-knowledge bootstrap", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveContext.mockResolvedValue({
      siteId: "s1", projectId: "p1", domain: "site.test", language: "en", country: "GB",
      audienceCountry: null, audience: null, market: null, audienceMarket: null, location: null,
      source: { country: "GB", audienceCountry: null },
    });
    extract.mockResolvedValue({
      extracted: ["services"], preserved: [], unattributed: [], pagesRead: 1,
      pageUrls: ["https://site.test/"], contentLanguage: "en",
      fields: { services: { value: ["Fitted wardrobes"] } }, revision: 1,
      crawlPagesNotSent: 0, fetchCandidatesNotSent: 0, pagesUnreadable: 0,
      charactersNotSent: 0, pagesFromCrawl: 1, pagesFetched: 0,
      documentId: "business-p1", state: "created",
    } as never);
    readKnowledge.mockResolvedValue({ revision: 1, trustedFields: {}, unconfirmedFields: {} });
    createResearchRun.mockResolvedValue({ id: "new-run", status: "QUEUED" });
  });
  it.each(["site", "project"] as const)("only reports a retired %s, even on apply", async (retired) => {
    const { db } = tenantDb(null, retired);
    const report = await ensureTenantAnalysis(db as never, "s1", { apply: true });
    expect(report.retired).toBe(true);
    expect(db.site.findUniqueOrThrow).not.toHaveBeenCalled();
    expect(db.researchRun.findFirst).not.toHaveBeenCalled();
    expect(db.opportunity.count).not.toHaveBeenCalled();
  });

  it("counts only this site's research, outstanding joins and detected work", async () => {
    const { db } = tenantDb(null);
    await inspectTenant(db as never, "s1");
    const owner = expect.objectContaining({ projectId: "p1", siteId: "s1" });
    expect(db.researchRun.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: owner }));
    expect(db.opportunity.count).toHaveBeenNthCalledWith(1, { where: owner });
    expect(db.opportunity.count).toHaveBeenNthCalledWith(2, { where: owner });
  });

  it("treats a document with no usable facts as missing", async () => {
    const { db } = tenantDb({ contentLanguage: { value: "en" } });
    const analysis = await inspectTenant(db as never, "s1");
    const step = analysis.steps.find((entry) => entry.step === "business-knowledge");
    expect(step?.status).toBe("missing");
    expect(step?.detail).toMatch(/no usable business facts/);
  });

  it("keeps a document with usable facts as ok", async () => {
    readKnowledge.mockResolvedValue({
      revision: 1, trustedFields: {
        services: { value: ["Fitted wardrobes"], provenance: { kind: "owner_input" }, publicationUse: "approved" },
      }, unconfirmedFields: {},
    });
    const { db } = tenantDb({
      services: {
        value: ["Fitted wardrobes"],
        provenance: { kind: "owner_input", status: "owner_confirmed" },
        publicationUse: "approved",
      },
    });
    const analysis = await inspectTenant(db as never, "s1");
    expect(analysis.steps.find((entry) => entry.step === "business-knowledge")?.status).toBe("ok");
  });

  it("uses the shared tenant bootstrap in the evaluation script", () => {
    const source = readFileSync("scripts/evaluate-need-assessment.ts", "utf8");
    expect(source).toContain("ensureTenantAnalysis");
    expect(source).not.toContain("extractBusinessKnowledgeFromSite");
  });

  it("runs the same extraction in dry-run mode without writing", async () => {
    const { db, siteProfileUpsert } = tenantDb({ contentLanguage: { value: "en" } });
    const analysis = await ensureTenantAnalysis(db as never, "s1", { dryRun: true });
    expect(extract).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ projectId: "p1", siteId: "s1", dryRun: true })
    );
    expect(siteProfileUpsert).not.toHaveBeenCalled();
    expect(analysis.extraction?.extracted).toEqual(["services"]);
  });

  it("uses the revisioned knowledge split and blocks writes on a mismatched context identity", async () => {
    const { db } = tenantDb(null);
    readKnowledge.mockResolvedValue({ revision: 12, trustedFields: {}, unconfirmedFields: {} });
    resolveContext.mockResolvedValue({
      siteId: "another-site", projectId: "p1", domain: "site.test", language: "en",
      country: "GB", audienceCountry: null, audience: null, market: null,
      audienceMarket: null, location: null, source: { country: "GB", audienceCountry: null },
    });
    const analysis = await ensureTenantAnalysis(db as never, "s1", { apply: true, bootstrapOnly: true });
    expect(analysis.ready).toBe(false);
    expect(analysis.steps.find((entry) => entry.step === "site-context")?.status).toBe("failed");
    expect(extract).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(createResearchRun).not.toHaveBeenCalled();
    expect(readKnowledge).toHaveBeenCalledWith(db, "p1");
  });

  it("counts usable unconfirmed observations but distinguishes trusted knowledge", async () => {
    const { db } = tenantDb(null);
    readKnowledge.mockResolvedValue({
      revision: 3, trustedFields: {},
      unconfirmedFields: { services: { value: ["Observed service"], provenance: { status: "assumed" } } },
    });
    let analysis = await inspectTenant(db as never, "s1");
    expect(analysis.steps.find((entry) => entry.step === "business-knowledge")?.status).toBe("ok");
    expect(analysis.steps.find((entry) => entry.step === "business-knowledge")?.detail).toContain("unconfirmed");
    readKnowledge.mockResolvedValue({
      revision: 4,
      trustedFields: { services: { value: ["Trusted service"], provenance: { status: "owner_confirmed" } } },
      unconfirmedFields: {},
    });
    analysis = await inspectTenant(db as never, "s1");
    expect(analysis.steps.find((entry) => entry.step === "business-knowledge")?.detail).toContain("trusted");
  });

  it("preserves an owner profile edit when profile compare-and-swap loses", async () => {
    const { db, siteProfileUpdateMany, siteProfileCreateMany, tx } = tenantDb(null);
    db.site.findUnique.mockResolvedValue({
      id: "s1", domain: "site.test", projectId: "p1", userId: "u1", retiredAt: null,
      project: { retiredAt: null, researchBudgetTimeZone: "UTC" },
      siteProfile: { id: "profile-1", updatedAt: new Date("2026-01-01"), projectId: "p1",
        topics: [], audience: null, language: "en" },
      researchPolicy: { enabled: true, revision: 7, cadence: "monthly" },
    } as never);
    db.site.findUniqueOrThrow.mockResolvedValue({
      id: "s1", domain: "site.test", projectId: "p1", userId: "u1",
      project: { researchBudgetTimeZone: "UTC" },
      siteProfile: { id: "profile-1", updatedAt: new Date("2026-01-01"), projectId: "p1", topics: [], language: "en" },
      researchPolicy: { enabled: true, revision: 7, cadence: "monthly" },
    } as never);
    readKnowledge.mockResolvedValue({
      revision: 1, trustedFields: { services: { value: ["Observed service"] } }, unconfirmedFields: {},
    });
    siteProfileUpdateMany.mockResolvedValue({ count: 0 });
    const analysis = await ensureTenantAnalysis(db as never, "s1", { apply: true, bootstrapOnly: true });
    expect(lockKnowledgeSource).toHaveBeenCalledWith(tx, "p1", "s1", "site.test");
    expect(siteProfileUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: "profile-1", siteId: "s1", projectId: "p1", updatedAt: new Date("2026-01-01"),
      }),
    }));
    expect(siteProfileCreateMany).not.toHaveBeenCalled();
    expect(analysis.steps.some((entry) => entry.status === "pending")).toBe(true);
    expect(createResearchRun).not.toHaveBeenCalled();
  });

  it("bootstraps missing language only and creates the profile with CAS-safe createMany", async () => {
    const { db, siteProfileCreateMany, tx } = tenantDb(null);
    resolveContext.mockRejectedValue(new MissingSiteContextError("s1", "missing language"));
    readKnowledge.mockResolvedValue({
      revision: 2,
      trustedFields: { services: { value: ["Fitted wardrobes"], provenance: { status: "owner_confirmed" } } },
      unconfirmedFields: {},
    });
    extract.mockResolvedValue({
      extracted: [], preserved: [], unattributed: [], pagesRead: 2, pageUrls: [],
      contentLanguage: "fr", fields: {}, revision: 2, crawlPagesNotSent: 0,
      fetchCandidatesNotSent: 0, pagesUnreadable: 0, charactersNotSent: 0,
      pagesFromCrawl: 2, pagesFetched: 0, documentId: "d1", state: "unchanged",
    } as never);
    const analysis = await ensureTenantAnalysis(db as never, "s1", { apply: true, bootstrapOnly: true });
    expect(extract).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      projectId: "p1", siteId: "s1", languageOnly: true,
    }));
    expect(lockKnowledgeSource).toHaveBeenCalledWith(tx, "p1", "s1", "site.test");
    expect(siteProfileCreateMany).toHaveBeenCalledWith({
      data: [{ siteId: "s1", projectId: "p1", language: "fr", topics: ["Fitted wardrobes"] }],
      skipDuplicates: true,
    });
    expect(analysis.extraction?.contentLanguage).toBe("fr");
    resolveContext.mockResolvedValue({
      siteId: "s1", projectId: "p1", domain: "site.test", language: "fr", country: "GB",
      audienceCountry: null, audience: null, market: null, audienceMarket: null, location: null,
      source: { country: "GB", audienceCountry: null },
    });
    expect((await inspectTenant(db as never, "s1")).steps.find((entry) => entry.step === "site-context")?.status).toBe("ok");
  });

  it("does not write a profile when language is still missing", async () => {
    const { db, siteProfileCreateMany, siteProfileUpdateMany } = tenantDb(null);
    resolveContext.mockRejectedValue(new MissingSiteContextError("s1", "missing language"));
    extract.mockResolvedValue({
      extracted: [], preserved: [], unattributed: [], pagesRead: 1, pageUrls: [],
      contentLanguage: null, fields: {}, revision: 0, crawlPagesNotSent: 0,
      fetchCandidatesNotSent: 0, pagesUnreadable: 0, charactersNotSent: 0,
      pagesFromCrawl: 0, pagesFetched: 1, documentId: "", state: "unchanged",
    } as never);
    await ensureTenantAnalysis(db as never, "s1", { apply: true, bootstrapOnly: true });
    expect(siteProfileCreateMany).not.toHaveBeenCalled();
    expect(siteProfileUpdateMany).not.toHaveBeenCalled();
  });

  it("does not queue when extraction is unchanged with no usable facts", async () => {
    const { db } = tenantDb({ contentLanguage: { value: "en" } });
    extract.mockResolvedValue({
      extracted: [], preserved: [], unattributed: [], pagesRead: 1, pageUrls: [],
      contentLanguage: "en", fields: {}, revision: 1, crawlPagesNotSent: 0,
      fetchCandidatesNotSent: 0, pagesUnreadable: 0, charactersNotSent: 0,
      pagesFromCrawl: 1, pagesFetched: 0, documentId: "d1", state: "unchanged",
    } as never);
    await ensureTenantAnalysis(db as never, "s1", { apply: true, bootstrapOnly: true });
    expect(createResearchRun).not.toHaveBeenCalled();
  });

  it("derives topics from ordered observed queries without injecting the site place", async () => {
    const { db, siteProfileUpdateMany } = tenantDb(null);
    db.site.findUnique.mockResolvedValue({
      id: "s1", domain: "site.test", projectId: "p1", userId: "u1", retiredAt: null,
      project: { retiredAt: null, researchBudgetTimeZone: "UTC" },
      siteProfile: { id: "profile-1", updatedAt: new Date("2026-01-01"), projectId: "p1",
        topics: [], audience: null, language: "en" },
      researchPolicy: { enabled: true, revision: 7, cadence: "manual" },
    } as never);
    db.site.findUniqueOrThrow.mockResolvedValue({
      id: "s1", domain: "site.test", projectId: "p1", userId: "u1",
      project: { researchBudgetTimeZone: "UTC" },
      siteProfile: { id: "profile-1", updatedAt: new Date("2026-01-01"), projectId: "p1",
        topics: [], audience: null, language: "en" },
      researchPolicy: { enabled: true, revision: 7, cadence: "manual" },
    } as never);
    db.keyword.groupBy.mockResolvedValue([
      { query: "custom fitted wardrobes", _sum: { impressions: 100 } },
      { query: "Bristol fitted wardrobes", _sum: { impressions: 50 } },
    ] as never);
    readKnowledge.mockResolvedValue({ revision: 1, trustedFields: {}, unconfirmedFields: {} });
    await ensureTenantAnalysis(db as never, "s1", { apply: true, bootstrapOnly: true });
    expect(siteProfileUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { topics: ["custom fitted wardrobes", "Bristol fitted wardrobes"] },
    }));
  });

  it("queues one project-local scheduled run with the pinned site snapshot and skips refresh work", async () => {
    const { db } = tenantDb({
      services: { value: ["Fitted wardrobes"], provenance: { status: "owner_confirmed" } },
    });
    db.site.findUnique.mockResolvedValue({
      id: "s1", domain: "site.test", projectId: "p1", userId: "u1", retiredAt: null,
      project: { retiredAt: null, researchBudgetTimeZone: "UTC" },
      siteProfile: { id: "profile-1", updatedAt: new Date("2026-01-01"), projectId: "p1",
        topics: ["Fitted wardrobes"], audience: null },
      researchPolicy: { enabled: true, revision: 7, cadence: "monthly" },
    } as never);
    readKnowledge.mockResolvedValue({
      revision: 1,
      trustedFields: { services: { value: ["Fitted wardrobes"], provenance: { status: "owner_confirmed" } } },
      unconfirmedFields: {},
    });
    db.researchRun.findFirst.mockResolvedValue({
      id: "r-old", status: "FAILED", createdAt: new Date("2025-01-01"),
      findingCount: 0, sourceCount: 0, errorCode: "old", policyRevision: 7,
    } as never);
    db.siteProfile.findUnique.mockResolvedValue({
      projectId: "p1", topics: ["Fitted wardrobes"], audience: null,
    } as never);
    createResearchRun.mockResolvedValue({ id: "scheduled-1", status: "COMPLETED" } as never);
    await ensureTenantAnalysis(db as never, "s1", {
      apply: true, bootstrapOnly: true, now: new Date("2026-10-21T12:00:00Z"),
    });
    expect(createResearchRun).toHaveBeenCalledTimes(1);
    expect(createResearchRun).toHaveBeenCalledWith(
      "s1", expect.objectContaining({ kind: "MARKET", trigger: "SCHEDULED" }),
      "u1", "monthly:2026-10-01", { projectId: "p1", domain: "site.test" },
    );
    expect(db.researchRun.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ projectId: "p1", siteId: "s1", kind: "MARKET" }),
    }));
    expect(refreshFunnelForSite).not.toHaveBeenCalled();
    expect(runAcquisitionPlan).not.toHaveBeenCalled();
    expect(runJoinFollowUps).not.toHaveBeenCalled();
  });

  it("transitions research from missing to failed to complete, and requires non-empty evidence", async () => {
    const { db } = tenantDb({
      services: { value: ["Fitted wardrobes"], provenance: { status: "owner_confirmed" } },
    });
    db.site.findUnique.mockResolvedValue({
      id: "s1", domain: "site.test", projectId: "p1", userId: "u1", retiredAt: null,
      project: { retiredAt: null, researchBudgetTimeZone: "UTC" },
      siteProfile: { id: "profile-1", updatedAt: new Date("2026-01-01"), projectId: "p1",
        topics: ["Fitted wardrobes"], audience: null },
      researchPolicy: { enabled: true, revision: 7, cadence: "monthly" },
    } as never);
    readKnowledge.mockResolvedValue({
      revision: 1,
      trustedFields: { services: { value: ["Fitted wardrobes"], provenance: { status: "owner_confirmed" } } },
      unconfirmedFields: {},
    });
    db.siteProfile.findUnique.mockResolvedValue({
      projectId: "p1", topics: ["Fitted wardrobes"], audience: null,
    } as never);
    db.researchRun.findFirst.mockResolvedValue(null as never);
    db.opportunity.count.mockResolvedValue(0);
    const missing = await inspectTenant(db as never, "s1");
    expect(missing.steps.find((entry) => entry.step === "research")?.status).toBe("missing");

    createResearchRun.mockResolvedValue({
      id: "failed-run", status: "FAILED", sourceCount: 0, findingCount: 0, errorCode: "queue",
    } as never);
    const failed = await ensureTenantAnalysis(db as never, "s1", {
      apply: true, bootstrapOnly: true,
    });
    expect(failed.steps.find((entry) => entry.step === "research")?.status).toBe("failed");

    db.researchRun.findFirst.mockResolvedValue({
      id: "completed-run", status: "COMPLETED", sourceCount: 1, findingCount: 1, errorCode: null,
      policyRevision: 7,
    } as never);
    const inspected = await inspectTenant(db as never, "s1");
    expect(inspected.ready).toBe(true);
    expect(db.researchRun.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({
      where: expect.objectContaining({ policyRevision: 7 }),
    }));

    db.researchRun.findFirst.mockResolvedValue({
      id: "empty-run", status: "COMPLETED", sourceCount: 0, findingCount: 0, errorCode: null,
      policyRevision: 7,
    } as never);
    expect((await inspectTenant(db as never, "s1")).steps.find((entry) => entry.step === "research")?.status)
      .toBe("missing");
    expect((await inspectTenant(db as never, "s1")).ready).toBe(false);
  });

  it("reports a complete dry-run input as ready", async () => {
    const { db } = tenantDb(null);
    db.site.findUnique.mockResolvedValue({
      id: "s1", domain: "site.test", projectId: "p1", userId: "u1", retiredAt: null,
      project: { retiredAt: null, researchBudgetTimeZone: "UTC" },
      siteProfile: { id: "profile-1", updatedAt: new Date("2026-01-01"), projectId: "p1",
        topics: ["Fitted wardrobes"], audience: null },
      researchPolicy: { enabled: true, revision: 7, cadence: "monthly" },
    } as never);
    readKnowledge.mockResolvedValue({
      revision: 1,
      trustedFields: { services: { value: ["Fitted wardrobes"], provenance: { status: "owner_confirmed" } } },
      unconfirmedFields: {},
    });
    db.opportunity.count.mockResolvedValue(0);
    const analysis = await ensureTenantAnalysis(db as never, "s1", { dryRun: true });
    expect(analysis.ready).toBe(true);
  });
});
