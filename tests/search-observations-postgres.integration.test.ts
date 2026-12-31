import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { db } from "@/lib/db";
import { readPlanSearchObservations } from "@/lib/research/search-observations";
import { postgresIntegrationOptedIn } from "./helpers/postgres-test-guard";

const enabled = postgresIntegrationOptedIn("RUN_MONTHLY_CYCLE_POSTGRES_TESTS");
const integrationDescribe = enabled ? describe : describe.skip;

type Fixture = { workspaceId: string; projectIds: string[]; rawResponseIds: string[] };
const fixtures = new Set<Fixture>();

integrationDescribe("plan search observations PostgreSQL contract", () => {
  beforeAll(async () => {
    const identity = await db.$queryRaw<Array<{ db: string; user: string }>>`
      select current_database() as db, current_user as "user"
    `;
    expect(identity).toEqual([{ db: "mi_cycle", user: "postgres" }]);
  });

  afterEach(async () => {
    for (const fixture of fixtures) {
      await db.evidenceRecord.deleteMany({ where: { projectId: { in: fixture.projectIds } } });
      await db.project.deleteMany({ where: { id: { in: fixture.projectIds } } });
      await db.rawProviderResponse.deleteMany({ where: { id: { in: fixture.rawResponseIds } } });
      await db.workspace.deleteMany({ where: { id: fixture.workspaceId } });
      fixtures.delete(fixture);
    }
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it("reads only attributable as-of search answers, PAA and citations for the requested site and project", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const workspace = await db.workspace.create({
      data: { externalOrganizationId: `search-observations:${suffix}`, name: `Search observations ${suffix}` },
      select: { id: true },
    });
    const [project, otherProject] = await Promise.all([
      db.project.create({
        data: { workspaceId: workspace.id, externalProjectId: `search-observations:${suffix}`, name: `Search observations ${suffix}` },
        select: { id: true },
      }),
      db.project.create({
        data: { workspaceId: workspace.id, externalProjectId: `search-observations-other:${suffix}`, name: `Other project ${suffix}` },
        select: { id: true },
      }),
    ]);
    const [site, siblingSite, otherProjectSite] = await Promise.all([
      db.site.create({ data: { projectId: project.id, domain: `search-a-${suffix}.fixture.invalid` }, select: { id: true } }),
      db.site.create({ data: { projectId: project.id, domain: `search-b-${suffix}.fixture.invalid` }, select: { id: true } }),
      db.site.create({ data: { projectId: otherProject.id, domain: `search-other-${suffix}.fixture.invalid` }, select: { id: true } }),
    ]);
    const fixture: Fixture = { workspaceId: workspace.id, projectIds: [project.id, otherProject.id], rawResponseIds: [] };
    fixtures.add(fixture);

    const cutoff = new Date("2027-01-01T00:00:00.000Z");
    const observedAt = new Date("2026-12-20T12:00:00.000Z");
    const beforeCutoff = new Date("2026-12-20T12:01:00.000Z");
    const afterCutoff = new Date("2027-01-02T12:00:00.000Z");
    const locale = "en:2840";
    type RawInput = {
      provider?: string;
      product?: string;
      endpoint?: string;
      locale?: string;
      status?: string;
      payload: object;
      requestedAt?: Date;
      deliveredAt?: Date;
      createdAt?: Date;
    };
    const createRaw = async (key: string, input: RawInput) => {
      const raw = await db.rawProviderResponse.create({
        data: {
          provider: input.provider ?? "dataforseo",
          product: input.product ?? "serp",
          endpoint: input.endpoint ?? "google/organic/live/advanced",
          providerTaskId: `${suffix}:${key}`,
          locale: input.locale ?? locale,
          requestedAt: input.requestedAt ?? observedAt,
          deliveredAt: input.deliveredAt ?? beforeCutoff,
          createdAt: input.createdAt ?? beforeCutoff,
          status: input.status ?? "succeeded",
          payload: input.payload,
        },
        select: { id: true },
      });
      fixture.rawResponseIds.push(raw.id);
      return raw.id;
    };
    const createEvidence = async (key: string, input: {
      siteId: string;
      projectId?: string;
      kind?: "serp_snapshot" | "ai_visibility_observation";
      dimensions: object;
      rawResponseId?: string | null;
      observedAt?: Date;
      createdAt?: Date;
    }) => db.evidenceRecord.create({
      data: {
        projectId: input.projectId ?? project.id,
        siteId: input.siteId,
        kind: input.kind ?? "serp_snapshot",
        observedAt: input.observedAt ?? observedAt,
        createdAt: input.createdAt ?? beforeCutoff,
        producer: "dataforseo",
        rawResponseId: input.rawResponseId ?? null,
        dimensions: input.dimensions,
        metrics: {},
        observationHash: `${suffix}:${key}`,
      },
      select: { id: true },
    });
    const serpPayload = (query: string) => ({
      query,
      peopleAlsoAsk: [{ question: "How do I protect the fixture roof?", url: "https://example.invalid/roof-guide" }],
      aiOverviews: [{
        text: "Embedded overview answer for the fixture query.",
        citations: ["https://example.invalid/embedded-source", "https://docs.example.invalid/embedded"],
      }],
    });

    const embeddedRawId = await createRaw("embedded", { payload: serpPayload("fixture roof query") });
    const embeddedId = await createEvidence("embedded", {
      siteId: site.id,
      rawResponseId: embeddedRawId,
      dimensions: { query: "fixture roof query", locale, device: "desktop" },
    });
    const dedicatedRawId = await createRaw("dedicated", {
      product: "ai_visibility",
      endpoint: "serp/google/organic/live/advanced",
      payload: {
        provider: "google_ai_overview",
        state: "succeeded",
        question: "What protects a fixture roof?",
        searchedKeyword: "fixture roof protection",
        answerText: "Dedicated overview answer for the fixture question.",
        citations: ["https://example.invalid/dedicated-source", "https://manual.example.invalid/roof"],
        device: "mobile",
        locale: { languageCode: "en", locationCode: 2840 },
      },
    });
    const dedicatedId = await createEvidence("dedicated", {
      siteId: site.id,
      kind: "ai_visibility_observation",
      rawResponseId: dedicatedRawId,
      dimensions: {
        question: "What protects a fixture roof?",
        searchedKeyword: "fixture roof protection",
        surface: "google_ai_overview",
        locale,
        device: "mobile",
      },
    });

    // This predecessor is superseded after the cutoff and was therefore current
    // at the requested point in time; its answer must remain visible.
    const supersededAfterRawId = await createRaw("superseded-after-cutoff", {
      payload: serpPayload("historical fixture query"),
    });
    const supersededAfter = await createEvidence("superseded-after-cutoff", {
      siteId: site.id,
      rawResponseId: supersededAfterRawId,
      dimensions: { query: "historical fixture query", locale, device: "desktop" },
    });
    const successor = await createEvidence("successor-after-cutoff", {
      siteId: site.id,
      dimensions: { query: "fixture successor", locale, device: "desktop" },
      createdAt: afterCutoff,
      observedAt: afterCutoff,
    });
    await db.evidenceRecord.update({ where: { id: supersededAfter.id }, data: { supersededById: successor.id } });

    const supersededBeforeRawId = await createRaw("superseded-before-cutoff", {
      payload: serpPayload("superseded fixture query"),
    });
    const supersededBefore = await createEvidence("superseded-before-cutoff", {
      siteId: site.id,
      rawResponseId: supersededBeforeRawId,
      dimensions: { query: "superseded fixture query", locale, device: "desktop" },
    });
    const earlierSuccessor = await createEvidence("successor-before-cutoff", {
      siteId: site.id,
      dimensions: { query: "replacement fixture query", locale, device: "desktop" },
      createdAt: beforeCutoff,
    });
    await db.evidenceRecord.update({ where: { id: supersededBefore.id }, data: { supersededById: earlierSuccessor.id } });

    const siblingRawId = await createRaw("sibling-site", { payload: serpPayload("sibling fixture query") });
    const siblingId = await createEvidence("sibling-site", {
      siteId: siblingSite.id,
      rawResponseId: siblingRawId,
      dimensions: { query: "sibling fixture query", locale, device: "desktop" },
    });
    const wrongProjectRawId = await createRaw("wrong-project", { payload: serpPayload("wrong project fixture query") });
    const wrongProjectId = await createEvidence("wrong-project", {
      siteId: otherProjectSite.id,
      projectId: otherProject.id,
      rawResponseId: wrongProjectRawId,
      dimensions: { query: "wrong project fixture query", locale, device: "desktop" },
    });
    const lateEvidenceRawId = await createRaw("late-evidence", { payload: serpPayload("late evidence fixture query") });
    const lateEvidenceId = await createEvidence("late-evidence", {
      siteId: site.id,
      rawResponseId: lateEvidenceRawId,
      dimensions: { query: "late evidence fixture query", locale, device: "desktop" },
      createdAt: afterCutoff,
    });
    const lateRawId = await createRaw("late-raw-response", {
      payload: serpPayload("late raw fixture query"),
      createdAt: afterCutoff,
      deliveredAt: afterCutoff,
    });
    const lateRawEvidenceId = await createEvidence("late-raw-response", {
      siteId: site.id,
      rawResponseId: lateRawId,
      dimensions: { query: "late raw fixture query", locale, device: "desktop" },
    });
    const mismatchRawId = await createRaw("raw-query-mismatch", { payload: serpPayload("different raw query") });
    const mismatchId = await createEvidence("raw-query-mismatch", {
      siteId: site.id,
      rawResponseId: mismatchRawId,
      dimensions: { query: "evidence query mismatch", locale, device: "desktop" },
    });
    const missingRawId = await createEvidence("missing-payload", {
      siteId: site.id,
      dimensions: { query: "missing payload fixture query", locale, device: "desktop" },
    });
    const emptyPayloadRawId = await createRaw("empty-payload", { payload: {} });
    const emptyPayloadId = await createEvidence("empty-payload", {
      siteId: site.id,
      rawResponseId: emptyPayloadRawId,
      dimensions: { query: "empty payload fixture query", locale, device: "desktop" },
    });
    const failedRawId = await createRaw("failed-payload", {
      payload: serpPayload("failed fixture query"),
      status: "failed",
    });
    const failedId = await createEvidence("failed-payload", {
      siteId: site.id,
      rawResponseId: failedRawId,
      dimensions: { query: "failed fixture query", locale, device: "desktop" },
    });

    const result = await readPlanSearchObservations(db, { siteId: site.id, projectId: project.id, cutoff });
    expect(result.items).toEqual(expect.arrayContaining([
      {
        evidenceId: embeddedId.id,
        rawResponseId: embeddedRawId,
        observedAt: observedAt.toISOString(),
        locale,
        device: "desktop",
        query: "fixture roof query",
        surface: "people_also_ask",
        question: "How do I protect the fixture roof?",
        url: "https://example.invalid/roof-guide",
      },
      {
        evidenceId: embeddedId.id,
        rawResponseId: embeddedRawId,
        observedAt: observedAt.toISOString(),
        locale,
        device: "desktop",
        query: "fixture roof query",
        surface: "google_ai_overview",
        searchedKeyword: "fixture roof query",
        answer: "Embedded overview answer for the fixture query.",
        citations: ["https://example.invalid/embedded-source", "https://docs.example.invalid/embedded"],
      },
      {
        evidenceId: dedicatedId.id,
        rawResponseId: dedicatedRawId,
        observedAt: observedAt.toISOString(),
        locale,
        device: "mobile",
        query: "What protects a fixture roof?",
        surface: "google_ai_overview",
        searchedKeyword: "fixture roof protection",
        answer: "Dedicated overview answer for the fixture question.",
        citations: ["https://example.invalid/dedicated-source", "https://manual.example.invalid/roof"],
      },
      expect.objectContaining({
        evidenceId: supersededAfter.id,
        rawResponseId: supersededAfterRawId,
        query: "historical fixture query",
        surface: "people_also_ask",
      }),
    ]));
    const returnedEvidenceIds = result.items.map((item) => item.evidenceId);
    for (const excludedId of [
      siblingId.id, wrongProjectId.id, lateEvidenceId.id, lateRawEvidenceId.id,
      mismatchId.id, missingRawId.id, emptyPayloadId.id, failedId.id, supersededBefore.id,
    ]) {
      expect(returnedEvidenceIds).not.toContain(excludedId);
    }
    expect(result.coverage.unavailable).toBe(false);
    expect(result.coverage.excludedRows).toBe(6);
  });
});
