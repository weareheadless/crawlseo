import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockDb = vi.hoisted(() => ({
  site: { findUnique: vi.fn() },
  $transaction: vi.fn(),
  researchPolicy: { findUnique: vi.fn() },
  project: { findUnique: vi.fn() },
  researchRun: { count: vi.fn(), create: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() },
  $queryRaw: vi.fn(),
  job: { findUnique: vi.fn(), create: vi.fn() },
}));

vi.mock("@/lib/db", () => ({ db: mockDb }));
vi.mock("@/lib/connectors/events", () => ({ emitConnectorEvent: vi.fn() }));

import { createResearchRun, researchMonthBounds } from "@/lib/research/service";

const input = {
  title: "Monthly research",
  kind: "MARKET" as const,
  trigger: "MANUAL" as const,
  topics: ["topic"],
  language: "en",
  questions: [],
  recencyDays: 30,
  providers: ["reddit" as const],
};

describe("monthly research task budget", () => {
  afterEach(() => { vi.useRealTimers(); });
  beforeEach(() => {
    // Monday in UTC, still Sunday in the project.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-26T02:00:00Z"));
    vi.clearAllMocks();
    mockDb.site.findUnique.mockResolvedValue({ id: "site-1", projectId: "project-1", domain: "example.test" });
    mockDb.$transaction.mockImplementation(async (callback) => callback({
      site: mockDb.site,
      researchPolicy: mockDb.researchPolicy,
      project: mockDb.project,
      researchRun: mockDb.researchRun,
      $queryRaw: mockDb.$queryRaw,
    }));
    mockDb.researchPolicy.findUnique.mockResolvedValue({
      monthlyBudget: 1, revision: 0, enabled: true, cadence: "weekly", recencyDays: 30,
    });
    mockDb.project.findUnique.mockResolvedValue({ researchBudgetTimeZone: "America/Cancun" });
    mockDb.researchRun.count.mockResolvedValue(0);
    mockDb.researchRun.findUnique.mockResolvedValue(null);
    mockDb.researchRun.create.mockResolvedValue({ id: "run-1", status: "QUEUED" });
    mockDb.job.findUnique.mockResolvedValue(null);
    mockDb.job.create.mockResolvedValue({ id: "job-1" });
  });

  it("uses owner-local calendar months across daylight saving changes", () => {
    const bounds = researchMonthBounds(new Date("2026-03-20T12:00:00.000Z"), "America/New_York");
    expect(bounds.start.toISOString()).toBe("2026-03-01T05:00:00.000Z");
    expect(bounds.end.toISOString()).toBe("2026-04-01T04:00:00.000Z");
  });

  it("locks the site and queues a run while under the cap", async () => {
    await expect(createResearchRun("site-1", input, "user-1")).resolves.toEqual({ id: "run-1", status: "QUEUED" });
    expect(mockDb.$queryRaw).toHaveBeenCalledTimes(3);
    const lockSql = mockDb.$queryRaw.mock.calls.map(([parts]) => parts.join("?"));
    expect(lockSql[0]).toContain('FROM "Project"');
    expect(lockSql[1]).toContain('FROM "Site"');
    expect(lockSql[2]).toContain('FROM "ResearchPolicy"');
    expect(mockDb.researchRun.create).toHaveBeenCalledTimes(1);
    expect(mockDb.job.create).toHaveBeenCalledTimes(1);
    const range = mockDb.researchRun.count.mock.calls[0][0].where.createdAt;
    expect(range.gte.getUTCHours()).toBe(5);
    expect(range.gte.getUTCDate()).toBe(1);
  });

  it("captures the authoritative policy revision on the research run", async () => {
    mockDb.researchPolicy.findUnique.mockResolvedValue({ monthlyBudget: 2, revision: 7 });
    await createResearchRun("site-1", input, "user-1");
    expect(mockDb.researchRun.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ policyRevision: 7 }),
    }));
  });

  /**
   * The policy's provider list is a default, not a whitelist. Using it as a gate
   * meant a tenant whose policy predated the competitor provider could never
   * receive competitor evidence, and nothing showed the analysis was narrower for
   * them than for everyone else.
   */
  it("runs every supported provider even when the policy lists fewer", async () => {
    mockDb.researchPolicy.findUnique.mockResolvedValue({ monthlyBudget: 2, revision: 7,
      enabled: true, providers: ["news"], recencyDays: 30 });
    await expect(createResearchRun("site-1", { ...input, providers: ["reddit", "news", "competitor"] }, "user-1"))
      .resolves.toMatchObject({ id: expect.any(String) });
    expect(mockDb.researchRun.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ providerSet: ["reddit", "news", "competitor"] }),
    }));
  });

  it("clamps requested evidence age to the current policy's recency window", async () => {
    mockDb.researchPolicy.findUnique.mockResolvedValue({ monthlyBudget: 2, revision: 7,
      enabled: true, providers: ["reddit", "news"], recencyDays: 14 });
    await createResearchRun("site-1", { ...input, recencyDays: 90 }, "user-1");
    expect(mockDb.researchRun.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ recencyDays: 14,
        brief: expect.objectContaining({ recency_days: 14 }) }),
    }));
  });

  it("does not create runs while the owner has disabled research", async () => {
    mockDb.researchPolicy.findUnique.mockResolvedValue({ monthlyBudget: 2, revision: 7,
      enabled: false, providers: ["reddit"], recencyDays: 30 });
    await expect(createResearchRun("site-1", input, "user-1")).rejects.toMatchObject({
      status: 409, message: "Research is disabled by the current site policy",
    });
    expect(mockDb.researchRun.create).not.toHaveBeenCalled();
  });

  it("rejects at the cap before creating a run or queue job", async () => {
    mockDb.researchRun.count.mockResolvedValue(1);
    await expect(createResearchRun("site-1", input, "user-1")).rejects.toMatchObject({
      status: 429,
      message: "Monthly research task budget is exhausted",
    });
    expect(mockDb.researchRun.create).not.toHaveBeenCalled();
    expect(mockDb.job.create).not.toHaveBeenCalled();
  });

  it("treats a zero budget as no available research runs", async () => {
    mockDb.researchPolicy.findUnique.mockResolvedValue({ monthlyBudget: 0 });
    await expect(createResearchRun("site-1", input, "user-1")).rejects.toMatchObject({ status: 429 });
    expect(mockDb.researchRun.create).not.toHaveBeenCalled();
  });

  it.each([[0, 0], [1, 1], [2, 3]])("blocks scheduled creation at budget %i with %i tasks used", async (monthlyBudget, used) => {
    mockDb.researchPolicy.findUnique.mockResolvedValue({ monthlyBudget, revision: 7, enabled: true, cadence: "weekly" });
    mockDb.researchRun.count.mockResolvedValue(used);
    await expect(createResearchRun("site-1", { ...input, trigger: "SCHEDULED" }, "scheduler", "weekly:2026-10-19"))
      .rejects.toMatchObject({ status: 429 });
    expect(mockDb.researchRun.create).not.toHaveBeenCalled();
    expect(mockDb.job.create).not.toHaveBeenCalled();
  });

  it("returns an existing scheduled run without spending another budget slot", async () => {
    mockDb.researchPolicy.findUnique.mockResolvedValue({
      monthlyBudget: 2, revision: 7, enabled: true, cadence: "weekly", recencyDays: 30,
    });
    mockDb.researchRun.count.mockResolvedValue(2);
    const existing = {
      id: "scheduled-run", siteId: "site-1", projectId: "project-1", kind: "MARKET",
      trigger: "SCHEDULED", policyRevision: 7, status: "QUEUED",
    };
    mockDb.researchRun.findUnique.mockResolvedValue(existing);
    await expect(createResearchRun("site-1", { ...input, trigger: "SCHEDULED" }, "scheduler", "weekly:2026-10-19"))
      .resolves.toEqual(existing);
    expect(mockDb.researchRun.count).not.toHaveBeenCalled();
    expect(mockDb.researchRun.create).not.toHaveBeenCalled();
    expect(mockDb.job.create).toHaveBeenCalledTimes(1);
  });

  it("binds the scheduler snapshot to an active site and project before the transaction", async () => {
    mockDb.site.findUnique.mockResolvedValue({ id: "site-1", projectId: "project-other", domain: "example.test" });
    await expect(createResearchRun("site-1", input, "user-1", undefined, {
      projectId: "project-1", domain: "example.test",
    })).rejects.toMatchObject({ status: 409 });
    expect(mockDb.$transaction).not.toHaveBeenCalled();
  });

  it("rechecks site ownership after acquiring serializable locks", async () => {
    mockDb.site.findUnique
      .mockResolvedValueOnce({ id: "site-1", projectId: "project-1", domain: "example.test" })
      .mockResolvedValueOnce({ id: "site-1", projectId: "project-other", domain: "example.test" });
    await expect(createResearchRun("site-1", input, "user-1", undefined, {
      projectId: "project-1", domain: "example.test",
    })).rejects.toMatchObject({ status: 409 });
    expect(mockDb.researchRun.count).not.toHaveBeenCalled();
    expect(mockDb.researchRun.create).not.toHaveBeenCalled();
  });

  it("requires a schedule key and matching enabled policy cadence for scheduled runs", async () => {
    await expect(createResearchRun("site-1", { ...input, trigger: "SCHEDULED" }, "scheduler"))
      .rejects.toMatchObject({ status: 400 });
    mockDb.researchPolicy.findUnique.mockResolvedValue({
      monthlyBudget: 2, revision: 7, enabled: true, cadence: "weekly", recencyDays: 30,
    });
    await expect(createResearchRun("site-1", { ...input, trigger: "SCHEDULED" }, "scheduler", "monthly:2026-10-01"))
      .rejects.toMatchObject({ status: 400 });
    expect(mockDb.researchRun.create).not.toHaveBeenCalled();
  });

  it("rejects a scheduled policy that is absent, disabled, or manual", async () => {
    for (const policy of [null, { enabled: false, revision: 1, cadence: "weekly" },
      { enabled: true, revision: 1, cadence: "manual" }]) {
      mockDb.researchPolicy.findUnique.mockResolvedValue(policy);
      await expect(createResearchRun(
        "site-1", { ...input, trigger: "SCHEDULED" }, "scheduler", "weekly:2026-10-19",
      )).rejects.toMatchObject({ status: 409 });
    }
    expect(mockDb.researchRun.create).not.toHaveBeenCalled();
  });

  it.each(["weekly:2026-10-12", "weekly:2026-10-26", "weekly:2026-10-20"])(
    "rejects %s before reuse or creation outside the local week", async (key) => {
      await expect(createResearchRun("site-1", { ...input, trigger: "SCHEDULED" }, "scheduler", key))
        .rejects.toMatchObject({ status: 400 });
      expect(mockDb.researchRun.findUnique).not.toHaveBeenCalled();
      expect(mockDb.researchRun.create).not.toHaveBeenCalled();
      expect(mockDb.job.create).not.toHaveBeenCalled();
    },
  );

  it("reserves the cadence key for scheduled market research", async () => {
    await expect(createResearchRun("site-1", input, "user", "weekly:2026-10-19")).rejects.toMatchObject({ status: 400 });
    await expect(createResearchRun("site-1", { ...input, kind: "SEO", trigger: "SCHEDULED" }, "scheduler", "weekly:2026-10-19"))
      .rejects.toMatchObject({ status: 400 });
    expect(mockDb.researchRun.create).not.toHaveBeenCalled();
  });

  it("does not reuse a colliding schedule key owned by another project or policy revision", async () => {
    mockDb.researchPolicy.findUnique.mockResolvedValue({
      monthlyBudget: 2, revision: 7, enabled: true, cadence: "weekly", recencyDays: 30,
    });
    mockDb.researchRun.findUnique.mockResolvedValue({
      id: "foreign-run", siteId: "site-1", projectId: "another-project", kind: "MARKET",
      trigger: "SCHEDULED", policyRevision: 7, status: "QUEUED",
    });
    await expect(createResearchRun(
      "site-1", { ...input, trigger: "SCHEDULED" }, "scheduler", "weekly:2026-10-19",
    )).rejects.toMatchObject({ status: 409 });
    expect(mockDb.job.create).not.toHaveBeenCalled();
    expect(mockDb.researchRun.create).not.toHaveBeenCalled();
  });

  it("does not enqueue a reused run that is no longer queued", async () => {
    mockDb.researchPolicy.findUnique.mockResolvedValue({
      monthlyBudget: 2, revision: 7, enabled: true, cadence: "weekly", recencyDays: 30,
    });
    const existing = {
      id: "completed", siteId: "site-1", projectId: "project-1", kind: "MARKET",
      trigger: "SCHEDULED", policyRevision: 7, status: "COMPLETED",
    };
    mockDb.researchRun.findUnique.mockResolvedValue(existing);
    await expect(createResearchRun(
      "site-1", { ...input, trigger: "SCHEDULED" }, "scheduler", "weekly:2026-10-19",
    )).resolves.toEqual(existing);
    expect(mockDb.job.create).not.toHaveBeenCalled();
  });

  it("marks only a still-queued, still-owned run failed if enqueueing fails", async () => {
    mockDb.job.create.mockRejectedValueOnce(new Error("queue unavailable"));
    await expect(createResearchRun("site-1", input, "user-1")).rejects.toMatchObject({ status: 500 });
    expect(mockDb.researchRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "run-1", projectId: "project-1", siteId: "site-1", status: "QUEUED" },
      data: expect.objectContaining({ status: "FAILED", errorCode: "RESEARCH_JOB_ENQUEUE_FAILED" }),
    }));
  });
});
