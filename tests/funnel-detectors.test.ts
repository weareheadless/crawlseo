import { describe, expect, it, vi } from "vitest";

import { applyDecisionSuppression, DETECTOR_THRESHOLDS, retireStaleDetected, runDetectors } from "@/lib/funnel/detectors";
import { finaliseDecision, sealPacket, type ModelDecision } from "@/lib/recommendation/contracts";
import type { EvidenceRecordKind, Prisma } from "@prisma/client";

const NOW = new Date("2026-11-02T12:00:00.000Z");

type SeedRow = {
  id: string;
  kind: EvidenceRecordKind;
  observedAt: Date;
  dimensions: Prisma.JsonObject;
  metrics: Record<string, { value: number | null; unit: string; source: string }>;
};

const row = (id: string, kind: EvidenceRecordKind, dims: SeedRow["dimensions"], metrics: SeedRow["metrics"], observedAt = NOW): SeedRow => ({
  id,
  kind,
  observedAt,
  dimensions: dims,
  metrics,
});

const metric = (value: number, unit: string, source = "provider") => ({ value, unit, source });

function canonicalArchive(readiness: "needs_investigation" | "rejected" = "needs_investigation") {
  const packet = sealPacket({
    projectId: "p1",
    siteId: "site-one",
    policyVersion: "recommendation-policy/2",
    candidate: {
      findingId: "finding-1",
      findingType: "CONCERN",
      theme: "documents",
      summary: "Which documents?",
      premise: null,
      observedAt: NOW.toISOString(),
      dedupKey: "O13:documents",
      sourceIds: [],
    },
    businessFacts: [],
    context: { language: "en", audience: null, market: null, marketSource: null },
    sources: [],
    pages: [],
    links: [],
    requests: [],
    trace: [],
    inventory: [],
    search: [],
    limitations: [],
  }, NOW);
  const model: ModelDecision = {
    question: {
      text: "Which documents are required?",
      audience: null,
      journeyStage: null,
      bases: [{ basis: "inferred_need", references: [], note: "An inferred buying question." }],
      state: "unverified",
      rationale: "A plausible buying question.",
    },
    premise: { state: "unverified", rationale: "Not established.", references: [] },
    offerFit: { state: "unverified", rationale: "Not established.", references: [] },
    coverage: [],
    readiness,
    intervention: readiness === "rejected" ? "maintain" : "investigate",
    change: null,
    assetJustification: null,
    investigation: readiness === "rejected" ? null : {
      kind: "owner_input",
      question: "What does the owner require?",
      inspect: ["Ask the owner."],
      decisionCriteria: ["The owner confirms."],
      deliverable: "A confirmed answer.",
    },
    targets: [],
    benefits: [],
    effort: { size: "unknown", rationale: "No implementation work.", uncertainty: [] },
    risks: [],
    reviews: [],
    success: { measure: "The owner confirms.", instrumentation: "unknown", rationale: "No implementation work." },
    uncertainty: [],
    contradictions: [],
    reasons: ["The finding requires review."],
  };
  return {
    packet,
    decision: finaliseDecision({ model, packet, modelName: "fixture-model", promptVersion: "recommendation-prompt/2" }),
  };
}

/** A seeded dataset touching every O-type (definition of done). */
function seedAllTypes(): SeedRow[] {
  return [
    // O1 winnable rank: position 6, volume 400
    row("e-o1", "keyword_rank", { query: "local seo", url: "https://x.com/a", cluster: "local", windowEnd: "2026-10-31T00:00:00.000Z", windowRole: "current" }, { "provider:position": metric(6, "rank"), "provider:volume": metric(400, "searches/month") }),
    // O2 striking distance: position 14, impressions 900, ctr 0.008
    row("e-o2", "keyword_rank", { query: "near me seo", url: "https://x.com/b", cluster: "local", windowEnd: "2026-10-31T00:00:00.000Z", windowRole: "current" }, { "provider:position": metric(14, "rank"), "first_party:impressions": metric(900, "count", "first_party"), "first_party:ctr": metric(0.008, "ratio", "first_party") }),
    // O3 content gap: competitors cover, we do not rank
    row("e-o3", "serp_snapshot", { query: "seo audit checklist", cluster: "content", competitorCovered: "true" }, { "provider:volume": metric(220, "searches/month") }),
    // O4 AEO citation gap: asked, competitor cited, we not; knowledge answers
    row("e-o4", "ai_visibility_observation", { question: "how much does seo cost", cluster: "faq" }, { "provider:citedCount": metric(0, "count"), "provider:competitorCitedCount": metric(2, "count"), "provider:askCount": metric(5, "count") }),
    row("e-o4-why", "knowledge_fact", { question: "how much does seo cost" }, {}),
    // O5 presence gap: question never observed
    row("e-o5", "question_coverage", { question: "do you offer audits", cluster: "faq", observed: "false" }, {}),
    row("e-o5-why", "knowledge_fact", { question: "do you offer audits" }, {}),
    // O6 fact mismatch
    row("e-o6", "onpage_crawl", { url: "https://x.com/hours", question: "opening hours", field: "hours", factMismatch: "true" }, {}),
    row("e-o6-why", "knowledge_fact", { question: "opening hours" }, {}),
    // O7 technical defect: the page has recorded demand, which is what makes a
    // page-level defect worth acting on (spine plan §3).
    row("e-o7", "onpage_crawl", { url: "https://x.com/broken", issueType: "broken_link", impact: "crawlability" }, { "provider:issueCount": metric(4, "count") }),
    row("e-o7-demand", "keyword_rank", { query: "broken page", url: "https://x.com/broken", windowEnd: "2026-10-31T00:00:00.000Z", windowRole: "current" }, { "first_party:impressions": metric(300, "count", "first_party") }),
    // O8 structured data gap
    row("e-o8", "onpage_crawl", { url: "https://x.com/services", schemaType: "LocalBusiness", schemaMissing: "true", impact: "structured_data" }, { "first_party:issueCount": metric(1, "count", "first_party") }),
    // The page carries demand, which is what admits a presentational gap to the board.
    row("e-o8-demand", "keyword_rank", { query: "local seo services", url: "https://x.com/services", windowEnd: "2026-10-31T00:00:00.000Z", windowRole: "current" }, { "first_party:impressions": metric(120, "count", "first_party") }),
    row("e-o8-why", "knowledge_fact", { question: "who are you" }, {}),
    // O9 backlink gap
    row("e-o9", "backlink_profile", { competitor: "rival.com", cluster: "local" }, { "provider:referringDomainGap": metric(9, "count") }),
    // O10 cannibalization: two urls one query
    row("e-o10a", "keyword_rank", { query: "pricing", url: "https://x.com/pricing", cluster: "money", windowEnd: "2026-10-31T00:00:00.000Z", windowRole: "current" }, { "provider:position": metric(9, "rank"), "provider:volume": metric(500, "searches/month"), "first_party:impressions": metric(120, "count", "first_party") }),
    row("e-o10b", "keyword_rank", { query: "pricing", url: "https://x.com/plans", windowEnd: "2026-10-31T00:00:00.000Z", windowRole: "current" }, { "provider:position": metric(12, "rank"), "provider:volume": metric(500, "searches/month"), "first_party:impressions": metric(40, "count", "first_party") }),
    // O11 freshness decay: same query+url, position moved 5 -> 11
    row("e-o11a", "keyword_rank", { query: "seo packages", url: "https://x.com/packages", windowEnd: "2026-09-30T00:00:00.000Z", windowRole: "previous" }, { "provider:position": metric(5, "rank"), "provider:volume": metric(300, "searches/month"), "first_party:impressions": metric(300, "count", "first_party") }, new Date("2026-09-30T00:00:00.000Z")),
    row("e-o11b", "keyword_rank", { query: "seo packages", url: "https://x.com/packages", windowEnd: "2026-10-31T00:00:00.000Z", windowRole: "current" }, { "provider:position": metric(11, "rank"), "provider:volume": metric(300, "searches/month"), "first_party:impressions": metric(200, "count", "first_party") }, new Date("2026-10-31T00:00:00.000Z")),
    // O12 page experience
    row("e-o12", "vitals", { url: "https://x.com/home" }, { "first_party:lcpSeconds": metric(3.4, "seconds", "first_party") }),
    // O13 user pain point (one-legged: why only)
    row("e-o13", "research_finding", { painPoint: "true", painPointSummary: "owners fear contracts" }, {}),
    // O14 offer positioning gap (one-legged: why only)
    row("e-o14", "research_finding", { positioningGap: "true", gapSummary: "rivals sell retainers, we sell sprints" }, {}),
  ];
}

function mockDb(seed: SeedRow[], clusters: Array<{ id: string; slug: string; name: string }> = []) {
  const created: Array<Record<string, unknown>> = [];
  const updated: Array<Record<string, unknown>> = [];
  const parked: Array<Record<string, unknown>> = [];
  const edges: Array<Record<string, unknown>> = [];
  const byDedup = new Map<string, { id: string; status: string }>();
  let counter = 0;
  const db = {
    evidenceRecord: {
      findMany: vi.fn(async (args?: { where?: { kind?: unknown; supersededById?: unknown; dimensions?: { path?: string[]; equals?: string } } }) => {
        let rows = seed;
        const kindFilter = args?.where?.kind;
        if (kindFilter) {
          const kinds = typeof kindFilter === "string" ? [kindFilter] : (kindFilter as { in?: string[] }).in;
          if (kinds) rows = rows.filter((r) => kinds.includes(r.kind));
        }
        const clusterFilter = args?.where?.dimensions?.equals;
        if (clusterFilter) rows = rows.filter((r) => r.dimensions["cluster"] === clusterFilter);
        return rows;
      }),
    },
    demandMapCluster: { findMany: vi.fn().mockResolvedValue(clusters) },
    // The priority index ranks on the cluster's intent and the owner's declared offer
    // value, so the run reads both. Defaulted to "nothing declared", which scores on
    // intent alone — the same state a real site is in before an owner sets a value.
    site: { findFirst: vi.fn().mockResolvedValue({ id: "site-1" }) },
    siteProfile: { findUnique: vi.fn().mockResolvedValue({ constraints: {} }) },
    crawl: { findFirst: vi.fn().mockResolvedValue(null) },
    auditPage: { findMany: vi.fn().mockResolvedValue([]) },
    opportunity: {
      findMany: vi.fn(async (args?: { where?: { status?: { in?: string[] }; scoreValue?: { lt?: number } } }) => {
        return [...byDedup.values()]
          .filter((r) => !args?.where?.status?.in || args.where.status.in.includes(r.status))
          .filter((r) => args?.where?.scoreValue?.lt == null || ((r as { scoreValue?: number }).scoreValue ?? 0) < args.where.scoreValue.lt)
          .map((r) => ({ id: r.id, status: r.status, scoreValue: (r as { scoreValue?: number }).scoreValue ?? 0 }));
      }),
      findUnique: vi.fn(async (args: { where: { projectId_siteId_dedupKey: { projectId: string; siteId: string | null; dedupKey: string } } }) => byDedup.get(`${args.where.projectId_siteId_dedupKey.projectId}:${args.where.projectId_siteId_dedupKey.siteId}:${args.where.projectId_siteId_dedupKey.dedupKey}`) ?? null),
      create: vi.fn(async (args: { data: { projectId: string; siteId: string; dedupKey: string; scoreValue: number; status?: string } }) => {
        counter += 1;
        const record = { id: `op-${counter}`, status: "detected", ...args.data };
        byDedup.set(`${args.data.projectId}:${args.data.siteId}:${args.data.dedupKey}`, { id: record.id, status: "detected" });
        created.push(record);
        return record;
      }),
      update: vi.fn(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
        const entry = [...byDedup.values()].find((r) => r.id === args.where.id);
        if (entry) Object.assign(entry, args.data);
        updated.push(args.data);
        return { ...entry, ...args.data };
      }),
      groupBy: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn(async (args: { where: { id: { in: string[] } }; data: Record<string, unknown> }) => {
        for (const entry of byDedup.values()) {
          if (args.where.id.in.includes(entry.id)) Object.assign(entry, args.data);
        }
        return { count: args.where.id.in.length };
      }),
    },
    evidenceEdge: {
      upsert: vi.fn(async (args: { create: Record<string, unknown> }) => {
        edges.push(args.create);
        return { id: `edge-${edges.length}` };
      }),
      count: vi.fn().mockResolvedValue(3),
    },
  };
  return { db, created, updated, parked, edges, byDedup };
}

describe("funnel detectors (wave 1 definition of done)", () => {
  it("projects only a scoped canonical archive and leaves a broken archive out of the backlog", async () => {
    const { packet, decision } = canonicalArchive();
    const valid = row("e-canonical", "research_finding", {
      painPoint: "true",
      findingId: "finding-1",
      recommendationDedupKey: "O13:documents",
      recommendationDecisionJson: JSON.stringify(decision),
      recommendationFinalPacketJson: JSON.stringify(packet),
    }, {});
    const { db, created } = mockDb([valid]);
    await runDetectors(db as never, "p1", { siteId: "site-one", now: NOW });
    expect(created.find((item) => item.type === "O13_user_pain_point")?.dedupKey).toBe("O13:documents");

    const corrupt = row("e-corrupt", "research_finding", {
      painPoint: "true",
      findingId: "finding-1",
      recommendationDedupKey: "O13:other",
      recommendationDecisionJson: JSON.stringify(decision),
      recommendationFinalPacketJson: JSON.stringify(packet),
    }, {});
    const rejected = mockDb([corrupt]);
    await runDetectors(rejected.db as never, "p1", { siteId: "site-one", now: NOW });
    expect(rejected.created.some((item) => item.type === "O13_user_pain_point")).toBe(false);
    const malformed = mockDb([{ ...valid, dimensions: { ...valid.dimensions, recommendationDecisionJson: "" } }]);
    await runDetectors(malformed.db as never, "p1", { siteId: "site-one", now: NOW });
    expect(malformed.created.some((item) => item.type === "O13_user_pain_point")).toBe(false);
  });

  it("suppresses only a matching scoped canonical rejection", async () => {
    const { packet, decision } = canonicalArchive("rejected");
    const updates: unknown[] = [];
    const db = {
      opportunity: {
        findMany: vi.fn(async (args: { where: { type?: { in: string[] } } }) =>
          [{ id: "op-1", type: "O13_user_pain_point", dedupKey: "O13:documents" },
            { id: "op-map", type: "O3_content_gap", dedupKey: "O13:documents" }]
            .filter((row) => args.where.type?.in.includes(row.type))),
        update: vi.fn(async (args: unknown) => { updates.push(args); }),
      },
    };
    const archiveRow = row("e-canonical", "research_finding", {
      findingId: "finding-1",
      recommendationDedupKey: "O13:documents",
      recommendationDecisionJson: JSON.stringify(decision),
      recommendationFinalPacketJson: JSON.stringify(packet),
    }, {});
    await applyDecisionSuppression(db as never, {
      projectId: "p1", siteId: "site-one", detectedBy: "test", evidence: [archiveRow],
      ownedTypes: ["O13_user_pain_point"],
    });
    expect(updates).toHaveLength(1);
    expect(db.opportunity.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        projectId: "p1",
        siteId: "site-one",
        type: { in: ["O13_user_pain_point"] },
      }),
    }));
    expect(updates[0]).toEqual(expect.objectContaining({
      where: expect.objectContaining({
        projectId: "p1",
        siteId: "site-one",
        type: { in: ["O13_user_pain_point"] },
      }),
    }));

    updates.length = 0;
    const foreign = row("e-foreign", "research_finding", {
      findingId: "finding-1",
      recommendationDedupKey: "O13:documents",
      recommendationDecisionJson: JSON.stringify(decision),
      recommendationFinalPacketJson: JSON.stringify(packet),
    }, {});
    await applyDecisionSuppression(db as never, {
      projectId: "p1", siteId: "other-site", detectedBy: "test", evidence: [foreign],
      ownedTypes: ["O13_user_pain_point"],
    });
    expect(updates).toHaveLength(0);
  });

  it("does not run decision suppression without detector-owned types", async () => {
    const { packet, decision } = canonicalArchive("rejected");
    const findMany = vi.fn();
    const archiveRow = row("e-canonical", "research_finding", {
      findingId: "finding-1",
      recommendationDedupKey: "O13:documents",
      recommendationDecisionJson: JSON.stringify(decision),
      recommendationFinalPacketJson: JSON.stringify(packet),
    }, {});
    const result = await applyDecisionSuppression({ opportunity: { findMany } } as never, {
      projectId: "p1",
      siteId: "site-one",
      detectedBy: "test",
      evidence: [archiveRow],
      ownedTypes: [],
    });
    expect(result).toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
  });

  it("does not stale-park a canonical projection whose archive is broken", async () => {
    const updateMany = vi.fn();
    const db = {
      opportunity: {
        findMany: vi.fn().mockResolvedValue([{
          id: "op-1",
          type: "O13_user_pain_point",
          dedupKey: "O13:documents",
          recommendationEvidenceId: "finding-evidence",
        }]),
        updateMany,
      },
    };
    const retired = await retireStaleDetected(db as never, {
      projectId: "p1",
      siteId: "site-one",
      produced: new Map([["O13_user_pain_point", new Set()]]),
      detectedBy: "test",
      protectedRecommendationEvidenceIds: new Set(["finding-evidence"]),
    });
    expect(retired).toEqual([]);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("scopes evidence, clusters, offers, and win-probability reads to the requested site", async () => {
    const { db, created } = mockDb(seedAllTypes(), [{ id: "c1", slug: "local", name: "Local" }]);
    await runDetectors(db as never, "p1", { siteId: "site-one", now: NOW, dryRun: false });
    expect(db.evidenceRecord.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ projectId: "p1", siteId: "site-one" }),
    }));
    expect(db.demandMapCluster.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ projectId: "p1", siteId: "site-one" }),
    }));
    expect(db.siteProfile.findUnique).toHaveBeenCalledWith({
      where: { siteId: "site-one" }, select: { constraints: true },
    });
    expect(created.length).toBeGreaterThan(0);
  });

  it("fails closed for a project-only production call when multiple sites exist", async () => {
    const { db } = mockDb(seedAllTypes());
    (db.site as unknown as { findMany: ReturnType<typeof vi.fn> }).findMany = vi
      .fn()
      .mockResolvedValue([{ id: "site-one" }, { id: "site-two" }]);
    await expect(runDetectors(db as never, "p1", { dryRun: true })).rejects.toThrow(
      "runDetectors requires siteId for multi-site project p1",
    );
    expect(db.evidenceRecord.findMany).not.toHaveBeenCalled();
  });

  it("detects at least one opportunity per O-type from a seeded dataset", async () => {
    const { db, created } = mockDb(seedAllTypes(), [{ id: "c1", slug: "local", name: "Local" }]);
    const result = await runDetectors(db as never, "p1", { siteId: "site-one", now: NOW });
    const types = new Set(created.map((row) => row.type));
    for (const type of [
      "O1_winnable_rank",
      "O2_striking_distance",
      "O3_content_gap",
      "O4_aeo_citation_gap",
      "O5_aeo_presence_gap",
      "O6_business_fact_mismatch",
      "O7_technical_defect",
      "O8_structured_data_gap",
      "O9_backlink_gap",
      "O10_cannibalization",
      "O11_freshness_decay",
      "O12_page_experience",
      "O13_user_pain_point",
      "O14_offer_positioning_gap",
    ]) {
      expect(types, `${type} missing`).toContain(type);
    }
    expect(result.created).toBe(created.length);
  });

  it("scores opportunities with declared, stored inputs", async () => {
    const { db, created } = mockDb(seedAllTypes());
    await runDetectors(db as never, "p1", { siteId: "site-one", now: NOW });
    const o1 = created.find((row) => row.type === "O1_winnable_rank");
    expect(o1?.scoreValue).toBeGreaterThan(0);
    expect(o1?.scoreValue).toBeLessThanOrEqual(100);
    const inputs = o1?.scoreInputs as { worth: { volume: number }; winProbability: { rankDistance: number | null } };
    expect(inputs.worth.volume).toBe(400);
    expect(inputs.winProbability.rankDistance).not.toBeNull();
  });

  it("scores O3 from matching current keyword demand, with a declared asset target and hypothesis fallback", async () => {
    const volumes = [10, 200, 900, 2_400];
    const queries = [
      "content gap demand 10",
      "content gap demand 200",
      "content gap demand 900",
      "content gap demand 2400",
      "content gap no demand",
      "content gap wrong locale",
    ];
    const serpRows = queries.map((query, index) =>
      row(`serp-${index}`, "serp_snapshot", {
        query,
        locale: "en:2840",
        cluster: "content",
        competitorCovered: "true",
      }, {}),
    );
    const demandRows = volumes.map((volume, index) =>
      row(`volume-${index}`, "keyword_metrics", {
        query: `  ${queries[index].toUpperCase()}  `,
        locale: "en:2840",
        product: "keyword_overview",
      }, { "provider:volume": metric(volume, "searches/month") }),
    );
    demandRows.push(
      row("volume-10-lower", "keyword_metrics", {
        query: queries[0],
        locale: "en:2840",
        product: "keyword_overview",
      }, { "provider:volume": metric(5, "searches/month") }),
      row("volume-10-max", "keyword_metrics", {
        query: queries[0],
        locale: "en:2840",
        product: "keyword_overview",
      }, { "provider:volume": metric(10, "searches/month") }),
      row("volume-invalid-negative", "keyword_metrics", {
        query: queries[1],
        locale: "en:2840",
        product: "keyword_overview",
      }, { "provider:volume": metric(-999, "searches/month") }),
      row("volume-invalid-nan", "keyword_metrics", {
        query: queries[2],
        locale: "en:2840",
        product: "keyword_overview",
      }, { "provider:volume": metric(Number.NaN, "searches/month") }),
    );
    const zeroQuery = "content gap demand zero";
    serpRows.push(row("serp-zero", "serp_snapshot", {
      query: zeroQuery,
      locale: "en:2840",
      cluster: "content",
      competitorCovered: "true",
    }, {}));
    demandRows.push(row("volume-zero", "keyword_metrics", {
      query: zeroQuery.toUpperCase(),
      locale: "en:2840",
      product: "keyword_overview",
    }, { "provider:volume": metric(0, "searches/month") }));
    demandRows.push(row("wrong-locale-volume", "keyword_metrics", {
      query: queries[5],
      locale: "fr:2250",
      product: "keyword_overview",
    }, { "provider:volume": metric(2_400, "searches/month") }));

    const { db, created, edges } = mockDb([...serpRows, ...demandRows]);
    await runDetectors(db as never, "p1", { siteId: "site-one", now: NOW });

    const byQuery = new Map(created
      .filter((candidate) => candidate.type === "O3_content_gap")
      .map((candidate) => [candidate.dedupKey, candidate]));
    const demandCandidates = volumes.map((_, index) => byQuery.get(`O3:${queries[index]}`)!);
    const scores = demandCandidates.map((candidate) => Number(candidate.scoreValue));
    expect(new Set(scores).size).toBe(volumes.length);
    expect(scores).toEqual([...scores].sort((a, b) => a - b));
    for (let index = 0; index < volumes.length; index += 1) {
      const candidate = demandCandidates[index];
      expect(candidate).toBeDefined();
      expect(edges).toContainEqual(expect.objectContaining({ fromId: `volume-${index}`, relation: "supporting" }));
      expect(edges).toContainEqual(expect.objectContaining({ fromId: `serp-${index}`, relation: "supporting" }));
      expect(candidate.scoreInputs).toMatchObject({
        worth: {
          volume: volumes[index],
          volumeSource: "provider",
          targetPosition: 10,
          intervention: "create_asset",
          measurement: "observed_baseline",
          unmeasured: false,
        },
      });
    }
    expect(edges).not.toContainEqual(expect.objectContaining({ fromId: "volume-10-lower", relation: "supporting" }));
    expect(edges).not.toContainEqual(expect.objectContaining({ fromId: "volume-10-max", relation: "supporting" }));
    expect(edges).not.toContainEqual(expect.objectContaining({ fromId: "volume-invalid-negative", relation: "supporting" }));
    expect(edges).not.toContainEqual(expect.objectContaining({ fromId: "volume-invalid-nan", relation: "supporting" }));

    const zeroDemand = byQuery.get(`O3:${zeroQuery}`);
    expect(zeroDemand?.scoreInputs).toMatchObject({
      worth: {
        volume: 0,
        volumeSource: "provider",
        targetPosition: 10,
        measurement: "observed_baseline",
        unmeasured: false,
      },
    });
    expect(edges).toContainEqual(expect.objectContaining({ fromId: "volume-zero", relation: "supporting" }));

    const noDemand = byQuery.get(`O3:${queries[4]}`);
    const wrongLocale = byQuery.get(`O3:${queries[5]}`);
    for (const candidate of [noDemand, wrongLocale]) {
      expect(candidate?.scoreInputs).toMatchObject({
        worth: {
          volume: null,
          targetPosition: 10,
          intervention: "create_asset",
          measurement: "unquantified",
          unmeasured: true,
        },
      });
      expect((candidate?.scoreInputs as { worth: { volumeSource?: string } })?.worth.volumeSource).toBeUndefined();
    }
  });

  it("produces one-legged opportunities (why only) that are valid and visible", async () => {
    const { db, created } = mockDb(seedAllTypes());
    await runDetectors(db as never, "p1", { siteId: "site-one", now: NOW });
    const o13 = created.find((row) => row.type === "O13_user_pain_point");
    expect(o13).toBeTruthy();
    expect((o13?.scoreInputs as { evidenceCompleteness?: string }).evidenceCompleteness).toBe("why");
  });

  it("detects a cluster play for an under-covered tracked cluster", async () => {
    const seed = seedAllTypes();
    const clusterEvidence: SeedRow[] = [];
    for (let i = 0; i < 5; i += 1) {
      clusterEvidence.push(row(`e-uni-${i}`, "keyword_universe_membership", { cluster: "thin", query: `q${i}` }, {}));
    }
    clusterEvidence.push(row("e-rank-1", "keyword_rank", { cluster: "thin", query: "q0", url: "https://x.com/t" }, { "provider:position": metric(30, "rank") }));
    const { db, created } = mockDb([...seed, ...clusterEvidence], [{ id: "c2", slug: "thin", name: "Thin cluster" }]);
    await runDetectors(db as never, "p1", { siteId: "site-one", now: NOW });
    const clusterPlay = created.find((row) => String(row.dedupKey) === `O3:cluster:thin`);
    expect(clusterPlay).toBeTruthy();
    expect(String(clusterPlay?.title)).toContain("topical authority");
  });

  it("dedups: the same keyword+url across detectors is one opportunity", async () => {
    const seed = seedAllTypes();
    // the identical evidence row twice -> same dedupKey -> one opportunity
    const { db, created } = mockDb([...seed, ...seed.filter((r) => r.id === "e-o1")]);
    const result = await runDetectors(db as never, "p1", { siteId: "site-one", now: NOW });
    const local = created.filter((row) => String(row.dedupKey) === "O1:local seo:https://x.com/a");
    expect(local).toHaveLength(1);
    expect(result.updated).toBeGreaterThan(0);
  });

  it("hysteresis parks detected opportunities below threshold without deleting them", async () => {
    const seed = seedAllTypes();
    const { db } = mockDb(seed);
    await runDetectors(db as never, "p1", { siteId: "site-one", now: NOW });
    // Simulate a drift: rewrite the seeded rank evidence to a worthless position and re-run
    const drifted = seed.map((r) => (r.id === "e-o1" ? { ...r, metrics: { "provider:position": metric(9, "rank"), "provider:volume": metric(1, "searches/month") } } : r));
    const db2 = mockDb(drifted).db;
    // reuse the same opportunity map so dedup sees the existing rows
    const { db: db3 } = mockDb(drifted);
    Object.assign(db3.opportunity, db.opportunity);
    await runDetectors(db3 as never, "p1", { siteId: "site-one", now: NOW });
    expect(db3.opportunity.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "parked", parkReason: "score_below_threshold" }) })
    );
  });

  it("only fires above the stated threshold (detector hygiene)", () => {
    expect(DETECTOR_THRESHOLDS.minVolume).toBe(10);
    expect(DETECTOR_THRESHOLDS.maxLcpSeconds).toBe(2.5);
    expect(DETECTOR_THRESHOLDS.freshnessDecayDelta).toBe(3);
  });

  it("never reads raw payloads or makes paid calls (reads over evidence only)", async () => {
    const { db } = mockDb(seedAllTypes());
    await runDetectors(db as never, "p1", { siteId: "site-one", now: NOW });
    expect(db.evidenceRecord.findMany).toHaveBeenCalled();
    expect(Object.keys(db).some((key) => /rawProviderResponse|dataforseo|fetch|http/.test(key))).toBe(false);
  });
});

describe("page-level defect economics (spine plan §2.3, §3)", () => {
  const crawl = (id: string, url: string, issueType: string, extra: Record<string, unknown> = {}) =>
    row(id, "onpage_crawl", { url, issueType, impact: "crawlability", ...extra }, { "provider:issueCount": metric(1, "count") });

  it("skips a no-demand defect when the issue is not systemic", async () => {
    const { db, created } = mockDb([crawl("c1", "https://x.com/dead", "broken_link")]);
    await runDetectors(db as never, "p1", { siteId: "site-one", now: NOW });
    expect(created.some((row) => row.type === "O7_technical_defect")).toBe(false);
  });

  it("keeps a no-demand defect when the same issue spans three pages", async () => {
    const seed = [
      crawl("c1", "https://x.com/a", "broken_link"),
      crawl("c2", "https://x.com/b", "broken_link"),
      crawl("c3", "https://x.com/c", "broken_link"),
    ];
    const { db, created } = mockDb(seed);
    await runDetectors(db as never, "p1", { siteId: "site-one", now: NOW });
    // Three pages sharing one defect is one delivery, not three decisions.
    const defects = created.filter((row) => row.type === "O7_technical_defect");
    expect(defects).toHaveLength(1);
    expect(String(defects[0].title)).toContain("3 pages");
  });

  it("takes a defect's worth from the page's impressions, not a query volume", async () => {
    const seed = [
      crawl("c1", "https://x.com/traffic", "missing_description"),
      row("r1", "keyword_rank", { query: "q", url: "https://x.com/traffic" }, { "first_party:impressions": metric(420, "count", "first_party") }),
    ];
    const { db, created } = mockDb(seed);
    await runDetectors(db as never, "p1", { siteId: "site-one", now: NOW });
    const o7 = created.find((row) => row.type === "O7_technical_defect");
    const worth = (o7?.scoreInputs as { worth: { volume: number; volumeSource: string } }).worth;
    expect(worth.volume).toBe(420);
    expect(worth.volumeSource).toBe("first_party");
  });

  it("collapses ten pages sharing a schema gap into one site-level opportunity", async () => {
    // Demand is seeded on each page: a presentational gap is admitted only when the
    // pages it affects earn, so without this the gate filters it before collapse can
    // be observed. That is a different rule; this test is about the collapse.
    const seed = Array.from({ length: 12 }, (_, i) => [
      row(`s${i}`, "onpage_crawl", { url: `https://x.com/p${i}`, schemaType: "LocalBusiness", schemaMissing: "true", impact: "structured_data" }, { "first_party:issueCount": metric(1, "count", "first_party") }),
      row(`s${i}-demand`, "keyword_rank", { query: `q${i}`, url: `https://x.com/p${i}`, windowEnd: "2026-10-31T00:00:00.000Z", windowRole: "current" }, { "first_party:impressions": metric(40, "count", "first_party") }),
    ]).flat();
    const { db, created } = mockDb(seed);
    await runDetectors(db as never, "p1", { siteId: "site-one", now: NOW });
    const o8 = created.filter((row) => row.type === "O8_structured_data_gap");
    expect(o8).toHaveLength(1);
    expect(String(o8[0].title)).toContain("12 pages");
  });

  it("collapses an issue covering a quarter of crawled pages even below the page floor", async () => {
    const seed = Array.from({ length: 2 }, (_, i) => [
      row(`s${i}`, "onpage_crawl", { url: `https://x.com/p${i}`, schemaType: "identity", schemaMissing: "true", impact: "structured_data" }, { "first_party:issueCount": metric(1, "count", "first_party") }),
      row(`s${i}-demand`, "keyword_rank", { query: `q${i}`, url: `https://x.com/p${i}`, windowEnd: "2026-10-31T00:00:00.000Z", windowRole: "current" }, { "first_party:impressions": metric(40, "count", "first_party") }),
    ]).flat();
    // Six crawled pages: two affected pages are a third of the site, so one
    // delivery closes the whole issue.
    const small = mockDb(seed);
    await runDetectors(small.db as never, "p1", { siteId: "site-one", now: NOW, crawledPages: 6 });
    const grouped = small.created.filter((row) => row.type === "O8_structured_data_gap");
    expect(grouped).toHaveLength(1);
    expect(String(grouped[0].title)).toContain("2 pages");

    // The same two pages on a large site are not systemic and stay separate.
    const large = mockDb(seed);
    await runDetectors(large.db as never, "p1", { siteId: "site-one", now: NOW, crawledPages: 100 });
    expect(large.created.filter((row) => row.type === "O8_structured_data_gap")).toHaveLength(2);
  });

  it("parks overflow above the open cap instead of growing without bound", async () => {
    // Distinct issue types so grouping cannot collapse them, and demand on every
    // page so the §3 no-traffic rule does not filter them: this test is about the
    // open cap, not the other two rules.
    const seed = Array.from({ length: 130 }, (_, i) => [
      row(`d${i}`, "onpage_crawl", { url: `https://x.com/d${i}`, issueType: `issue_${i}`, impact: "crawlability" }, { "provider:issueCount": metric(1, "count") }),
      row(`r${i}`, "keyword_rank", { query: `q${i}`, url: `https://x.com/d${i}` }, { "first_party:impressions": metric(50, "count", "first_party") }),
    ]).flat();
    const { db } = mockDb(seed);
    const result = await runDetectors(db as never, "p1", { siteId: "site-one", now: NOW });
    // 130 distinct pages, no single issue reaching the site-level threshold
    expect(result.created + result.updated).toBeGreaterThanOrEqual(130);
    expect(result.parked.length).toBeGreaterThan(0);
  });
});

describe("superseding stale detected rows (spine plan §3)", () => {
  it("parks a detected opportunity the detector no longer emits", async () => {
    const { retireStaleDetected } = await import("@/lib/funnel/detectors");
    const rows = [
      { id: "old-page", type: "O8_structured_data_gap", dedupKey: "O8:https://x.com/a:LocalBusiness" },
      { id: "accepted", type: "O8_structured_data_gap", dedupKey: "O8:https://x.com/b:LocalBusiness" },
    ];
    const parkedIds: string[] = [];
    const findArgs: Array<Record<string, unknown>> = [];
    const db = {
      opportunity: {
        findMany: vi.fn(async (args: Record<string, unknown>) => {
          findArgs.push(args);
          return [rows[0]];
        }),
        updateMany: vi.fn(async (args: { where: { id: { in: string[] } }; data: { status: string } }) => {
          parkedIds.push(...args.where.id.in);
          return { count: args.where.id.in.length };
        }),
      },
    };
    const superseded = await retireStaleDetected(db as never, {
      projectId: "p1",
      siteId: "site-one",
      produced: new Map([["O8_structured_data_gap", new Set(["O8:site:LocalBusiness"])]]),
      detectedBy: "test",
    });
    expect(superseded).toEqual(["old-page"]);
    expect(parkedIds).toEqual(["old-page"]);
    /**
     * Ownership is the capability, not the writer.
     *
     * This used to assert `where.detectedBy === "test"` — a detector retires only rows it wrote.
     * That is the wrong bound, and it is the one that strands work: `detectedBy` has 23 distinct
     * values in production, most of them one-off analysis and verification scripts that will
     * never run again. Rows they left behind could then never be maintained, so a capability
     * would keep showing findings that no current run still sees — stale work presented as
     * current, which is the same defect as hiding work.
     *
     * Scoping by type keeps the guarantee the assertion was reaching for, more strongly: `produced`
     * only ever holds types this run emitted, so a capability owned by the topic map can never be
     * retired by a detector that did not re-produce it.
     */
    const where = findArgs[0].where as Record<string, unknown>;
    expect(where.projectId).toBe("p1");
    expect(where.siteId).toBe("site-one");
    expect((where.type as { in: string[] }).in).toEqual(["O8_structured_data_gap"]);
    expect(where.detectedBy).toEqual({
      notIn: ["phase3:topic-map", "phase5:weekly", "monthly-review", "outcome-review"],
    });
  });
});

