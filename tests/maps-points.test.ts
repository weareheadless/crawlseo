import { describe, expect, it, vi } from "vitest";
import { mapsPointsFact } from "@/lib/projects/business-knowledge";
import { bridgeBusinessKnowledgeToEvidence } from "@/lib/projects/business-knowledge-evidence";
import { approvedMapsPoints } from "@/lib/projects/maps-points";
import { readBusinessKnowledgeSplit } from "@/lib/site/context";

const at = new Date("2026-12-12T00:00:00Z");
const scope = { projectId: "project", siteId: "site", at };
const point = { siteId: "site", id: "center", label: "Centre", latitude: 1, longitude: -2, zoom: 12 };
const sibling = { ...point, siteId: "other", latitude: 3 };
const provenance = {
  kind: "owner_input", actor: { type: "owner", id: "u1" }, status: "owner_confirmed",
  sourceId: "s", originSystem: "platform", originRecordId: "r", originRevision: 1,
  recordedAt: at.toISOString(), observedAt: at.toISOString(), evidenceUri: null,
};
const fact = { provenance, value: [point, sibling], publicationUse: "internal_only" };
const future = "2026-12-13T00:00:00Z";

function fixture(mapsPoints: unknown = fact) {
  const db = {
    businessKnowledgeDocument: { findFirst: vi.fn().mockResolvedValue({ id: "doc", acceptedRevision: 2 }) },
    businessKnowledgeAcceptance: { findFirst: vi.fn().mockResolvedValue({ id: "approval" }) },
    businessKnowledgeRevision: { findFirst: vi.fn().mockResolvedValue({ fields: { mapsPoints } }) },
  };
  return { db, read: () => approvedMapsPoints(db as never, scope) };
}

describe("accepted Maps authority", () => {
  it("pins site, accepted version, accountable approval and availability at the cutoff", async () => {
    const { db, read } = fixture();
    expect(await read()).toEqual({ points: [point], revision: 2, acceptanceId: "approval", unavailable: null });
    expect(db.businessKnowledgeDocument.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { projectId: "project", project: { sites: { some: { id: "site", retiredAt: null } } } },
    }));
    const where = { documentId: "doc", revision: 2, createdAt: { lte: at } };
    expect(db.businessKnowledgeRevision.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where }));
    expect(db.businessKnowledgeAcceptance.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { ...where, actorType: { in: ["owner", "workspace_admin"] }, actorId: { not: "" } },
    }));
  });

  it("accepts explicit administrator confirmation", async () => {
    const { read } = fixture({ ...fact, provenance: {
      ...provenance, kind: "admin_input", actor: { type: "workspace_admin", id: "a" }, status: "admin_confirmed",
    } });
    expect((await read()).points).toEqual([point]);
  });

  it.each(["businessKnowledgeDocument", "businessKnowledgeAcceptance", "businessKnowledgeRevision"] as const)(
    "never substitutes working data for a missing %s", async (model) => {
      const { read, db } = fixture();
      db[model].findFirst.mockResolvedValue(null);
      expect(await read()).toMatchObject({ points: [], acceptanceId: null, unavailable: expect.any(String) });
    });

  it("does not load a working revision when nothing was accepted", async () => {
    const { db, read } = fixture();
    db.businessKnowledgeDocument.findFirst.mockResolvedValue({ id: "doc", acceptedRevision: null });
    expect((await read()).points).toEqual([]);
    expect(db.businessKnowledgeRevision.findFirst).not.toHaveBeenCalled();
  });

  it.each([
    { value: [sibling] }, { validUntil: at.toISOString() }, { validFrom: future },
    { provenance: { ...provenance, recordedAt: future } }, { provenance: { ...provenance, observedAt: future } },
    { provenance: { ...provenance, status: "assumed" } }, { provenance: { ...provenance, kind: "ai_observation" } },
    { provenance: { ...provenance, actor: { type: "model", id: "m" } } },
  ])("rejects unconfirmed, out-of-scope or out-of-period authority %#", async (change) => {
    expect(await fixture({ ...fact, ...change }).read()).toMatchObject({ points: [], acceptanceId: null });
  });

  it.each([[], [point, point], [{ ...point, latitude: -91 }], [{ ...point, longitude: 181 }],
    [{ ...point, zoom: 0 }], [{ ...point, zoom: 22 }], [{ ...point, label: " " }]].map(value => ({ value })))(
    "rejects missing, ambiguous or invalid positions %#", ({ value }) => {
      expect(mapsPointsFact.safeParse({ ...fact, value }).success).toBe(false);
    });

  it("keeps coordinates out of both generic context views and generic evidence", async () => {
    const db = { businessKnowledgeDocument: { findUnique: vi.fn().mockResolvedValue({
      revision: 3, acceptedRevision: 2, revisions: [
        { revision: 3, fields: { mapsPoints: { ...fact, value: [sibling] } } },
        { revision: 2, fields: { mapsPoints: fact } },
      ],
    }) } };
    expect(await readBusinessKnowledgeSplit(db as never, "project")).toMatchObject({
      trustedFields: {}, unconfirmedFields: {},
    });
    expect(await bridgeBusinessKnowledgeToEvidence(db as never, scope)).toMatchObject({
      stored: 0, skipped: [{ field: "mapsPoints", reason: "site-specific measurement authority" }],
    });
  });
});
