import { describe, expect, it, vi } from "vitest";

import {
  acceptOpportunityIntoTaskInTransaction,
  confirmHumanStepInTransaction,
} from "@/lib/funnel/join";
import { refreshEvidenceForSite, refreshFunnelForSite } from "@/lib/funnel/backfill";

describe("site-scoped decision gates", () => {
  it.each(["sibling-site", null])("refuses acceptance from %s", async (siteId) => {
    const opportunity = {
      id: "opportunity",
      projectId: "project",
      siteId,
      status: "detected",
      type: "O1_winnable_rank",
      title: "Improve a page",
      summary: "A query needs a better page.",
      scoreInputs: {},
      recommendationDecision: null,
      recommendationFingerprint: null,
      dedupKey: "query",
    };
    const updateMany = vi.fn();
    const create = vi.fn();
    const db = {
      opportunity: { findUnique: vi.fn(async () => opportunity), updateMany },
      task: { create },
    };
    await expect(acceptOpportunityIntoTaskInTransaction(db as never, "opportunity", {
      title: "Improve a page",
      assignedTo: "owner",
      expectedProjectId: "project",
      expectedSiteId: "requested-site",
    })).rejects.toThrow(/requested site/);
    expect(updateMany).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it.each(["sibling-site", null])("refuses confirmation from %s", async (siteId) => {
    const updateMany = vi.fn();
    const db = {
      task: {
        findUnique: vi.fn(async () => ({
          id: "task",
          opportunityId: "opportunity",
          status: "todo",
          updatedAt: new Date(),
          opportunity: { id: "opportunity", projectId: "project", siteId, status: "accepted" },
        })),
        updateMany,
      },
      opportunity: { updateMany: vi.fn() },
    };
    await expect(confirmHumanStepInTransaction(db as never, "task", {
      status: "in_progress",
      confirmedBy: "owner",
      expectedProjectId: "project",
      expectedSiteId: "requested-site",
      opportunityId: "opportunity",
    })).rejects.toMatchObject({ status: 404 });
    expect(updateMany).not.toHaveBeenCalled();
    expect(db.opportunity.updateMany).not.toHaveBeenCalled();
  });
});

describe("site-scoped refresh", () => {
  const expectedSite = { projectId: "p1", domain: "example.test" };
  it.each([null, { ...expectedSite, projectId: "p2" }, { ...expectedSite, domain: "other.test" }])(
    "rejects changed detector ownership before any evidence is written: %o", async (owner) => {
      const findUnique = vi.fn().mockResolvedValue(owner);
      await expect(refreshFunnelForSite({ site: { findUnique } } as never, "s", { expectedSite }))
        .rejects.toThrow(/changed or retired/);
      expect(findUnique).toHaveBeenCalledOnce();
    },
  );

  it("rejects a domain change between the detector and evidence reads", async () => {
    const findUnique = vi.fn().mockResolvedValueOnce(expectedSite).mockResolvedValueOnce({ ...expectedSite, domain: "new.test" });
    await expect(refreshFunnelForSite({ site: { findUnique } } as never, "s", { expectedSite }))
      .rejects.toThrow(/domain changed/);
  });

  it("skips a retired site without starting funnel writes", async () => {
    const findUnique = vi.fn().mockResolvedValue(null);
    const db = { site: { findUnique } };

    const result = await refreshFunnelForSite(db as never, "retired-site");

    expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "retired-site", retiredAt: null, project: { retiredAt: null } },
    }));
    expect(result.skipped).toEqual(["site is missing, retired, detached, or attached to a retired project"]);
    expect(result.created).toBe(0);
    expect(result.updated).toBe(0);
  });

  it("skips a detached site without writing evidence", async () => {
    const findUnique = vi.fn().mockResolvedValue({ projectId: null });
    const db = { site: { findUnique } };

    const result = await refreshEvidenceForSite(db as never, "detached-site");

    expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "detached-site", retiredAt: null, project: { retiredAt: null } },
    }));
    expect(result.backfill.skipped).toEqual(["site is not attached to a project"]);
    expect(result.knowledgeFacts).toBe(0);
    expect(result.questionCoverage).toBe(0);
  });
});
