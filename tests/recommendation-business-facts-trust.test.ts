import { describe, expect, it, vi } from "vitest";

import { buildEvidencePacket } from "@/lib/recommendation/packet";

const owner = (value: unknown) => ({
  value,
  provenance: { kind: "owner_input", status: "owner_confirmed", originSystem: "weareheadless", actor: { type: "owner", id: "owner-1" } },
  publicationUse: "internal_only",
});

const observed = (value: unknown) => ({
  value,
  provenance: { kind: "ai_observation", status: "assumed", originSystem: "crawlseo", actor: { type: "model", id: "extractor" } },
  publicationUse: "internal_only",
});

describe("recommendation packet business facts", () => {
  it("marks trusted and unconfirmed working-revision facts separately", async () => {
    const db = {
      site: { findUnique: vi.fn(async () => ({ id: "site-1", projectId: "proj-1", domain: "studio.example" })) },
      siteProfile: { findUnique: vi.fn(async () => null) },
      businessKnowledgeDocument: {
        findUnique: vi.fn(async () => ({
          id: "doc-1",
          logicalId: "business-proj-1",
          revision: 1,
          acceptedRevision: null,
          revisions: [{
            revision: 1,
            fields: {
              services: owner(["Handmade stoneware lamps"]),
              differentiators: observed(["Small-batch glazes"]),
            },
          }],
        })),
      },
      businessKnowledgeRevision: { findFirst: vi.fn(async () => null) },
      crawl: { findFirst: vi.fn(async () => null) },
      auditPage: { findMany: vi.fn(async () => []) },
      researchSource: { findMany: vi.fn(async () => []) },
      evidenceRecord: { findMany: vi.fn(async () => []) },
    };

    const packet = await buildEvidencePacket(db as never, {
      projectId: "proj-1",
      siteId: "site-1",
      candidate: {
        findingId: "finding-1",
        dedupKey: "O13:lamps",
        findingType: "CONTENT_GAP",
        theme: "Lamps",
        summary: "Buyers ask how the lamps are made.",
        premise: null,
        observedAt: new Date("2026-12-01T00:00:00Z"),
        sourceIds: [],
      },
    });

    expect(packet.businessFacts).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: "services", trusted: true, value: "Handmade stoneware lamps" }),
      expect.objectContaining({ field: "differentiators", trusted: false, value: "Small-batch glazes" }),
    ]));
  });
});
