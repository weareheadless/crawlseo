import { afterEach, describe, expect, it, vi } from "vitest";

import { retrievePage } from "@/lib/recommendation/packet";
import { assessFinding } from "@/lib/recommendation/run";
import { reassessProjectRecommendations } from "@/lib/recommendation/reassess";
import { bridgeFindingsToEvidence } from "@/lib/research/finding-evidence";
import { ResearchDispatchError } from "@/lib/research/dispatch-authority";
import { ChatDispatchError } from "@/lib/ai/dispatch-error";

const at = new Date("2026-11-04T00:00:00.000Z");
const finding = {
  id: "f1",
  runId: "r1",
  type: "CONCERN",
  theme: "service cost",
  summary: "What does the service cost?",
  premise: "The service cost is not explained.",
  observedAt: at,
  sourceIds: ["source-1"],
  dedupKey: "O13:service-cost",
  dimensions: { findingId: "f1", painPoint: "true" },
};
const dispatch = { runId: "r1", projectId: "p1", siteId: "s1" };

afterEach(() => vi.unstubAllGlobals());

describe("recommendation dispatch scope", () => {
  it("rejects an assessment dispatch for a different project or site before inference", async () => {
    const assessor = vi.fn();
    const db = { site: { findUnique: vi.fn() } };

    await expect(assessFinding(db as never, {
      projectId: "p1",
      siteId: "s1",
      finding,
      dispatch: { ...dispatch, siteId: "other-site" },
      assessor: assessor as never,
    } as never)).rejects.toThrow();

    expect(assessor).not.toHaveBeenCalled();
    expect(db.site.findUnique).not.toHaveBeenCalled();
  });

  it("rejects a reassessment dispatch outside the requested project/site", async () => {
    const db = { evidenceRecord: { findMany: vi.fn() } };
    await expect(reassessProjectRecommendations(db as never, {
      projectId: "p1",
      siteId: "s1",
      dispatch: { ...dispatch, projectId: "other-project" },
    } as never)).rejects.toThrow();
    expect(db.evidenceRecord.findMany).not.toHaveBeenCalled();
  });

  it("propagates typed dispatch loss from reassessment before reading candidates", async () => {
    const db = {
      researchRun: { findUnique: vi.fn(async () => null) },
      evidenceRecord: { findMany: vi.fn() },
    };
    await expect(reassessProjectRecommendations(db as never, {
      projectId: "p1",
      siteId: "s1",
      dispatch,
    } as never)).rejects.toBeInstanceOf(ResearchDispatchError);
    expect(db.evidenceRecord.findMany).not.toHaveBeenCalled();
  });

  it("rejects an evidence bridge dispatch outside the requested run scope", async () => {
    const db = { researchRun: { findUnique: vi.fn() } };
    await expect(bridgeFindingsToEvidence(db as never, {
      projectId: "p1",
      siteId: "s1",
      runId: "r1",
      dispatch: { ...dispatch, runId: "other-run" },
    } as never)).rejects.toThrow();
    expect(db.researchRun.findUnique).not.toHaveBeenCalled();
  });

  it("keeps evidence writes inside the dispatch-locked transaction", async () => {
    const writeClient = {
      researchRun: { findUnique: vi.fn(async () => ({ id: "r1" })) },
      $queryRaw: vi.fn(async () => []),
      evidenceRecord: {
        findUnique: vi.fn(async () => null),
        upsert: vi.fn(async () => ({ id: "ev-1" })),
      },
    };
    const db = {
      researchRun: {
        findUnique: vi.fn(async () => ({
          id: "r1",
          projectId: "p1",
          siteId: "s1",
          providerLanguageCode: "en",
          providerLocationCode: 2826,
        })),
      },
      researchFinding: {
        findMany: vi.fn(async () => [{
          id: "f-context",
          runId: "r1",
          type: "GENERAL",
          theme: "market context",
          summary: "Context only.",
          confidence: 50,
          sentiment: null,
          urgency: null,
          evidenceSourceIds: [],
          createdAt: at,
        }]),
      },
      researchSource: { findMany: vi.fn(async () => []) },
      evidenceRecord: { findUnique: vi.fn(), upsert: vi.fn() },
      $transaction: vi.fn(async (work: (tx: unknown) => unknown) => work(writeClient)),
    };

    const result = await bridgeFindingsToEvidence(db as never, {
      projectId: "p1",
      siteId: "s1",
      runId: "r1",
      dispatch,
      market: "United Kingdom",
      language: "en",
    });

    expect(result.stored).toBe(1);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(writeClient.$queryRaw).toHaveBeenCalledTimes(1);
    expect(writeClient.evidenceRecord.upsert).toHaveBeenCalledTimes(1);
    expect(db.evidenceRecord.upsert).not.toHaveBeenCalled();
  });

  it("does not write evidence when dispatch validation fails inside the transaction", async () => {
    const writeClient = {
      researchRun: { findUnique: vi.fn(async () => null) },
      $queryRaw: vi.fn(async () => []),
      evidenceRecord: {
        findUnique: vi.fn(async () => null),
        upsert: vi.fn(async () => ({ id: "should-not-write" })),
      },
    };
    const db = {
      researchRun: {
        findUnique: vi.fn(async () => ({
          id: "r1",
          projectId: "p1",
          siteId: "s1",
          providerLanguageCode: "en",
          providerLocationCode: 2826,
        })),
      },
      researchFinding: {
        findMany: vi.fn(async () => [{
          id: "f-context",
          runId: "r1",
          type: "GENERAL",
          theme: "market context",
          summary: "Context only.",
          confidence: 50,
          sentiment: null,
          urgency: null,
          evidenceSourceIds: [],
          createdAt: at,
        }]),
      },
      researchSource: { findMany: vi.fn(async () => []) },
      evidenceRecord: { findUnique: vi.fn(), upsert: vi.fn() },
      $transaction: vi.fn(async (work: (tx: unknown) => unknown) => work(writeClient)),
    };

    await expect(bridgeFindingsToEvidence(db as never, {
      projectId: "p1",
      siteId: "s1",
      runId: "r1",
      dispatch,
      market: "United Kingdom",
      language: "en",
    })).rejects.toThrow();

    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(writeClient.evidenceRecord.upsert).not.toHaveBeenCalled();
  });
});

describe("recommendation dispatch loss", () => {
  it("does not persist a decision when the lease is lost during inference", async () => {
    let inferenceFinished = false;
    const assessor = vi.fn(async () => {
      inferenceFinished = true;
      return { kind: "failure" as const, attempts: 1, errors: ["fixture failure"], raw: null };
    });
    const db = {
      researchRun: {
        findUnique: vi.fn(async () => inferenceFinished ? null : ({ id: "r1" })),
      },
      site: { findUnique: vi.fn(async () => ({ id: "s1", projectId: "p1", domain: "site.test" })) },
      researchFinding: { findUnique: vi.fn(async () => ({ type: finding.type })) },
      siteProfile: { findUnique: vi.fn(async () => null) },
      businessKnowledgeDocument: { findUnique: vi.fn(async () => null) },
      businessKnowledgeRevision: { findFirst: vi.fn(async () => null) },
      crawl: { findFirst: vi.fn(async () => ({ id: "c1", pagesFound: 1, maxPages: 20, finishedAt: at })) },
      auditPage: { findMany: vi.fn(async () => [{
        url: "https://site.test/service",
        title: "Service",
        contentText: "A service with individually quoted scope and pricing.",
        contentHash: "h1",
        statusCode: 200,
        indexable: true,
      }]) },
      researchSource: { findMany: vi.fn(async () => []) },
      evidenceRecord: {
        findMany: vi.fn(async () => []),
        upsert: vi.fn(async () => ({ id: "e1" })),
        update: vi.fn(),
      },
      opportunity: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []), update: vi.fn(), updateMany: vi.fn() },
      evidenceEdge: { findMany: vi.fn(async () => []) },
      rawProviderResponse: { findUnique: vi.fn(async () => null), create: vi.fn() },
    };

    await expect(assessFinding(db as never, {
      projectId: "p1",
      siteId: "s1",
      finding,
      dispatch,
      assessor: assessor as never,
    } as never)).rejects.toThrow();

    expect(assessor).toHaveBeenCalled();
    expect(db.evidenceRecord.upsert).not.toHaveBeenCalled();
    expect(db.rawProviderResponse.create).not.toHaveBeenCalled();
    expect(db.opportunity.update).not.toHaveBeenCalled();
  });
});

describe("async dispatch guard on page retrieval", () => {
  it("stops before dispatching a redirect hop when the guard refuses", async () => {
    const transport = vi.fn(async () => new Response(null, {
      status: 302,
      headers: { location: "/next" },
    }));
    const beforeHop = vi.fn(async (url: string) => {
      if (url.endsWith("/next")) throw new ResearchDispatchError();
    });

    await expect(retrievePage("https://site.test/start", "site.test", {
      beforeHop,
      resolve: async () => "93.184.216.34",
      transport,
    })).rejects.toBeInstanceOf(ResearchDispatchError);

    expect(transport).toHaveBeenCalledTimes(1);
    expect(beforeHop).toHaveBeenCalledTimes(2);
  });

  it("stops before a client-side render when the async guard refuses", async () => {
    const render = vi.fn(async () => ({
      html: "<html><body>rendered page content with enough words to pass.</body></html>",
      text: "rendered page content with enough words to pass.",
      title: "Rendered",
      bytes: 80,
      truncated: false,
    }));
    const beforeHop = vi.fn(async () => {
      if (beforeHop.mock.calls.length === 2) {
        throw new ChatDispatchError(new ResearchDispatchError());
      }
    });
    const transport = vi.fn(async () => new Response(
      "<html><body><div id=\"root\"></div><script>bundle.js</script></body></html>",
      { status: 200, headers: { "content-type": "text/html" } },
    ));

    await expect(retrievePage("https://site.test/shell", "site.test", {
      beforeHop,
      resolve: async () => "93.184.216.34",
      transport,
      render,
    })).rejects.toBeInstanceOf(ResearchDispatchError);

    expect(transport).toHaveBeenCalledTimes(1);
    expect(render).not.toHaveBeenCalled();
    expect(beforeHop).toHaveBeenCalledTimes(2);
  });
});
