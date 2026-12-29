import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { db } from "@/lib/db";
import { applyOpenCap, runDetectors } from "@/lib/funnel/detectors";
import { postgresIntegrationOptedIn } from "./helpers/postgres-test-guard";

const enabled = postgresIntegrationOptedIn("RUN_MONTHLY_CYCLE_POSTGRES_TESTS");
const integrationDescribe = enabled ? describe : describe.skip;

type Fixture = { workspaceId: string; projectId: string; siteIds: string[] };
const fixtures = new Set<Fixture>();

integrationDescribe("detector open cap PostgreSQL contract", () => {
  beforeAll(async () => {
    const identity = await db.$queryRaw<Array<{ db: string; user: string }>>`
      select current_database() as db, current_user as "user"
    `;
    expect(identity).toEqual([{ db: "mi_cycle", user: "postgres" }]);
  });

  afterEach(async () => {
    for (const fixture of fixtures) {
      await db.workspace.deleteMany({ where: { id: fixture.workspaceId } });
      fixtures.delete(fixture);
    }
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it("parks only owned overflow for one site and leaves other site/producer/type rows intact", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const workspace = await db.workspace.create({
      data: { externalOrganizationId: `detector-cap:${suffix}`, name: `Detector cap ${suffix}` },
      select: { id: true },
    });
    const project = await db.project.create({
      data: { workspaceId: workspace.id, externalProjectId: `detector-cap:${suffix}`, name: `Detector cap ${suffix}` },
      select: { id: true },
    });
    const [siteA, siteB] = await Promise.all([
      db.site.create({ data: { projectId: project.id, domain: `cap-a-${suffix}.fixture.invalid` }, select: { id: true } }),
      db.site.create({ data: { projectId: project.id, domain: `cap-b-${suffix}.fixture.invalid` }, select: { id: true } }),
    ]);
    fixtures.add({ workspaceId: workspace.id, projectId: project.id, siteIds: [siteA.id, siteB.id] });

    const owned = await Promise.all([10, 20, 30].map((scoreValue, index) =>
      db.opportunity.create({
        data: {
          projectId: project.id, siteId: siteA.id, type: "O1_winnable_rank", dimension: "seo",
          title: `Owned ${index}`, summary: "Fixture owned detector row", dedupKey: `owned-${index}-${suffix}`,
          scoreValue, scoreInputs: {}, detectedBy: "fixture-cap-owner",
        },
        select: { id: true, scoreValue: true },
      }),
    ));
    const otherSite = await db.opportunity.create({
      data: {
        projectId: project.id, siteId: siteB.id, type: "O1_winnable_rank", dimension: "seo",
        title: "Other site", summary: "Same owned type, other site", dedupKey: `other-site-${suffix}`,
        scoreValue: 1, scoreInputs: {}, detectedBy: "fixture-cap-owner",
      },
      select: { id: true },
    });
    const otherProducer = await db.opportunity.create({
      data: {
        projectId: project.id, siteId: siteA.id, type: "O2_striking_distance", dimension: "seo",
        title: "Other producer", summary: "Different detector-owned type", dedupKey: `other-producer-${suffix}`,
        scoreValue: 1, scoreInputs: {}, detectedBy: "fixture-other-producer",
      },
      select: { id: true },
    });
    const outOfScopeType = await db.opportunity.create({
      data: {
        projectId: project.id, siteId: siteA.id, type: "O3_content_gap", dimension: "content",
        title: "Out of scope", summary: "Type excluded by cap ownership", dedupKey: `out-of-scope-${suffix}`,
        scoreValue: 1, scoreInputs: {}, detectedBy: "fixture-cap-owner",
      },
      select: { id: true },
    });

    const parked = await applyOpenCap(db, {
      projectId: project.id,
      siteId: siteA.id,
      cap: 2,
      detectedBy: "fixture-cap-owner",
      ownedTypes: ["O1_winnable_rank"],
    });
    const expectedOverflow = owned.find((row) => row.scoreValue === 10)!;
    expect(parked).toEqual([expectedOverflow.id]);

    const persisted = await db.opportunity.findMany({
      where: { id: { in: [ ...owned.map((row) => row.id), otherSite.id, otherProducer.id, outOfScopeType.id ] } },
      select: { id: true, status: true, parkReason: true, decidedBy: true },
    });
    const byId = new Map(persisted.map((row) => [row.id, row]));
    expect(byId.get(expectedOverflow.id)).toMatchObject({
      status: "parked", parkReason: "cap", decidedBy: "fixture-cap-owner",
    });
    for (const retained of [...owned.filter((row) => row.id !== expectedOverflow.id).map((row) => row.id),
      otherSite.id, otherProducer.id, outOfScopeType.id]) {
      expect(byId.get(retained)).toMatchObject({ status: "detected", parkReason: null, decidedBy: null });
    }
  });

  it("produces measured O3 and explicit O6 proposals from stored evidence, idempotently and site-scoped", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const workspace = await db.workspace.create({
      data: { externalOrganizationId: `detector-production:${suffix}`, name: `Detector production ${suffix}` },
      select: { id: true },
    });
    const project = await db.project.create({
      data: {
        workspaceId: workspace.id,
        externalProjectId: `detector-production:${suffix}`,
        name: `Detector production ${suffix}`,
      },
      select: { id: true },
    });
    const [siteA, siteB] = await Promise.all([
      db.site.create({ data: { projectId: project.id, domain: `production-a-${suffix}.fixture.invalid` }, select: { id: true } }),
      db.site.create({ data: { projectId: project.id, domain: `production-b-${suffix}.fixture.invalid` }, select: { id: true } }),
    ]);
    fixtures.add({ workspaceId: workspace.id, projectId: project.id, siteIds: [siteA.id, siteB.id] });

    const observedAt = new Date("2026-12-15T12:00:00.000Z");
    const createEvidence = async (siteId: string, kind: "serp_snapshot" | "keyword_metrics" | "onpage_crawl" | "knowledge_fact", key: string, dimensions: object, metrics: object = {}) =>
      db.evidenceRecord.create({
        data: {
          projectId: project.id,
          siteId,
          kind,
          observedAt,
          producer: "fixture",
          dimensions,
          metrics,
          observationHash: `${suffix}:${key}`,
        },
        select: { id: true },
      });
    const evidenceA = await Promise.all([
      createEvidence(siteA.id, "serp_snapshot", "a-serp", {
        query: "fixture safety guide", competitorCovered: "true", cluster: "fixture-topic", locale: "en-US",
      }),
      createEvidence(siteA.id, "keyword_metrics", "a-metrics", {
        query: "fixture safety guide", locale: "en-US",
      }, {
        "provider:volume": { value: 240, unit: "searches/month", source: "provider" },
      }),
      createEvidence(siteA.id, "onpage_crawl", "a-crawl", {
        url: `https://production-a-${suffix}.fixture.invalid/hours`,
        question: "opening hours", field: "hours", factMismatch: "true",
      }),
      createEvidence(siteA.id, "knowledge_fact", "a-knowledge", {
        question: "opening hours", field: "hours",
      }),
    ]);
    const evidenceB = await Promise.all([
      createEvidence(siteB.id, "serp_snapshot", "b-serp", {
        query: "fixture safety guide", competitorCovered: "true", cluster: "fixture-topic", locale: "en-US",
      }),
      createEvidence(siteB.id, "keyword_metrics", "b-metrics", {
        query: "fixture safety guide", locale: "en-US",
      }, {
        "provider:volume": { value: 240, unit: "searches/month", source: "provider" },
      }),
      createEvidence(siteB.id, "onpage_crawl", "b-crawl", {
        url: `https://production-b-${suffix}.fixture.invalid/hours`,
        question: "opening hours", field: "hours", factMismatch: "true",
      }),
      createEvidence(siteB.id, "knowledge_fact", "b-knowledge", {
        question: "opening hours", field: "hours",
      }),
    ]);

    const first = await runDetectors(db, project.id, {
      siteId: siteA.id,
      detectedBy: "fixture-production",
      now: new Date("2026-12-20T12:00:00.000Z"),
    });
    expect(first.created).toBe(2);
    const proposals = await db.opportunity.findMany({
      where: { projectId: project.id, siteId: siteA.id },
      select: {
        id: true, type: true, status: true, parkReason: true, detectedBy: true, dedupKey: true, scoreInputs: true,
        recommendationDecision: true, initiativeId: true,
      },
      orderBy: { type: "asc" },
    });
    expect(proposals).toHaveLength(2);
    expect(proposals.map((row) => row.type).sort()).toEqual(["O3_content_gap", "O6_business_fact_mismatch"]);
    const o3 = proposals.find((row) => row.type === "O3_content_gap")!;
    expect(o3).toMatchObject({
      status: "parked", parkReason: "score_below_threshold",
      detectedBy: "fixture-production", dedupKey: "O3:fixture safety guide",
      recommendationDecision: null, initiativeId: null,
    });
    expect(o3.scoreInputs).toMatchObject({ worth: { volume: 240, volumeSource: "provider" } });
    expect(proposals.find((row) => row.type === "O6_business_fact_mismatch")).toMatchObject({
      status: "detected",
      detectedBy: "fixture-production",
      dedupKey: `O6:https://production-a-${suffix}.fixture.invalid/hours:hours`,
      recommendationDecision: null,
      initiativeId: null,
    });
    const o6 = proposals.find((row) => row.type === "O6_business_fact_mismatch")!;
    const actualLinks = await db.evidenceEdge.findMany({
      where: {
        toType: "opportunity",
        toId: { in: proposals.map((row) => row.id) },
        relation: "supporting",
      },
      select: { fromType: true, fromId: true, toId: true, relation: true },
    });
    expect(actualLinks).toHaveLength(4);
    expect(actualLinks).toEqual(expect.arrayContaining([
      { fromType: "evidence_record", fromId: evidenceA[0].id, toId: o3.id, relation: "supporting" },
      { fromType: "evidence_record", fromId: evidenceA[1].id, toId: o3.id, relation: "supporting" },
      { fromType: "evidence_record", fromId: evidenceA[2].id, toId: o6.id, relation: "supporting" },
      { fromType: "evidence_record", fromId: evidenceA[3].id, toId: o6.id, relation: "supporting" },
    ]));
    expect(actualLinks.some((edge) => evidenceB.some((evidence) => evidence.id === edge.fromId))).toBe(false);
    expect(await db.opportunity.count({ where: { projectId: project.id, siteId: siteB.id } })).toBe(0);

    const second = await runDetectors(db, project.id, {
      siteId: siteA.id,
      detectedBy: "fixture-production",
      now: new Date("2026-12-20T12:00:00.000Z"),
    });
    expect(second.created).toBe(0);
    expect(await db.opportunity.count({ where: { projectId: project.id, siteId: siteA.id } })).toBe(2);
    expect(await db.opportunity.count({ where: { projectId: project.id, siteId: siteB.id } })).toBe(0);
    expect(await db.task.count({ where: { opportunity: { projectId: project.id } } })).toBe(0);
    expect(await db.agentTask.count({ where: { siteId: { in: [siteA.id, siteB.id] } } })).toBe(0);
    expect(await db.job.count({ where: { projectId: project.id } })).toBe(0);
  });
});
