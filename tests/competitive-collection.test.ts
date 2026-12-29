import { beforeEach, describe, expect, it, vi } from "vitest";
import { competitiveScope, type CompetitiveRequest } from "@/lib/dataforseo/competitive-requests";
import { collectCompetitiveMeasurements } from "@/lib/research/competitive-collection";

const mocks = vi.hoisted(() => ({
  budget: vi.fn(), claim: vi.fn(), settle: vi.fn(), lookup: vi.fn(), geography: vi.fn(), store: vi.fn(),
}));
vi.mock("@/lib/connectors/service", () => ({
  connectorBudget: mocks.budget, claimConnectorBudget: mocks.claim, settleConnectorBudget: mocks.settle,
}));
vi.mock("@/lib/funnel/evidence", () => ({ storeEvidenceRecord: mocks.store }));
vi.mock("@/lib/projects/maps-points", () => ({ approvedMapsPoints: mocks.geography }));
vi.mock("@/lib/research/competitive-observations", () => ({ lookupCompetitiveObservations: mocks.lookup }));
vi.mock("@/lib/site/context", () => ({ businessKnowledgeFields: async () => ({}) }));
vi.mock("@/lib/dataforseo/client", () => ({ executeDataForSeoCompetitiveRequest: vi.fn() }));

const input = {
  projectId: "project", siteId: "site", domain: "site.test", runId: "run", month: "2026-12",
  approval: "approved", attemptToken: "attempt",
  languageCode: "es", locationCode: 2484, remainingMicros: 20_000,
};
const organic = {
  evidenceId: "organic", query: "consulta", domain: "other.test", attribution: "exact_url", url: "https://other.test/post",
};
const history = { coverage: {}, organic: [organic], aiAnswers: [], localPack: [], competitiveSnapshots: [] };
const point = { siteId: "site", id: "point", label: "centre", latitude: 4, longitude: 5, zoom: 10 };
const geo = { revision: 4, acceptanceId: "accept", points: [point], unavailable: null };
const maps = {
  kind: "maps", sourceEvidenceIds: ["organic"], keyword: "consulta", device: "mobile", depth: 10, pointId: "point",
};
const request: CompetitiveRequest = {
  kind: "maps", keyword: "consulta", device: "mobile", depth: 10, latitude: 4, longitude: 5, zoom: 10, languageCode: "es",
};
const mapMeasurement = {
  request, sourceEvidenceIds: ["organic"], pointId: "point",
  knowledgeRevision: geo.revision, acceptanceId: geo.acceptanceId,
};
const labs = { kind: "ranked_keywords", target: organic.url, sourceEvidenceIds: ["organic"], limit: 1, offset: 0 };
const response = {
  kind: "response", providerTaskId: "provider", costMicros: 1_800, taskResult: null,
  rawResponse: { status_code: 20000, tasks: [{ status_code: 20000, result: [{ items: [], se_results_count: 0 }] }] },
};

function fixture(requests: unknown[] = [maps]) {
  const db = {
    researchRun: { findFirst: vi.fn().mockResolvedValue({ brief: { approvalReference: "approved" } }) },
    rawProviderResponse: { create: vi.fn().mockResolvedValue({ id: "raw" }) },
  };
  const investigate = vi.fn().mockResolvedValue({ requests });
  const execute = vi.fn().mockResolvedValue(response);
  const collect = (overrides = {}) => collectCompetitiveMeasurements(db as never, { ...input, ...overrides }, { investigate, execute });
  return { db, investigate, execute, collect };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.lookup.mockResolvedValue(history);
  mocks.geography.mockResolvedValue(geo);
  mocks.budget.mockResolvedValue({ currency: "USD", period: input.month, policyRevision: 1 });
  mocks.claim.mockResolvedValue({ reservation: { id: "reservation", status: "RESERVED" }, created: true });
  mocks.store.mockResolvedValue({ id: "evidence" });
});

describe("competitive acquisition inside an approved monthly bundle", () => {
  it("makes no purchase when the investigator declines, without reporting a failure", async () => {
    const { collect, execute } = fixture([]);
    expect(await collect()).toMatchObject({ status: "skipped", paidCalls: 0, partial: false, detail: { observationsNotReviewed: 0 } });
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("reports unreviewed rows and exhausted budget without calling either provider", async () => {
    const { db, collect, investigate, execute } = fixture();
    expect(await collect({ remainingMicros: 0 })).toMatchObject({
      partial: true, detail: { capReached: true, observationsNotReviewed: 1 },
    });
    expect(investigate).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("releases the new reservation without dispatch when scheduled approval has no live purchase callback", async () => {
    const { db, collect, execute } = fixture();

    const result = await collect({ approval: "scheduled:site-cycle:2026-12" });

    expect(result).toMatchObject({ paidCalls: 0, costMicros: 0, partial: true });
    expect(execute).not.toHaveBeenCalled();
    expect(mocks.claim).toHaveBeenCalledOnce();
    expect(mocks.settle).toHaveBeenCalledExactlyOnceWith(
      { projectId: "project" }, "reservation", { status: "released" },
    );
    expect(db.rawProviderResponse.create).not.toHaveBeenCalled();
  });

  it("keeps the first actual charge and releases only the next reservation after scheduled authority is revoked", async () => {
    const observations = ["first", "second"].map((suffix) => ({
      evidenceId: `organic-${suffix}`,
      query: `consulta-${suffix}`,
      domain: "other.test",
      attribution: "exact_url",
      url: "https://other.test/post",
      padding: "x".repeat(61_000),
    }));
    mocks.lookup.mockResolvedValue({ ...history, organic: observations });
    const { db, collect, investigate, execute } = fixture();
    investigate.mockImplementation(async (context) => ({
      requests: [{
        ...maps,
        keyword: context.observations[0]!.queries[0],
        sourceEvidenceIds: [context.observations[0]!.evidenceId],
      }],
    }));
    const checkScheduledPurchase = vi.fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    let reservationNumber = 0;
    mocks.claim.mockImplementation(async () => ({
      reservation: { id: `reservation-${++reservationNumber}`, status: "RESERVED" },
      created: true,
    }));
    const result = await collect({
      remainingMicros: 20_000,
      approval: "scheduled:site-cycle:2026-12",
      checkScheduledPurchase,
    });

    expect(db.researchRun.findFirst).toHaveBeenCalledTimes(2);
    expect(checkScheduledPurchase).toHaveBeenCalledTimes(2);
    expect(investigate).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ paidCalls: 1, costMicros: 1_800, stored: 1, partial: true });
    expect(mocks.claim).toHaveBeenCalledTimes(2);
    expect(mocks.settle).toHaveBeenNthCalledWith(
      1, { projectId: "project" }, "reservation-1", expect.objectContaining({
        status: "settled", actualCostMicros: "1800",
      }),
    );
    expect(mocks.settle).toHaveBeenNthCalledWith(
      2, { projectId: "project" }, "reservation-2", { status: "released" },
    );
  });

  it("stops sequential investigation after the first batch consumes the remaining cap", async () => {
    const observations = ["first", "second"].map((suffix) => ({
      evidenceId: `organic-${suffix}`,
      query: `consulta-${suffix}`,
      domain: "other.test",
      attribution: "exact_url",
      url: "https://other.test/post",
      padding: "x".repeat(61_000),
    }));
    mocks.lookup.mockResolvedValue({ ...history, organic: observations });
    const { collect, investigate, execute } = fixture();
    investigate.mockImplementation(async (context) => ({
      requests: [{
        ...maps,
        keyword: context.observations[0]!.queries[0],
        sourceEvidenceIds: [context.observations[0]!.evidenceId],
      }],
    }));
    execute.mockResolvedValue({ ...response, costMicros: 2_000 });

    const result = await collect({ remainingMicros: 2_000 });

    expect(investigate).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      paidCalls: 1, costMicros: 2_000, partial: true,
      detail: { observations: 2, observationsNotReviewed: 1, batches: 1, capReached: true },
    });
    const detail = result.detail;
    if (
      typeof detail !== "object"
      || detail === null
      || !("receipts" in detail)
      || !Array.isArray(detail.receipts)
    ) {
      throw new Error("expected competitive collection receipts in detail");
    }
    expect(detail.receipts).toHaveLength(1);
    expect(detail.receipts[0]).toMatchObject({ status: "empty", dispatched: true });
  });

  it("reports missing geography independently and permits an attributable Labs measurement", async () => {
    mocks.geography.mockResolvedValue({ points: [], revision: null, acceptanceId: null, unavailable: "unconfirmed" });
    const { collect, execute } = fixture([maps, labs]);
    expect(await collect()).toMatchObject({
      paidCalls: 1, partial: true, detail: { mapsUnavailable: "unconfirmed" }, error: expect.stringMatching(/approved Maps/),
    });
    expect(execute).toHaveBeenCalledExactlyOnceWith("project", expect.objectContaining({ kind: labs.kind, target: labs.target }));
  });

  it("does not investigate or buy anything when an empty resume is supplied", async () => {
    const { collect, investigate, execute } = fixture([maps]);
    expect(await collect({ resumeMeasurements: [] })).toMatchObject({
      status: "skipped", paidCalls: 0, stored: 0, reused: 0, partial: false,
    });
    expect(investigate).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it("revalidates only original resume measurements against current sources and scope", async () => {
    const { collect, investigate, execute } = fixture([labs]);
    const measurement = mapMeasurement;
    const result = await collect({ resumeMeasurements: [measurement] });

    expect(result).toMatchObject({ paidCalls: 1, stored: 1 });
    expect(investigate).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledExactlyOnceWith("project", request);
  });

  it("invalidates a resumed Maps choice when its accepted point changes", async () => {
    const { collect, investigate, execute } = fixture([maps]);
    mocks.geography.mockResolvedValue({ ...geo, points: [{ ...point, zoom: 11 }] });
    const result = await collect({ resumeMeasurements: [mapMeasurement] });

    expect(result).toMatchObject({
      paidCalls: 0, stored: 0, partial: true,
      error: expect.stringContaining("Resume measurement 1 invalidated"),
    });
    expect(result.error).toContain("accepted geography");
    expect(investigate).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it("invalidates resumed choices whose original source is no longer in current scoped evidence", async () => {
    const { collect, investigate, execute } = fixture([maps]);
    const result = await collect({
      resumeMeasurements: [{ ...mapMeasurement, sourceEvidenceIds: ["not-current"] }],
    });
    expect(result).toMatchObject({
      paidCalls: 0, partial: true,
      error: expect.stringContaining("Unknown source evidence"),
    });
    expect(investigate).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects unsupported choices and counts a failed investigation batch", async () => {
    const { collect, execute, investigate } = fixture([{ ...maps, keyword: "invented" }]);
    expect(await collect()).toMatchObject({ status: "failed", error: expect.stringMatching(/Unattributed/) });
    investigate.mockResolvedValue({});
    expect(await collect()).toMatchObject({ partial: true, detail: { observationsNotReviewed: 1 } });
    expect(execute).not.toHaveBeenCalled();
  });

  it("reuses the exact scope from the month, retaining the old record and suppressing duplicates", async () => {
    const scope = competitiveScope(request);
    mocks.lookup.mockResolvedValue({ ...history, competitiveSnapshots: [{
      evidenceId: "old", request, scope, observedAt: "2026-12-02T10:00:00Z",
      mapsItems: [], rankedKeywordItems: [], relevantPageItems: [],
    }] });
    const { collect, execute } = fixture([maps, maps, { ...maps, device: "desktop" }]);
    expect(await collect()).toMatchObject({
      stored: 1, reused: 1, evidenceIds: ["old", "evidence"], paidCalls: 1, detail: { duplicates: 1 },
    });
    expect(execute).toHaveBeenCalledExactlyOnceWith("project", { ...request, device: "desktop" });
  });

  it("rechecks active authority, preserves raw provenance and debits actual cost before the next request", async () => {
    const scope = competitiveScope(request);
    const { db, collect, execute } = fixture([maps, maps, labs]);
    expect(await collect({ remainingMicros: 13_919 })).toMatchObject({
      stored: 1, status: "stored", partial: true, costMicros: 1_800, paidCalls: 1,
      detail: { duplicates: 1, capReached: true, remainingMicros: 12_119, receipts: [
        { status: "empty", reservationId: "reservation", rawResponseId: "raw", evidenceId: "evidence", returned: 0 },
        { status: "skipped", dispatched: false },
      ] },
    });
    expect(db.researchRun.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: {
      id: "run", projectId: "project", siteId: "site", kind: "SEO", status: "RUNNING",
      idempotencyKey: "monthly:site:2026-12:bundle", promptVersion: "monthly-bundle-v1",
      site: { projectId: "project", retiredAt: null, domain: "site.test", project: { retiredAt: null } },
      AND: [
        { brief: { path: ["attemptToken"], equals: "attempt" } },
        { brief: { path: ["approvalReference"], equals: "approved" } },
        { brief: { path: ["domain"], equals: "site.test" } },
      ],
    } }));
    expect(mocks.claim).toHaveBeenCalledExactlyOnceWith({ projectId: "project" }, expect.objectContaining({
      idempotencyKey: `monthly:site:2026-12:bundle:competitive:${scope}`, amountMicros: "2000",
      detail: expect.objectContaining({ knowledgeRevision: 4, acceptanceId: "accept", pointId: "point" }),
    }), { retryReleased: false });
    expect(execute).toHaveBeenCalledExactlyOnceWith("project", request);
    expect(db.rawProviderResponse.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ payload: response.rawResponse, status: "succeeded", locale: "es:4,5,10z" }),
    }));
    expect(mocks.store).toHaveBeenCalledWith(db, expect.objectContaining({
      kind: "competitive_snapshot", rawResponseId: "raw", siteId: "site", projectId: "project",
      dimensions: expect.objectContaining({ scope, knowledgeRevision: 4, acceptanceId: "accept", sourceEvidenceIds: ["organic"] }),
    }));
    expect(mocks.settle).toHaveBeenCalledExactlyOnceWith({ projectId: "project" }, "reservation",
      { status: "settled", actualCostMicros: "1800", providerTaskId: "provider" });
  });

  it.each(["RESERVED", "SETTLED", "UNCERTAIN"])("does not redispatch or settle an existing %s claim", async (status) => {
    mocks.claim.mockResolvedValue({ created: false, reservation: { id: "old", status } });
    const { collect, execute } = fixture();
    expect(await collect()).toMatchObject({ paidCalls: 0, partial: true, error: expect.stringContaining(status) });
    expect(execute).not.toHaveBeenCalled();
    expect(mocks.settle).not.toHaveBeenCalled();
  });

  it.each(["approval", "point", "revision", "acceptance"])("releases before dispatch if %s changed", async (change) => {
    const { db, collect, execute } = fixture();
    if (change === "approval") db.researchRun.findFirst.mockResolvedValue(null);
    else mocks.geography.mockResolvedValueOnce(geo).mockResolvedValue({
      ...geo, ...(change === "point" ? { points: [{ ...point, zoom: 11 }] }
        : change === "revision" ? { revision: 5 } : { acceptanceId: "other" }),
    });
    expect(await collect()).toMatchObject({ paidCalls: 0, partial: true, costMicros: 0 });
    expect(execute).not.toHaveBeenCalled();
    expect(mocks.settle).toHaveBeenCalledExactlyOnceWith({ projectId: "project" }, "reservation", { status: "released" });
  });

  it("retries a released canonical reservation only for explicit resume, with the same key and geography fingerprint", async () => {
    const { collect, execute } = fixture();
    const approval = "scheduled:site-cycle:2026-12";
    const first = await collect({ approval, attemptToken: "attempt-1" });
    expect(first).toMatchObject({ paidCalls: 0, partial: true, costMicros: 0 });
    expect(mocks.claim).toHaveBeenNthCalledWith(
      1,
      { projectId: "project" },
      expect.objectContaining({
        idempotencyKey: expect.stringContaining(":competitive:"),
        detail: expect.objectContaining({ knowledgeRevision: 4, acceptanceId: "accept", pointId: "point" }),
      }),
      { retryReleased: false },
    );
    expect(mocks.settle).toHaveBeenCalledExactlyOnceWith(
      { projectId: "project" }, "reservation", { status: "released" },
    );

    const resumed = await collect({
      approval,
      attemptToken: "attempt-2",
      resumeMeasurements: [mapMeasurement],
      checkScheduledPurchase: async () => true,
    });
    expect(resumed).toMatchObject({ paidCalls: 1, stored: 1, partial: false });
    expect(execute).toHaveBeenCalledOnce();
    expect(mocks.claim).toHaveBeenCalledTimes(2);
    const [firstKey, resumedKey] = mocks.claim.mock.calls.map(([, value]) => value.idempotencyKey);
    expect(resumedKey).toBe(firstKey);
    expect(mocks.claim).toHaveBeenNthCalledWith(
      2,
      { projectId: "project" },
      expect.objectContaining({
        idempotencyKey: firstKey,
        detail: expect.objectContaining({ knowledgeRevision: 4, acceptanceId: "accept", pointId: "point" }),
      }),
      { retryReleased: true },
    );
    expect(mocks.settle).toHaveBeenNthCalledWith(
      2, { projectId: "project" }, "reservation",
      expect.objectContaining({ status: "settled", actualCostMicros: "1800" }),
    );
  });

  it("does not retry a stale released fingerprint or dispatch on explicit resume", async () => {
    const { collect, execute } = fixture();
    await collect({ approval: "scheduled:site-cycle:2026-12", attemptToken: "attempt-1" });
    mocks.claim.mockRejectedValueOnce(new Error("Budget idempotency key was reused for different work"));

    const resumed = await collect({
      approval: "scheduled:site-cycle:2026-12",
      attemptToken: "attempt-2",
      resumeMeasurements: [mapMeasurement],
      checkScheduledPurchase: async () => true,
    });
    expect(resumed).toMatchObject({ paidCalls: 0, partial: true, error: expect.stringContaining("different work") });
    expect(mocks.claim).toHaveBeenCalledTimes(2);
    expect(mocks.claim.mock.calls[1]?.[2]).toEqual({ retryReleased: true });
    expect(mocks.claim.mock.calls[1]?.[1].idempotencyKey).toBe(mocks.claim.mock.calls[0]?.[1].idempotencyKey);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(["SETTLED", "UNCERTAIN"])("does not dispatch a preexisting %s reservation on explicit resume", async (status) => {
    mocks.claim.mockResolvedValue({ created: false, reservation: { id: "old", status } });
    const { collect, execute } = fixture();
    const resumed = await collect({
      resumeMeasurements: [mapMeasurement],
      attemptToken: "resume-attempt",
    });
    expect(resumed).toMatchObject({ paidCalls: 0, partial: true, error: expect.stringContaining(status) });
    expect(mocks.claim).toHaveBeenCalledOnce();
    expect(mocks.claim.mock.calls[0]?.[2]).toEqual({ retryReleased: true });
    expect(execute).not.toHaveBeenCalled();
    expect(mocks.settle).not.toHaveBeenCalled();
  });

  it.each(["refused", "malformed"])("keeps billable %s responses without projecting evidence", async (status) => {
    const { db, collect, execute } = fixture();
    execute.mockResolvedValue({ ...response, kind: status === "refused" ? "refused" : "response", rawResponse: "body" });
    expect(await collect()).toMatchObject({ paidCalls: 1, partial: true, costMicros: 1_800, stored: 0,
      detail: { receipts: [{ status, rawResponseId: "raw" }] } });
    expect(db.rawProviderResponse.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ payload: "body", status }),
    }));
    expect(mocks.store).not.toHaveBeenCalled();
    expect(mocks.settle).toHaveBeenCalledWith(expect.anything(), "reservation", expect.objectContaining({ status: "settled" }));
  });

  it.each(["timeout", "missing cost"])("accounts for the estimate on %s, even if no response arrived", async (failure) => {
    const { collect, execute } = fixture([maps, { ...maps, device: "desktop" }]);
    if (failure === "timeout") execute.mockRejectedValue(new Error("timeout"));
    else execute.mockResolvedValue({ ...response, costMicros: null });
    expect(await collect({ remainingMicros: 3_999 })).toMatchObject({
      paidCalls: 1, costMicros: 2_000, partial: true, error: expect.stringContaining("charge unknown"),
    });
    expect(mocks.settle).toHaveBeenCalledExactlyOnceWith(expect.anything(), "reservation",
      expect.objectContaining({ status: "uncertain" }));
  });

  it("retains charged work and IDs after settlement failure", async () => {
    mocks.settle.mockRejectedValue(new Error("ledger unavailable"));
    const { collect } = fixture();
    expect(await collect()).toMatchObject({
      costMicros: 1_800, paidCalls: 1, partial: true, evidenceIds: ["evidence"],
      detail: { receipts: [{ status: "failed", reason: "ledger unavailable", rawResponseId: "raw" }] },
    });
  });
});
