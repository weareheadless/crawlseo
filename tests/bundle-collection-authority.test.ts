import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  claimConnectorBudget: vi.fn(),
  reserveProjectConnectorBudget: vi.fn(),
  projectConnectorBudget: vi.fn(),
  settleConnectorBudget: vi.fn(),
  executeRelated: vi.fn(),
  executeSuggestions: vi.fn(),
  executeOverview: vi.fn(),
  executeSerp: vi.fn(),
  evaluateOverview: vi.fn(),
  storeEvidenceRecord: vi.fn(),
}));

vi.mock("@/lib/connectors/service", () => ({
  claimConnectorBudget: mocks.claimConnectorBudget,
  projectConnectorBudget: mocks.projectConnectorBudget,
  reserveProjectConnectorBudget: mocks.reserveProjectConnectorBudget,
  settleConnectorBudget: mocks.settleConnectorBudget,
  ConnectorError: class ConnectorError extends Error {},
}));
vi.mock("@/lib/dataforseo/client", () => ({
  executeDataForSeoKeywordOverview: mocks.executeOverview,
  executeDataForSeoKeywordSuggestions: mocks.executeSuggestions,
  executeDataForSeoRelatedKeywords: mocks.executeRelated,
  executeDataForSeoOrganicSerp: mocks.executeSerp,
  performDataForSeoOperation: vi.fn(),
  REFERRING_DOMAINS_LIMIT: 10,
}));
vi.mock("@/lib/aeo/google-ai-overview", () => ({
  evaluateGoogleAiOverviewQuestion: mocks.evaluateOverview,
}));
vi.mock("@/lib/funnel/evidence", () => ({
  storeEvidenceRecord: mocks.storeEvidenceRecord,
}));

import { collectKeywordDiscovery, collectKeywordMetrics, withResearchBudget } from "@/lib/dataforseo/collection";
import { collectGoogleAiOverviews } from "@/lib/dataforseo/google-ai-overview-collection";
import { requireBundlePurchase } from "@/lib/research/bundle-authority";

const bundle = (beforeDispatch: (estimate: number) => Promise<void> = vi.fn(async () => {}), recordCharge = vi.fn(), expectedMicros = 7000) => ({
  siteId: "site-1",
  runId: "run-1",
  expectedMicros,
  beforeDispatch,
  recordCharge,
});

describe("bundle collection authority", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.projectConnectorBudget.mockResolvedValue({
      configured: true,
      allowanceMicros: "1000000",
      currency: "USD",
      period: "2026-12",
      policyRevision: 1,
      maxOperationMicros: "50000",
    });
    mocks.claimConnectorBudget.mockImplementation(async (_principal, input) => ({
      reservation: { id: `reservation-${input.operation}` },
      created: true,
    }));
    mocks.settleConnectorBudget.mockResolvedValue(undefined);
    mocks.reserveProjectConnectorBudget.mockResolvedValue({ id: "project-reservation", status: "RESERVED" });
    mocks.executeRelated.mockResolvedValue({ providerTaskId: "task-1", costMicros: 123, result: [] });
  });

  it("claims each discovery source and stops before dispatch when the next authority check fails", async () => {
    const beforeDispatch = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("bundle authority lost"));
    const recordCharge = vi.fn();
    const db = { rawProviderResponse: { create: vi.fn().mockResolvedValue({ id: "raw-1" }) } } as never;

    await expect(collectKeywordDiscovery(db, {
      projectId: "project-1",
      siteId: "site-1",
      queries: ["full query one", "full query two"],
      languageCode: "en",
      locationCode: 2840,
      bundle: bundle(beforeDispatch, recordCharge, 12000),
    })).rejects.toThrow("bundle authority lost");

    expect(mocks.executeRelated).toHaveBeenCalledOnce();
    expect(mocks.executeSuggestions).not.toHaveBeenCalled();
    expect(mocks.claimConnectorBudget).toHaveBeenCalledTimes(2);
    expect(mocks.claimConnectorBudget.mock.calls[0][1].detail).toMatchObject({
      queries: ["full query one", "full query two"],
      siteId: "site-1",
      runId: "run-1",
    });
    expect(mocks.claimConnectorBudget.mock.calls[0][1].amountMicros).toBe("12000");
    expect(beforeDispatch).toHaveBeenNthCalledWith(1, 12000);
    expect(mocks.settleConnectorBudget).toHaveBeenNthCalledWith(1, expect.anything(), "reservation-dataforseo:keyword_related", {
      status: "settled",
      actualCostMicros: "123",
    });
    expect(mocks.settleConnectorBudget).toHaveBeenNthCalledWith(2, expect.anything(), "reservation-dataforseo:keyword_suggestions", { status: "released" });
    expect(recordCharge).toHaveBeenCalledOnce();
    expect(recordCharge).toHaveBeenCalledWith(123, false);
  });

  it("releases the new reservation without dispatch when scheduled approval has no live purchase callback", async () => {
    const db = {
      researchRun: { findFirst: vi.fn().mockResolvedValue({ id: "run-1" }) },
      rawProviderResponse: { create: vi.fn().mockResolvedValue({ id: "raw-1" }) },
    } as never;
    const recordCharge = vi.fn();
    const scheduled = {
      projectId: "project-1", siteId: "site-1", domain: "site.test", month: "2026-12",
      runId: "run-1", attemptToken: "attempt-1", approval: "scheduled:site-cycle:2026-12",
    };

    await expect(collectKeywordDiscovery(db, {
      projectId: "project-1", siteId: "site-1", queries: ["seed query"],
      languageCode: "en", locationCode: 2840,
      bundle: bundle(async () => requireBundlePurchase(db, scheduled), recordCharge, 12000),
    })).rejects.toThrow("Scheduled purchase authority changed before dispatch");

    expect(mocks.claimConnectorBudget).toHaveBeenCalledOnce();
    expect(mocks.executeRelated).not.toHaveBeenCalled();
    expect(mocks.executeSuggestions).not.toHaveBeenCalled();
    expect(recordCharge).not.toHaveBeenCalled();
    expect(mocks.settleConnectorBudget).toHaveBeenCalledExactlyOnceWith(
      expect.anything(), "reservation-dataforseo:keyword_related", { status: "released" },
    );
  });

  it("keeps the first actual charge and releases only the next reservation after scheduled authority is revoked", async () => {
    const db = {
      researchRun: { findFirst: vi.fn().mockResolvedValue({ id: "run-1" }) },
      rawProviderResponse: { create: vi.fn().mockResolvedValue({ id: "raw-1" }) },
    } as never;
    const recordCharge = vi.fn();
    const checkScheduledPurchase = vi.fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const scheduled = {
      projectId: "project-1", siteId: "site-1", domain: "site.test", month: "2026-12",
      runId: "run-1", attemptToken: "attempt-1", approval: "scheduled:site-cycle:2026-12",
    };
    const beforeDispatch = async () => requireBundlePurchase(db, { ...scheduled, checkScheduledPurchase });

    await expect(collectKeywordDiscovery(db, {
      projectId: "project-1", siteId: "site-1", queries: ["seed query"],
      languageCode: "en", locationCode: 2840,
      bundle: bundle(beforeDispatch, recordCharge, 12000),
    })).rejects.toThrow("Scheduled purchase authority changed before dispatch");

    expect(checkScheduledPurchase).toHaveBeenCalledTimes(2);
    expect(mocks.executeRelated).toHaveBeenCalledOnce();
    expect(mocks.executeSuggestions).not.toHaveBeenCalled();
    expect(recordCharge).toHaveBeenCalledOnce();
    expect(recordCharge).toHaveBeenCalledWith(123, false);
    expect(mocks.claimConnectorBudget).toHaveBeenCalledTimes(2);
    expect(mocks.settleConnectorBudget).toHaveBeenNthCalledWith(
      1, expect.anything(), "reservation-dataforseo:keyword_related",
      { status: "settled", actualCostMicros: "123" },
    );
    expect(mocks.settleConnectorBudget).toHaveBeenNthCalledWith(
      2, expect.anything(), "reservation-dataforseo:keyword_suggestions", { status: "released" },
    );
  });

  it.each([
    ["keyword_related", "related_keywords/live", "related"],
    ["keyword_suggestions", "keyword_suggestions/live", "suggestions"],
  ] as const)("selects only %s and preserves its reservation, evidence, and charge", async (product, endpoint, provider) => {
    const providerMock = product === "keyword_related" ? mocks.executeRelated : mocks.executeSuggestions;
    const otherProviderMock = product === "keyword_related" ? mocks.executeSuggestions : mocks.executeRelated;
    providerMock.mockResolvedValue({
      providerTaskId: `${provider}-task`,
      costMicros: 321,
      result: [{ keyword: "discovered query", volume: 900 }],
    });
    mocks.storeEvidenceRecord.mockResolvedValue({ id: "evidence-selected" });
    const beforeDispatch = vi.fn(async (_estimate: number) => {});
    const recordCharge = vi.fn();
    const rawCreate = vi.fn().mockResolvedValue({ id: `raw-${provider}` });
    const db = { rawProviderResponse: { create: rawCreate } } as never;

    const result = await collectKeywordDiscovery(db, {
      projectId: "project-1",
      siteId: "site-1",
      queries: ["seed query"],
      languageCode: "en",
      locationCode: 2840,
      discoveryProduct: product,
      bundle: bundle(beforeDispatch, recordCharge, 12000),
    });

    expect(providerMock).toHaveBeenCalledOnce();
    expect(otherProviderMock).not.toHaveBeenCalled();
    expect(mocks.claimConnectorBudget).toHaveBeenCalledOnce();
    expect(mocks.claimConnectorBudget.mock.calls[0][1]).toMatchObject({
      operation: `dataforseo:${product}`,
      amountMicros: "12000",
      detail: { seed: "seed query", locale: "en:2840" },
    });
    expect(beforeDispatch).toHaveBeenCalledOnce();
    expect(beforeDispatch).toHaveBeenCalledWith(12000);
    expect(mocks.settleConnectorBudget).toHaveBeenCalledWith(
      expect.anything(),
      `reservation-dataforseo:${product}`,
      { status: "settled", actualCostMicros: "321" },
    );
    expect(recordCharge).toHaveBeenCalledOnce();
    expect(recordCharge).toHaveBeenCalledWith(321, false);
    expect(rawCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ endpoint, costMicros: BigInt(321) }),
    }));
    expect(mocks.storeEvidenceRecord).toHaveBeenCalledWith(db, expect.objectContaining({
      dimensions: {
        query: "discovered query",
        seed: "seed query",
        locale: "en:2840",
        product,
      },
    }));
    expect(result.evidence[0]?.dimensions).toEqual({
      query: "discovered query",
      seed: "seed query",
      locale: "en:2840",
      product,
    });
    expect(result.spentMicros).toBe(321);
  });

  it("invokes both discovery providers when no product selector is supplied", async () => {
    mocks.executeRelated.mockResolvedValue({ providerTaskId: "related-task", costMicros: 111, result: [] });
    mocks.executeSuggestions.mockResolvedValue({ providerTaskId: "suggestions-task", costMicros: 222, result: [] });
    const db = { rawProviderResponse: { create: vi.fn().mockResolvedValue({ id: "raw" }) } } as never;

    const result = await collectKeywordDiscovery(db, {
      projectId: "project-1",
      siteId: "site-1",
      queries: ["seed query"],
      languageCode: "en",
      locationCode: 2840,
      bundle: bundle(undefined, vi.fn(), 12000),
    });

    expect(mocks.executeRelated).toHaveBeenCalledOnce();
    expect(mocks.executeSuggestions).toHaveBeenCalledOnce();
    expect(mocks.claimConnectorBudget).toHaveBeenCalledTimes(2);
    expect(mocks.claimConnectorBudget.mock.calls.map((call) => call[1].operation)).toEqual([
      "dataforseo:keyword_related",
      "dataforseo:keyword_suggestions",
    ]);
    expect(mocks.claimConnectorBudget.mock.calls.map((call) => call[1].amountMicros)).toEqual(["12000", "12000"]);
    expect(result.spentMicros).toBe(333);
  });

  it("records the estimate and settles uncertain after a provider throws post-dispatch", async () => {
    const recordCharge = vi.fn();
    await expect(withResearchBudget("project-1", {
      operation: "dataforseo:test",
      detail: { queries: ["query"] },
      expectedMicros: 7000,
      bundle: bundle(undefined, recordCharge),
      run: async () => { throw new Error("provider disconnected"); },
      costOf: () => 0,
      costKnown: () => false,
    })).rejects.toThrow("provider disconnected");

    expect(recordCharge).toHaveBeenCalledOnce();
    expect(recordCharge).toHaveBeenCalledWith(7000, true);
    expect(mocks.settleConnectorBudget).toHaveBeenCalledWith(
      expect.anything(),
      "reservation-dataforseo:test",
      { status: "uncertain" },
    );
    expect(recordCharge).toHaveBeenCalledWith(7000, true);
    expect(mocks.claimConnectorBudget.mock.calls[0][1].amountMicros).toBe("7000");
  });

  it("releases a newly-created project reservation when dispatch authority fails", async () => {
    const beforeDispatch = vi.fn().mockRejectedValue(new Error("lease lost"));
    const run = vi.fn(async () => "should not run");
    await expect(withResearchBudget("project-1", {
      operation: "dataforseo:test",
      detail: { query: "query" },
      expectedMicros: 7000,
      beforeDispatch,
      run,
      costOf: () => 100,
    })).rejects.toThrow("lease lost");
    expect(mocks.reserveProjectConnectorBudget).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ operation: "dataforseo:test" }),
      { requireNew: true },
    );
    expect(run).not.toHaveBeenCalled();
    expect(mocks.settleConnectorBudget).toHaveBeenCalledWith(expect.anything(), "project-reservation", {
      status: "released",
      detail: { reason: "before_dispatch_failed" },
    });
  });

  it("keeps a project reservation uncertain after dispatch failure", async () => {
    const run = vi.fn().mockRejectedValue(new Error("provider disconnected"));
    await expect(withResearchBudget("project-1", {
      operation: "dataforseo:test",
      detail: { query: "query" },
      expectedMicros: 7000,
      run,
      costOf: () => 100,
    })).rejects.toThrow("provider disconnected");
    expect(mocks.settleConnectorBudget).toHaveBeenCalledWith(expect.anything(), "project-reservation", { status: "uncertain" });
  });

  it("refuses a duplicate reservation without dispatching or releasing it", async () => {
    mocks.claimConnectorBudget.mockResolvedValueOnce({
      reservation: { id: "existing" },
      created: false,
    });
    const run = vi.fn();
    const beforeDispatch = vi.fn();
    await expect(withResearchBudget("project-1", {
      operation: "dataforseo:test",
      detail: {},
      expectedMicros: 1000,
      bundle: bundle(beforeDispatch, vi.fn(), 1000),
      run,
      costOf: () => 0,
    })).rejects.toThrow(/already exists/);
    expect(run).not.toHaveBeenCalled();
    expect(beforeDispatch).not.toHaveBeenCalled();
    expect(mocks.settleConnectorBudget).not.toHaveBeenCalled();
  });

  it("treats zero as known and missing cost as uncertain with no estimated raw cost", async () => {
    const chargeZero = vi.fn();
    const zero = await withResearchBudget("project-1", {
      operation: "dataforseo:zero",
      detail: {},
      bundle: bundle(undefined, chargeZero, 9000),
      run: async () => ({ costMicros: 0 }),
      costOf: (result) => result.costMicros,
      costKnown: (result) => result.costMicros != null,
    });
    expect(zero).toMatchObject({ actualMicros: 0, spentMicros: 0 });
    expect(chargeZero).toHaveBeenCalledWith(0, false);
    expect(mocks.settleConnectorBudget).toHaveBeenCalledWith(expect.anything(), expect.any(String), {
      status: "settled",
      actualCostMicros: "0",
    });

    const chargeMissing = vi.fn();
    const missing = await withResearchBudget("project-1", {
      operation: "dataforseo:missing",
      detail: {},
      bundle: bundle(undefined, chargeMissing, 9000),
      run: async () => ({ costMicros: null }),
      costOf: (result) => result.costMicros ?? 0,
      costKnown: (result) => result.costMicros != null,
    });
    expect(missing).toMatchObject({ actualMicros: null, spentMicros: 9000 });
    expect(chargeMissing).toHaveBeenCalledWith(9000, true);
    expect(mocks.settleConnectorBudget).toHaveBeenCalledWith(expect.anything(), expect.any(String), { status: "uncertain" });
  });

  it("keeps a known charge when settlement fails", async () => {
    mocks.settleConnectorBudget
      .mockRejectedValueOnce(new Error("settlement unavailable"))
      .mockResolvedValueOnce(undefined);
    const recordCharge = vi.fn();
    await expect(withResearchBudget("project-1", {
      operation: "dataforseo:settlement",
      detail: { marker: "kept" },
      bundle: bundle(undefined, recordCharge, 2500),
      run: async () => ({ costMicros: 1600 }),
      costOf: (result) => result.costMicros,
    })).rejects.toThrow("settlement unavailable");
    expect(recordCharge).toHaveBeenCalledOnce();
    expect(recordCharge).toHaveBeenCalledWith(1600, false);
    expect(mocks.settleConnectorBudget).toHaveBeenNthCalledWith(2, expect.anything(), expect.any(String), { status: "uncertain" });
  });

  it("records a known charge before raw-storage failure and keeps unknown AI Overview cost null", async () => {
    const recordCharge = vi.fn();
    mocks.executeOverview.mockResolvedValue({
      providerTaskId: "keyword-task",
      costMicros: 0,
      result: [],
    });
    const failingDb = {
      rawProviderResponse: { create: vi.fn().mockRejectedValue(new Error("raw storage failed")) },
    } as never;
    await expect(collectKeywordMetrics(failingDb, {
      projectId: "project-1",
      siteId: "site-1",
      queries: ["query"],
      languageCode: "en",
      locationCode: 2840,
      bundle: bundle(undefined, recordCharge, 4100),
    })).rejects.toThrow("raw storage failed");
    expect(recordCharge).toHaveBeenCalledOnce();
    expect(recordCharge).toHaveBeenCalledWith(0, false);

    mocks.evaluateOverview.mockResolvedValue({
      state: "succeeded",
      taskId: "aio-task",
      costMicros: null,
      citations: [],
      brandPresent: null,
      searchedKeyword: null,
    });
    mocks.storeEvidenceRecord.mockResolvedValue({ id: "evidence-aio" });
    const rawCreate = vi.fn().mockResolvedValue({ id: "raw-aio" });
    const aioDb = {
      rawProviderResponse: { create: rawCreate, findFirst: vi.fn() },
    } as never;
    const aioCharge = vi.fn();
    await collectGoogleAiOverviews(aioDb, {
      projectId: "project-1",
      siteId: "site-1",
      questions: ["question"],
      languageCode: "en",
      locationCode: 2840,
      domain: "example.test",
      bundle: bundle(undefined, aioCharge, 3100),
    });
    expect(aioCharge).toHaveBeenCalledWith(3100, true);
    expect(rawCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ costMicros: null }),
    }));
  });
});
