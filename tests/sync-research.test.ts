import { describe, expect, it, vi } from "vitest";
import { syncResearch, type SyncResearchSite } from "../scripts/sync-research";

type Deps = Parameters<typeof syncResearch>[0];

function site(overrides: Partial<SyncResearchSite> = {}): SyncResearchSite {
  return {
    id: "site-a",
    projectId: "project-a",
    domain: "a.example",
    userId: null,
    project: { id: "project-a", retiredAt: null, researchBudgetTimeZone: "UTC" },
    researchPolicy: { enabled: true, cadence: "weekly", revision: 4, recencyDays: 30 },
    siteProfile: { projectId: "project-a", topics: ["topic"], audience: "buyers" },
    ...overrides,
  };
}

function harness(sites: SyncResearchSite[]) {
  const findMany = vi.fn<Deps["db"]["site"]["findMany"]>(async () => sites);
  const findUnique = vi.fn<Deps["db"]["researchRun"]["findUnique"]>(async () => null);
  const db = { site: { findMany }, researchRun: { findUnique } } satisfies Deps["db"];
  const createResearchRun = vi.fn<Deps["createResearchRun"]>(async () => ({ id: "run-a", status: "QUEUED" }));
  const isSupersededByExternalAuthority = vi.fn<Deps["isSupersededByExternalAuthority"]>(async () => false);
  const resolveSiteContext = vi.fn<Deps["resolveSiteContext"]>(async (id) => ({
    siteId: id, projectId: "project-a", domain: "a.example",
    market: "Market", language: "en",
  }));
  return { db, createResearchRun, isSupersededByExternalAuthority, resolveSiteContext };
}

describe("syncResearch", () => {
  it("passes the current cadence key and expected ownership snapshot without a second enqueue", async () => {
    const deps = harness([site()]);
    const results = await syncResearch({ ...deps, now: new Date("2026-10-21T12:00:00Z") });
    expect(results).toEqual([{ site: "a.example", status: "queued", runId: "run-a" }]);
    expect(deps.createResearchRun).toHaveBeenCalledWith(
      "site-a", expect.objectContaining({ trigger: "SCHEDULED", kind: "MARKET" }),
      "research-scheduler", "weekly:2026-10-19",
      { projectId: "project-a", domain: "a.example" },
    );
  });

  it("allows a legacy null profile project and rejects mismatched profiles", async () => {
    const deps = harness([site({ siteProfile: { projectId: null, topics: ["topic"], audience: null } }),
      site({ id: "site-b", siteProfile: { projectId: "other", topics: ["topic"], audience: null } })]);
    const results = await syncResearch({ ...deps, now: new Date("2026-10-21T12:00:00Z") });
    expect(results.map((r) => r.status)).toEqual(["queued", "skipped"]);
    expect(deps.createResearchRun).toHaveBeenCalledTimes(1);
  });

  it("isolates context failures and validates context ownership", async () => {
    const deps = harness([site(), site({ id: "site-b", domain: "b.example" })]);
    deps.resolveSiteContext
      .mockRejectedValueOnce(new Error("context unavailable"))
      .mockResolvedValueOnce({
        siteId: "site-b", projectId: "wrong-project", domain: "b.example",
        market: null, language: "en",
      });
    const results = await syncResearch({ ...deps, now: new Date("2026-10-21T12:00:00Z") });
    expect(results).toHaveLength(2);
    expect(results.every((r) => r.status === "failed")).toBe(true);
    expect(deps.createResearchRun).not.toHaveBeenCalled();
  });

  it("does not let an unrelated run suppress the current window and rejects schedule-key collisions", async () => {
    const deps = harness([site()]);
    deps.db.researchRun.findUnique.mockResolvedValue({
      id: "unrelated", siteId: "site-a", projectId: "other", kind: "MARKET",
      trigger: "SCHEDULED", policyRevision: 4,
    });
    const results = await syncResearch({ ...deps, now: new Date("2026-10-21T12:00:00Z") });
    expect(results[0]).toMatchObject({ status: "failed" });
    expect(deps.createResearchRun).not.toHaveBeenCalled();
  });

  it("isolates failure during supersession checks so later sites still run", async () => {
    const deps = harness([site(), site({ id: "site-b", domain: "b.example" })]);
    deps.isSupersededByExternalAuthority
      .mockRejectedValueOnce(new Error("authority lookup failed"))
      .mockResolvedValueOnce(false);
    deps.resolveSiteContext.mockImplementation(async (id) => ({
      siteId: id, projectId: "project-a",
      domain: id === "site-a" ? "a.example" : "b.example",
      market: null, language: "en",
    }));
    const results = await syncResearch({ ...deps, now: new Date("2026-10-21T12:00:00Z") });
    expect(results.map((r) => r.status)).toEqual(["failed", "queued"]);
  });
});
