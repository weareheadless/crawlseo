import { beforeEach, describe, expect, it, vi } from "vitest";

const mockDb = vi.hoisted(() => ({
  researchRun: { findUnique: vi.fn(), count: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  $transaction: vi.fn(),
  tx: {
    $queryRaw: vi.fn(),
    site: { findUnique: vi.fn() },
    researchPolicy: { findUnique: vi.fn() },
    researchRun: { updateMany: vi.fn(), count: vi.fn() },
    job: { findUnique: vi.fn() },
  },
}));

vi.mock("@/lib/db", () => ({ db: mockDb }));
vi.mock("@/lib/research/providers/google-news-rss", () => ({ fetchGoogleNewsRssSearch: vi.fn() }));
vi.mock("@/lib/research/service", () => ({
  createResearchAction: vi.fn(), createResearchFinding: vi.fn(), saveResearchSources: vi.fn(),
}));
vi.mock("@/lib/agent-tasks/service", () => ({ createAgentTaskForAction: vi.fn() }));
vi.mock("@/lib/research/content", () => ({ generateDraftForAction: vi.fn() }));
vi.mock("@/lib/research/automation", () => ({ autoAgentDecision: vi.fn() }));
vi.mock("@/lib/research/synthesizer", () => ({ synthesizeResearch: vi.fn() }));
vi.mock("@/lib/site/context", () => ({
  countryFromText: vi.fn(() => null),
  resolveSiteContext: vi.fn(async () => ({
    siteId: "site-1", projectId: "project-1", domain: "example.com",
    language: "en", country: "US", market: null, location: null,
    topics: [], audience: null,
    source: { language: "site_profile", country: "language", location: "unknown" },
  })),
}));
vi.mock("@/lib/connectors/events", () => ({ emitConnectorEvent: vi.fn() }));

import { runResearchRun } from "@/lib/research/runner";

const run = {
  id: "run-1", status: "QUEUED", updatedAt: new Date("2026-10-14T00:00:00Z"),
  createdAt: new Date("2026-10-01T01:00:00Z"), promptVersion: "research-v1",
  kind: "MARKET", siteId: "site-1", projectId: "project-1", policyRevision: 3,
  providerSet: ["reddit"], recencyDays: 30, topics: ["topic"], brief: { language: "en" },
  site: { id: "site-1", domain: "example.com", projectId: "project-1", project: { researchBudgetTimeZone: "UTC" },
    connectorBinding: null, siteProfile: { constraints: {} },
    researchPolicy: { revision: 4, enabled: true, providers: ["reddit"], monthlyBudget: 9, maxSources: 30, recencyDays: 30 } },
  findings: [],
};

describe("queued research run policy fencing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.researchRun.findUnique.mockResolvedValue(run);
    mockDb.researchRun.count.mockResolvedValue(1);
    mockDb.$transaction.mockImplementation(async (callback: (tx: typeof mockDb.tx) => unknown) => callback(mockDb.tx));
    mockDb.tx.site.findUnique.mockResolvedValue({ projectId: "project-1", retiredAt: null });
    mockDb.tx.researchPolicy.findUnique.mockResolvedValue({ revision: 4, enabled: true });
    mockDb.tx.researchRun.updateMany.mockResolvedValue({ count: 1 });
    mockDb.tx.researchRun.count.mockResolvedValue(0);
    mockDb.tx.job.findUnique.mockResolvedValue({ id: "job-1" });
  });

  it("does not dispatch a run created under an older policy revision", async () => {
    await expect(runResearchRun("run-1")).rejects.toThrow(
      "Research policy changed before this queued run could be dispatched; create a fresh run",
    );
    expect(mockDb.tx.researchRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: "run-1", siteId: "site-1", projectId: "project-1", kind: "MARKET", policyRevision: 3,
      }),
      data: expect.objectContaining({ status: "FAILED", errorCode: "RESEARCH_POLICY_CHANGED" }),
    }));
    expect(mockDb.tx.researchRun.updateMany).toHaveBeenCalledTimes(1);
  });

  it("relocks the original queued revision and checks fresh authority after a serialization conflict", async () => {
    mockDb.tx.researchPolicy.findUnique.mockResolvedValueOnce({ revision: 3, enabled: true });
    mockDb.tx.researchRun.updateMany.mockRejectedValueOnce({ code: "P2034" });
    await expect(runResearchRun(run.id)).rejects.toThrow("Research policy changed");
    expect(mockDb.$transaction).toHaveBeenCalledTimes(2);
    expect(mockDb.tx.$queryRaw).toHaveBeenCalledTimes(6);
    expect(mockDb.tx.researchRun.updateMany.mock.calls.map(([args]) => args.data.status)).toEqual(["RUNNING", "FAILED"]);
    for (const [args] of mockDb.tx.researchRun.updateMany.mock.calls) {
      expect(args.where).toMatchObject({ status: { equals: "QUEUED" }, updatedAt: run.updatedAt });
    }
  });

  it.each([["P2034", 3], ["P2025", 1]] as const)("bounds retries for %s", async (code, attempts) => {
    mockDb.tx.researchRun.updateMany.mockRejectedValue({ code });
    await expect(runResearchRun(run.id)).rejects.toEqual({ code });
    expect(mockDb.$transaction).toHaveBeenCalledTimes(attempts);
  });

  it("rejects queued jobs whose expected site or project does not match the run", async () => {
    await expect(runResearchRun("run-1", { siteId: "other-site", projectId: "other-project" }))
      .rejects.toThrow("RESEARCH_RUN_SITE_MISMATCH");
    expect(mockDb.$transaction).not.toHaveBeenCalled();
  });

  it("does not claim a run with an invalid queue lease", async () => {
    await expect(runResearchRun("run-1", { lease: { jobId: "job-1", workerId: "", attempt: 1 } }))
      .rejects.toThrow("RESEARCH_RUN_INVALID_LEASE");
    expect(mockDb.$transaction).not.toHaveBeenCalled();
  });

  it("checks the canonical leased job before recovering a newer scheduled attempt", async () => {
    mockDb.researchRun.findUnique.mockResolvedValue({
      ...run, trigger: "SCHEDULED", status: "RUNNING", dispatchAttempt: 1, policyRevision: 4,
    });
    await runResearchRun("run-1", {
      lease: { jobId: "job-1", workerId: "worker-1", attempt: 2 },
    }).catch(() => undefined);
    expect(mockDb.tx.job.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: "job-1", idempotencyKey: "research-run:run-1", attempts: 2, leaseOwner: "worker-1",
      }),
    }));
    expect(mockDb.tx.researchRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: { equals: "RUNNING", in: ["QUEUED", "RUNNING"] }, dispatchAttempt: 1 }),
      data: expect.objectContaining({ status: "RUNNING", dispatchAttempt: 2 }),
    }));
  });

  it.each([
    { kind: "ARTICLE_KEYWORD" }, { kind: "SEO", promptVersion: "topic-map-v1" },
    { kind: "SEO", promptVersion: "weekly-refresh-v1" }, { kind: "SEO", promptVersion: "monthly-bundle-v1" },
  ])("rejects non-ordinary research run types before dispatch: %j", async (fields) => {
    mockDb.researchRun.findUnique.mockResolvedValue({ ...run, ...fields });
    await expect(runResearchRun("run-1")).rejects.toThrow("RESEARCH_RUN_TYPE_NOT_SUPPORTED");
    expect(mockDb.$transaction).not.toHaveBeenCalled();
  });

  it("rechecks site retirement and ownership under transaction locks", async () => {
    mockDb.tx.site.findUnique.mockResolvedValue({ projectId: "moved-project", retiredAt: null });
    await expect(runResearchRun("run-1", { siteId: "site-1", projectId: "project-1" }))
      .rejects.toThrow("Research run project does not own the active site");
    expect(mockDb.tx.$queryRaw).toHaveBeenCalledTimes(3);
    expect(mockDb.tx.researchRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: "run-1", siteId: "site-1", projectId: "project-1", kind: "MARKET", policyRevision: 3,
      }),
      data: expect.objectContaining({ status: "FAILED", errorCode: "RESEARCH_RUN_PROJECT_MISMATCH" }),
    }));
  });

  it("rechecks policy revision under transaction locks before claiming", async () => {
    mockDb.researchRun.findUnique.mockResolvedValue({ ...run, policyRevision: 4 });
    mockDb.tx.researchPolicy.findUnique.mockResolvedValue({ revision: 5, enabled: true });
    await expect(runResearchRun("run-1")).rejects.toThrow(
      "Research policy changed before this queued run could be dispatched; create a fresh run",
    );
    expect(mockDb.tx.researchRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: "run-1", siteId: "site-1", projectId: "project-1", kind: "MARKET", policyRevision: 4,
      }),
      data: expect.objectContaining({ status: "FAILED", errorCode: "RESEARCH_POLICY_CHANGED" }),
    }));
  });

  it("rejects a nonzero policy revision when the policy row is missing", async () => {
    mockDb.researchRun.findUnique.mockResolvedValue({ ...run, policyRevision: 4 });
    mockDb.tx.researchPolicy.findUnique.mockResolvedValue(null);
    await expect(runResearchRun("run-1")).rejects.toThrow(
      "Research policy changed before this queued run could be dispatched; create a fresh run",
    );
    expect(mockDb.tx.researchRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: "run-1", siteId: "site-1", projectId: "project-1", kind: "MARKET", policyRevision: 4,
      }),
      data: expect.objectContaining({ status: "FAILED", errorCode: "RESEARCH_POLICY_CHANGED" }),
    }));
  });

  it("rejects a revision-zero scheduled run when the policy disappeared", async () => {
    mockDb.researchRun.findUnique.mockResolvedValue({ ...run, policyRevision: 0, trigger: "SCHEDULED" });
    mockDb.tx.researchPolicy.findUnique.mockResolvedValue(null);
    await expect(runResearchRun("run-1")).rejects.toThrow("Research policy changed");
    expect(mockDb.tx.researchRun.updateMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: expect.objectContaining({ trigger: "SCHEDULED", policyRevision: 0 }),
      data: expect.objectContaining({ status: "FAILED", errorCode: "RESEARCH_POLICY_CHANGED" }),
    }));
  });

  it.each(["MANUAL", "API"])("allows a revision-zero %s run when no policy row exists", async (trigger) => {
    mockDb.researchRun.findUnique.mockResolvedValue({ ...run, policyRevision: 0, trigger });
    mockDb.tx.researchPolicy.findUnique.mockResolvedValue(null);
    await runResearchRun("run-1").catch(() => undefined);
    expect(mockDb.tx.researchRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: "run-1", siteId: "site-1", projectId: "project-1", kind: "MARKET", policyRevision: 0,
      }),
      data: expect.objectContaining({ status: "RUNNING" }),
    }));
    expect(mockDb.tx.researchRun.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ errorCode: "RESEARCH_POLICY_CHANGED" }),
    }));
  });

  it("does not claim or fail a run that changed after its initial read", async () => {
    mockDb.researchRun.findUnique.mockResolvedValue({ ...run, policyRevision: 4 });
    mockDb.tx.researchRun.updateMany.mockResolvedValue({ count: 0 });
    await runResearchRun("run-1").catch(() => undefined);
    expect(mockDb.tx.researchRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: "run-1", siteId: "site-1", projectId: "project-1", kind: "MARKET", policyRevision: 4,
      }),
      data: expect.objectContaining({ status: "RUNNING" }),
    }));
    expect(mockDb.tx.researchRun.updateMany).toHaveBeenCalledTimes(1);
  });

  it("keeps a scheduled task's last slot in the site owner's original local month", async () => {
    mockDb.researchRun.findUnique.mockResolvedValue({ ...run, trigger: "SCHEDULED", policyRevision: 4 });
    mockDb.tx.site.findUnique.mockResolvedValue({ projectId: run.projectId, project: { researchBudgetTimeZone: "America/New_York" } });
    mockDb.tx.researchPolicy.findUnique.mockResolvedValue({ revision: 4, enabled: true, monthlyBudget: 1 });
    mockDb.tx.researchRun.count.mockResolvedValue(1);
    mockDb.tx.researchRun.updateMany.mockResolvedValue({ count: 0 });
    await runResearchRun(run.id);
    expect(mockDb.tx.researchRun.count).toHaveBeenCalledWith({ where: {
      siteId: run.siteId, projectId: run.projectId, promptVersion: "research-v1", kind: { in: ["MARKET", "MIXED", "SEO"] },
      createdAt: { gte: new Date("2026-09-01T04:00:00Z"), lt: new Date("2026-10-01T04:00:00Z") },
      OR: [{ createdAt: { lt: run.createdAt } }, { createdAt: run.createdAt, id: { lte: run.id } }],
    } });
    expect(mockDb.tx.researchRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "RUNNING" }),
    }));
  });

  it("rejects a legacy over-budget scheduled task before dispatch", async () => {
    mockDb.researchRun.findUnique.mockResolvedValue({ ...run, policyRevision: 4, trigger: "SCHEDULED" });
    mockDb.tx.researchPolicy.findUnique.mockResolvedValue({ revision: 4, enabled: true, monthlyBudget: 0 });
    mockDb.tx.researchRun.count.mockResolvedValue(1);
    await expect(runResearchRun(run.id)).rejects.toThrow("Monthly research task budget is exhausted");
  });

  it("applies budget failure under the original run revision predicate", async () => {
    mockDb.researchRun.findUnique.mockResolvedValue({ ...run, policyRevision: 4 });
    mockDb.tx.researchRun.count.mockResolvedValue(10);
    await expect(runResearchRun("run-1")).rejects.toThrow("Monthly research task budget is exhausted");
    expect(mockDb.tx.researchRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: "run-1", siteId: "site-1", projectId: "project-1", kind: "MARKET",
        policyRevision: 4, status: { equals: "QUEUED", in: ["QUEUED", "RUNNING"] },
        updatedAt: run.updatedAt,
      }),
      data: expect.objectContaining({ status: "FAILED", errorCode: "MONTHLY_RESEARCH_BUDGET_EXCEEDED" }),
    }));
  });

  it("still dispatches when the policy lists fewer providers than the run", async () => {
    mockDb.researchRun.findUnique.mockResolvedValue({ ...run, policyRevision: 4,
      site: { ...run.site, researchPolicy: { ...run.site.researchPolicy, providers: ["news"] } } });
    // The provider list is a default, not a whitelist: the run is fenced on the
    // policy revision and the tenant's on/off switch, not on which evidence it asked for.
    await runResearchRun("run-1").catch(() => undefined);
    expect(mockDb.researchRun.update).not.toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ errorCode: "RESEARCH_PROVIDER_NOT_ALLOWED" }),
    }));
  });
});
