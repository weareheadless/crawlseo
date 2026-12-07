import { describe, expect, it, vi } from "vitest";

import { buildEvidencePacket } from "@/lib/recommendation/packet";
import { ownerRatingOf } from "@/lib/research/finding-ratings";

/**
 * The owner's judgement is a fact the assessment model reads. It travels in the
 * sealed packet's candidate; nothing filters a finding on it.
 */

function db() {
  return {
    site: { findUnique: vi.fn(async () => ({ id: "s1", projectId: "p1", domain: "site.test" })) },
    siteProfile: { findUnique: vi.fn(async () => null) },
    businessKnowledgeDocument: { findUnique: vi.fn(async () => null) },
    businessKnowledgeRevision: { findFirst: vi.fn(async () => null) },
    keyword: { findMany: vi.fn(async () => []) },
    crawl: { findFirst: vi.fn(async () => null) },
    auditPage: { findMany: vi.fn(async () => []) },
    researchSource: { findMany: vi.fn(async () => []) },
    evidenceRecord: { findMany: vi.fn(async () => []) },
  };
}

function candidate(ownerRating?: { rating: "relevant" | "ignored"; reason: string | null }) {
  return {
    findingId: "f1",
    dedupKey: "O13:f1",
    findingType: "CONCERN",
    theme: "Entretien",
    summary: "Les clients demandent comment entretenir une lampe en grès.",
    premise: "Les clients demandent comment entretenir une lampe en grès.",
    observedAt: new Date("2026-12-01T00:00:00.000Z"),
    sourceIds: [],
    ...(ownerRating ? { ownerRating } : {}),
  };
}

describe("owner finding rating in the assessment packet", () => {
  it("carries the owner's judgement as a fact the model sees", async () => {
    const packet = await buildEvidencePacket(db() as never, {
      projectId: "p1",
      siteId: "s1",
      maxLiveFetches: 0,
      candidate: candidate({ rating: "ignored", reason: "pas notre marché" }),
    });
    expect(packet.candidate.ownerRating).toEqual({ rating: "ignored", reason: "pas notre marché" });
  });

  it("leaves the field absent when the owner has not judged the finding", async () => {
    const packet = await buildEvidencePacket(db() as never, {
      projectId: "p1",
      siteId: "s1",
      maxLiveFetches: 0,
      candidate: candidate(),
    });
    expect(packet.candidate.ownerRating).toBeUndefined();
    expect(JSON.stringify(packet.candidate)).not.toContain("ownerRating");
  });
});

describe("ownerRatingOf", () => {
  it("maps a stored judgement and keeps its reason", () => {
    expect(ownerRatingOf({ rating: "relevant", reason: "core offer" })).toEqual({ rating: "relevant", reason: "core offer" });
    expect(ownerRatingOf({ rating: "ignored", reason: null })).toEqual({ rating: "ignored", reason: null });
  });

  it("returns null when there is no judgement or the stored value is unknown", () => {
    expect(ownerRatingOf(null)).toBeNull();
    expect(ownerRatingOf(undefined)).toBeNull();
    expect(ownerRatingOf({ rating: "maybe", reason: "x" })).toBeNull();
  });
});
