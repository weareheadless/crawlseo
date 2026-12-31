import { afterEach, describe, expect, it, vi } from "vitest";

const writeBusinessKnowledge = vi.fn(async (...args: unknown[]) => {
  const input = args[0] as { changes: Record<string, unknown> };
  return {
    revision: 2,
    state: "working",
    documentId: "business-p1",
    changes: input.changes,
  };
});

vi.mock("@/lib/projects/business-knowledge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/projects/business-knowledge")>();
  return { ...actual, writeBusinessKnowledge: (...args: unknown[]) => writeBusinessKnowledge(...args) };
});

import { proposeKnowledgeFromResearch } from "@/lib/research/knowledge-proposal";

/**
 * Research may propose business facts, but it never outranks a person and never
 * writes a fact the owner cannot trace to a source.
 */

const finding = {
  id: "f1",
  type: "CONCERN",
  theme: "Entretien",
  summary: "Les clients demandent comment entretenir une lampe en grès.",
  demandQueries: ["entretien lampe gres"],
  evidenceSourceIds: ["src-1"],
};

function db(options: {
  fields?: unknown;
  acceptedRevision?: number | null;
  acceptedFields?: unknown;
  missingWorking?: boolean;
  missingAccepted?: boolean;
  sources?: Array<{ id: string; url: string }>;
} = {}) {
  const documentId = "doc-p1";
  const revisionRows = new Map<string, unknown>();
  if (!options.missingWorking) revisionRows.set(`${documentId}:3`, options.fields !== undefined ? options.fields : {});
  if (options.acceptedRevision != null && !options.missingAccepted) {
    revisionRows.set(`${documentId}:${options.acceptedRevision}`,
      options.acceptedFields !== undefined ? options.acceptedFields : {});
  }
  return {
    site: { findFirst: vi.fn(async () => ({ id: "s1", domain: "example.com" })) },
    researchFinding: { findMany: vi.fn(async () => [{ ...finding, mapsPoints: ["sensitive map location"] }]) },
    researchSource: { findMany: vi.fn(async () => options.sources ?? [{ id: "src-1", url: "https://forum.example/thread" }]) },
    businessKnowledgeDocument: {
      findUnique: vi.fn(async () => options.fields === undefined && options.acceptedRevision === undefined && !options.missingWorking ? null : {
        id: documentId,
        logicalId: "business-p1",
        revision: 3,
        acceptedRevision: options.acceptedRevision ?? null,
      }),
    },
    project: { findUniqueOrThrow: vi.fn(async () => ({ workspaceId: "w1" })) },
    businessKnowledgeRevision: {
      findUnique: vi.fn(async (args: { where: { documentId_revision: { documentId: string; revision: number } } }) => {
        const { documentId: id, revision } = args.where.documentId_revision;
        const fields = revisionRows.get(`${id}:${revision}`);
        return fields === undefined ? null : { fields };
      }),
    },
  };
}

function completion(updates: unknown[]) {
  return new Response(JSON.stringify({
    choices: [{ message: { content: JSON.stringify({ updates }) } }],
  }), { status: 200, headers: { "Content-Type": "application/json" } });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  writeBusinessKnowledge.mockClear();
});

function configured() {
  vi.stubEnv("CONTENT_LLM_API_KEY", "test-key");
  vi.stubEnv("CONTENT_LLM_BASE_URL", "https://llm.test/v1");
  vi.stubEnv("CONTENT_LLM_MODEL", "test-model");
}

describe("research knowledge proposal", () => {
  it("writes an advised, source-attributed fact and leaves a confirmed one alone", async () => {
    configured();
    const fetchMock = vi.fn().mockResolvedValue(completion([
      { field: "concerns", value: ["entretien du grès"], finding_indexes: [0] },
      { field: "services", value: ["Lampes artisanales"], finding_indexes: [0] },
    ]));
    vi.stubGlobal("fetch", fetchMock);

    const mockDb = {
      ...db({
        fields: {
          services: { value: ["Lampes artisanales"], provenance: { kind: "owner_input", status: "owner_confirmed" }, publicationUse: "approved" },
        },
      }),
      researchRun: { findUnique: vi.fn(async () => ({ id: "run-1" })) },
    };
    const dispatch = { runId: "run-1", projectId: "p1", siteId: "s1" };
    const result = await proposeKnowledgeFromResearch(
      mockDb as never,
      { projectId: "p1", siteId: "s1", runId: "run-1", dispatch }
    );

    expect(result.proposed).toEqual(["concerns"]);
    expect(result.skippedConfirmed).toEqual(["services"]);
    expect(result.revision).toBe(2);

    const written = writeBusinessKnowledge.mock.calls[0][0] as { changes: Record<string, { value: unknown; provenance: { kind: string; status: string; evidenceUri: string }; publicationUse: string }> };
    expect(written.changes.concerns.provenance).toMatchObject({
      kind: "research_observation",
      status: "advised",
      evidenceUri: "https://forum.example/thread",
    });
    expect(written.changes.concerns.publicationUse).toBe("internal_only");
    expect(written.changes.services).toBeUndefined();
    expect(writeBusinessKnowledge.mock.calls[0][3]).toEqual({
      client: expect.any(Object),
      siteId: "s1",
      domain: "example.com",
      dispatch,
    });
    expect(mockDb.researchFinding.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        runId: "run-1",
        run: expect.objectContaining({ projectId: "p1", siteId: "s1" }),
      }),
    }));
    expect(mockDb.researchSource.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        runId: "run-1",
        run: expect.objectContaining({ projectId: "p1", siteId: "s1" }),
      }),
    }));
    expect(String(fetchMock.mock.calls[0]?.[1]?.body)).not.toContain("mapsPoints");
  });

  it("checks dispatch ownership before any proposal inference", async () => {
    configured();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const mockDb = {
      ...db(),
      researchRun: { findUnique: vi.fn(async () => null) },
    };
    const dispatch = { runId: "run-1", projectId: "p1", siteId: "s1" };
    await expect(proposeKnowledgeFromResearch(mockDb as never, {
      projectId: "p1", siteId: "s1", runId: "run-1", dispatch,
    })).rejects.toThrow("RESEARCH_RUN_DISPATCH_LOST");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockDb.site.findFirst).not.toHaveBeenCalled();
  });

  it("rechecks dispatch immediately before proposal inference", async () => {
    configured();
    const fetchMock = vi.fn().mockResolvedValue(completion([]));
    vi.stubGlobal("fetch", fetchMock);
    const findUnique = vi.fn(async () => ({ id: "run-1" }));
    const mockDb = { ...db(), researchRun: { findUnique } };

    await proposeKnowledgeFromResearch(mockDb as never, {
      projectId: "p1", siteId: "s1", runId: "run-1",
      dispatch: { runId: "run-1", projectId: "p1", siteId: "s1" },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(findUnique).toHaveBeenCalledTimes(2);
  });

  it("propagates dispatch loss immediately before proposal inference", async () => {
    configured();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const findUnique = vi.fn()
      .mockResolvedValueOnce({ id: "run-1" })
      .mockResolvedValueOnce(null);
    const mockDb = { ...db(), researchRun: { findUnique } };

    await expect(proposeKnowledgeFromResearch(mockDb as never, {
      projectId: "p1", siteId: "s1", runId: "run-1",
      dispatch: { runId: "run-1", projectId: "p1", siteId: "s1" },
    })).rejects.toThrow("RESEARCH_RUN_DISPATCH_LOST");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a dispatch for a different run before checking authority", async () => {
    const mockDb = {
      ...db(),
      researchRun: { findUnique: vi.fn() },
    };
    await expect(proposeKnowledgeFromResearch(mockDb as never, {
      projectId: "p1",
      siteId: "s1",
      runId: "run-1",
      dispatch: { runId: "run-other", projectId: "p1", siteId: "s1" },
    })).rejects.toThrow("RESEARCH_RUN_DISPATCH_MISMATCH");
    expect(mockDb.researchRun.findUnique).not.toHaveBeenCalled();
  });

  it("writes nothing when the proposal repeats the stored value", async () => {
    configured();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(completion([
      { field: "concerns", value: ["entretien du grès"], finding_indexes: [0] },
    ])));

    const result = await proposeKnowledgeFromResearch(
      db({
        fields: {
          concerns: { value: ["entretien du grès"], provenance: { kind: "ai_observation", status: "assumed" }, publicationUse: "internal_only" },
        },
      }) as never,
      { projectId: "p1", siteId: "s1", runId: "run-1" }
    );

    expect(result.unchanged).toEqual(["concerns"]);
    expect(result.revision).toBeNull();
    expect(writeBusinessKnowledge).not.toHaveBeenCalled();
  });

  it("reads exact working and pinned accepted revisions before inference", async () => {
    configured();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(completion([
      { field: "concerns", value: ["new concern"], finding_indexes: [0] },
    ])));
    const mockDb = db({
      fields: {
        concerns: { value: ["working concern"], provenance: { kind: "ai_observation", status: "assumed" } },
      },
      acceptedRevision: 2,
      acceptedFields: {
        services: { value: ["Owner-confirmed service"], provenance: { kind: "owner_input", status: "owner_confirmed" } },
      },
    });

    const result = await proposeKnowledgeFromResearch(mockDb as never, {
      projectId: "p1", siteId: "s1", runId: "run-1",
    });

    expect(result.proposed).toEqual(["concerns"]);
    expect(mockDb.businessKnowledgeRevision.findUnique).toHaveBeenNthCalledWith(1, {
      where: { documentId_revision: { documentId: "doc-p1", revision: 3 } },
      select: { fields: true },
    });
    expect(mockDb.businessKnowledgeRevision.findUnique).toHaveBeenNthCalledWith(2, {
      where: { documentId_revision: { documentId: "doc-p1", revision: 2 } },
      select: { fields: true },
    });
    const modelBody = String(vi.mocked(fetch).mock.calls[0]?.[1]?.body);
    expect(modelBody).toContain("working concern");
    expect(modelBody).not.toContain("Owner-confirmed service");
  });

  it("fails closed before inference when a required revision is missing or malformed", async () => {
    configured();
    const fetchMock = vi.fn().mockResolvedValue(completion([
      { field: "concerns", value: ["should not run"], finding_indexes: [0] },
    ]));
    vi.stubGlobal("fetch", fetchMock);

    for (const [index, fixture] of [
      db({ missingWorking: true }),
      db({ fields: null }),
      db({ fields: {}, acceptedRevision: 2, missingAccepted: true }),
      db({ fields: {}, acceptedRevision: 2, acceptedFields: null }),
    ].entries()) {
      const result = await proposeKnowledgeFromResearch(fixture as never, {
        projectId: "p1", siteId: "s1", runId: "run-1",
      });
      expect(result.note, `fixture ${index}`).toEqual(expect.stringMatching(/revision is missing or malformed/));
      expect(result.proposed).toEqual([]);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(writeBusinessKnowledge).not.toHaveBeenCalled();
  });

  it("sends the shared field meanings to the proposal model", async () => {
    configured();
    const bodies: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ""));
      return completion([]);
    }));

    await proposeKnowledgeFromResearch(db() as never, { projectId: "p1", siteId: "s1", runId: "run-1" });

    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("Why a customer buys, in their own words");
    expect(bodies[0]).toContain("not search queries or keywords");
    expect(bodies[0]).toContain("not analyst notes or research observations");
  });

  it("drops proposal values that are obviously search queries or analyst notes", async () => {
    configured();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(completion([
      {
        field: "audienceMotivations",
        value: ["entretien lampe gres", "They want a lamp that lasts for years"],
        finding_indexes: [0],
      },
      { field: "concerns", value: ["Finding: clients ask how to clean stoneware"], finding_indexes: [0] },
    ])));

    const result = await proposeKnowledgeFromResearch(db() as never, { projectId: "p1", siteId: "s1", runId: "run-1" });

    expect(result.proposed).toEqual(["audienceMotivations"]);
    expect(result.rejected).toEqual([
      expect.objectContaining({ field: "concerns", reason: expect.stringMatching(/search query or an analyst note/) }),
    ]);
    const written = writeBusinessKnowledge.mock.calls[0][0] as { changes: Record<string, { value: unknown }> };
    expect(written.changes.audienceMotivations.value).toEqual(["They want a lamp that lasts for years"]);
  });

  it("refuses a proposal it cannot attribute to a source", async () => {
    configured();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(completion([
      { field: "concerns", value: ["entretien du grès"], finding_indexes: [0] },
    ])));

    const result = await proposeKnowledgeFromResearch(db({ sources: [] }) as never, {
      projectId: "p1", siteId: "s1", runId: "run-1",
    });

    expect(result.rejected).toEqual([{ field: "concerns", reason: "no source URL could be attributed" }]);
    expect(writeBusinessKnowledge).not.toHaveBeenCalled();
  });

  it("rejects malformed value shapes and invalid indexes while keeping independent updates", async () => {
    configured();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(completion([
      { field: "businessName", value: ["not a scalar"], finding_indexes: [0] },
      { field: "services", value: ["valid", 42], finding_indexes: [0] },
      { field: "concerns", value: ["invalid mixed indexes"], finding_indexes: [0, 8] },
      { field: "location", value: "A valid location", finding_indexes: [0] },
    ])));

    const result = await proposeKnowledgeFromResearch(db() as never, {
      projectId: "p1", siteId: "s1", runId: "run-1",
    });

    expect(result.proposed).toEqual(["location"]);
    expect(result.rejected).toEqual([
      { field: "businessName", reason: "value must be a non-empty string" },
      { field: "services", reason: "value must be a non-empty list of strings" },
      { field: "concerns", reason: "finding indexes must be a non-empty list of valid finding indexes" },
    ]);
    const written = writeBusinessKnowledge.mock.calls[0][0] as { changes: Record<string, unknown> };
    expect(Object.keys(written.changes)).toEqual(["location"]);
  });
});
