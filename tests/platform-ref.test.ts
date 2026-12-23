import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  project: { findMany: vi.fn() },
  site: { findFirst: vi.fn() },
}));

vi.mock("@/lib/db", () => ({ db: { project: mocks.project, site: mocks.site } }));

import { idsOwnedBy, parsePlatformRef, resolveProjectId, resolveSiteId } from "@/lib/platform/platform-ref";

describe("platform references", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.project.findMany.mockResolvedValue([{ id: "project-1" }]);
    mocks.site.findFirst.mockResolvedValue({ id: "site-1" });
  });

  it("parses a customer and an optional site ref", () => {
    expect(parsePlatformRef("platform:acme")).toEqual({ customerId: "acme", siteRef: null });
    expect(parsePlatformRef("platform:acme:site_9:x")).toEqual({ customerId: "acme", siteRef: "site_9:x" });
    expect(parsePlatformRef("cmabc")).toBeNull();
  });

  it("passes CrawlSEO's own ids through without a read", async () => {
    expect(await resolveProjectId("cmproject")).toBe("cmproject");
    expect(await resolveSiteId("cmsite")).toBe("cmsite");
    expect(mocks.project.findMany).not.toHaveBeenCalled();
  });

  it("finds the project by the customer's external id in any workspace", async () => {
    expect(await resolveProjectId("platform:acme")).toBe("project-1");
    expect(mocks.project.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { externalProjectId: "platform:acme", retiredAt: null } }),
    );
  });

  it("answers null for a customer CrawlSEO does not hold, and for a malformed ref", async () => {
    mocks.project.findMany.mockResolvedValue([]);
    expect(await resolveProjectId("platform:ghost")).toBeNull();
    expect(await resolveProjectId("platform:")).toBeNull();
    expect(await resolveProjectId("platform:acme:site")).toBeNull();
    expect(await resolveSiteId("platform:ghost:site")).toBeNull();
  });

  it("refuses to choose between two live projects for one customer", async () => {
    mocks.project.findMany.mockResolvedValue([{ id: "a" }, { id: "b" }]);
    await expect(resolveProjectId("platform:acme")).rejects.toMatchObject({ status: 409 });
  });

  it("resolves a site by its siteRef, or the oldest live site when none is named", async () => {
    expect(await resolveSiteId("platform:acme:site_9")).toBe("site-1");
    expect(mocks.site.findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { projectId: "project-1", siteRef: "site_9" } }),
    );
    expect(await resolveSiteId("platform:acme")).toBe("site-1");
    expect(mocks.site.findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { projectId: "project-1", retiredAt: null } }),
    );
  });

  it("lists the ids a customer's assertion may name", async () => {
    mocks.project.findMany.mockResolvedValue([
      { id: "project-1", sites: [{ id: "site-1", siteRef: "s1" }, { id: "site-2", siteRef: null }] },
    ]);
    expect(await idsOwnedBy("acme")).toEqual({
      projects: ["project-1", "platform:acme"],
      sites: ["site-1", "platform:acme:s1", "site-2"],
    });
    expect(await idsOwnedBy("")).toEqual({ projects: [], sites: [] });
  });
});
