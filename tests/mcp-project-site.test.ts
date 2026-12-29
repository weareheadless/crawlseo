import { beforeEach, describe, expect, it, vi } from "vitest";

const mockDb = vi.hoisted(() => ({ site: { findMany: vi.fn() } }));
vi.mock("@/lib/db", () => ({ db: mockDb }));

import { projectSite } from "@/lib/projects/project-site";

describe("MCP project site resolution", () => {
  beforeEach(() => vi.clearAllMocks());

  it("prefers the externally bound tenant site over the oldest project site", async () => {
    const bound = { id: "test-site", domain: "atelier-harmonie.weareheadless.workers.dev", gscProperty: null, userId: null };
    mockDb.site.findMany.mockResolvedValueOnce([bound]);
    await expect(projectSite("project-1")).resolves.toEqual(bound);
    expect(mockDb.site.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { projectId: "project-1", retiredAt: null, project: { retiredAt: null }, connectorBinding: { is: { status: "ACTIVE" } } },
    }));
    expect(mockDb.site.findMany).toHaveBeenCalledTimes(1);
  });

  it("falls back to the sole live site when no site is bound", async () => {
    const oldest = { id: "prod", domain: "atelier-harmonie.com", gscProperty: "https://www.atelier-harmonie.com/", userId: null };
    mockDb.site.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([oldest]);
    await expect(projectSite("project-1")).resolves.toEqual(oldest);
    expect(mockDb.site.findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { projectId: "project-1", retiredAt: null, project: { retiredAt: null } },
    }));
  });

  it("fails explicitly when the project has no site", async () => {
    mockDb.site.findMany.mockResolvedValue([]);
    await expect(projectSite("empty")).rejects.toThrow("Project has no site");
  });

  it("refuses ambiguous bound and unbound sites", async () => {
    const sites = [{ id: "s1" }, { id: "s2" }];
    mockDb.site.findMany.mockResolvedValueOnce(sites).mockResolvedValueOnce([]).mockResolvedValueOnce(sites);
    await expect(projectSite("p")).rejects.toThrow(/multiple sites/);
    await expect(projectSite("p")).rejects.toThrow(/multiple sites/);
  });
});
