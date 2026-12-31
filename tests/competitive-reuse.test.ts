import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCompetitiveRequest } from "@/lib/dataforseo/competitive-requests";
import { collectCompetitiveMeasurements } from "@/lib/research/competitive-collection";

const mocks = vi.hoisted(() => ({
  budget: vi.fn(),
  claim: vi.fn(),
  settle: vi.fn(),
  geography: vi.fn(),
}));

vi.mock("@/lib/connectors/service", () => ({
  connectorBudget: mocks.budget,
  claimConnectorBudget: mocks.claim,
  settleConnectorBudget: mocks.settle,
}));
vi.mock("@/lib/projects/maps-points", () => ({
  approvedMapsPoints: mocks.geography,
}));
vi.mock("@/lib/site/context", () => ({
  businessKnowledgeFields: async () => ({}),
}));

const projectId = "project-1";
const domain = "site.test";
const fixedNow = new Date("2026-12-20T12:00:00.000Z");
const mapPoint = { id: "point-1", label: "Centre", latitude: 48.1, longitude: 2.3, zoom: 11 };
const mapGeo = { points: [mapPoint], revision: 3, acceptanceId: "accept-3", unavailable: null };

type EvidenceFixture = {
  id: string;
  projectId: string;
  siteId: string;
  kind: string;
  observedAt: Date;
  createdAt: Date;
  rawResponseId: string | null;
  dimensions: Record<string, unknown>;
  metrics: Record<string, unknown>;
  supersededById: string | null;
};

function makeDb() {
  const sites = new Map<string, { id: string; projectId: string; domain: string; retiredAt: null }>();
  const raws = new Map<string, Record<string, unknown>>();
  const evidence: EvidenceFixture[] = [];
  let rawCounter = 0;
  let evidenceCounter = 0;

  const db = {
    sites,
    evidence,
    rawRows: raws,
    rawProviderResponse: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const id = `raw-${++rawCounter}`;
        const row = { id, createdAt: new Date(), ...data };
        raws.set(id, row);
        return { id };
      },
      findUnique: async ({ where }: { where: { id: string } }) => {
        const row = raws.get(where.id);
        return row ? { costMicros: row.costMicros, status: row.status } : null;
      },
    },
    evidenceRecord: {
      findMany: async ({ where, skip = 0, take = 200 }: {
        where: { projectId: string; siteId: string; observedAt: { lte: Date }; createdAt: { lte: Date } };
        skip?: number;
        take?: number;
      }) => evidence
        .filter((row) => row.projectId === where.projectId && row.siteId === where.siteId)
        .filter((row) => +row.observedAt <= +where.observedAt.lte && +row.createdAt <= +where.createdAt.lte)
        .filter((row) => {
          if (!row.rawResponseId) return true;
          const raw = raws.get(row.rawResponseId);
          return Boolean(raw && +raw.deliveredAt! <= +where.observedAt.lte && +raw.createdAt! <= +where.createdAt.lte);
        })
        .sort((a, b) => +a.createdAt - +b.createdAt || String(a.id).localeCompare(String(b.id)))
        .slice(skip, skip + take)
        .map((row) => ({ ...row, rawResponse: row.rawResponseId ? raws.get(row.rawResponseId) ?? null : null })),
      findUnique: async () => null,
      upsert: async ({ create }: { create: Record<string, unknown> }) => {
        const id = `evidence-${++evidenceCounter}`;
        const row = { id, createdAt: new Date(), supersededById: null, ...create } as EvidenceFixture;
        evidence.push(row);
        return row;
      },
    },
    site: {
      findFirst: async ({ where }: { where: { id: string; projectId: string; retiredAt: null } }) => {
        const site = sites.get(where.id);
        return site && site.projectId === where.projectId && site.retiredAt === null ? site : null;
      },
    },
    researchRun: {
      findFirst: async () => ({ id: "run", brief: { approvalReference: "approved" } }),
    },
  };
  return db;
}

function addSite(db: ReturnType<typeof makeDb>, siteId: string) {
  db.sites.set(siteId, { id: siteId, projectId, domain, retiredAt: null });
}

async function addSource(db: ReturnType<typeof makeDb>, siteId: string) {
  const rawId = `source-raw-${siteId}`;
  const sourceDate = new Date("2026-12-01T00:00:00.000Z");
  const raw = {
    id: rawId,
    provider: "dataforseo",
    product: "serp",
    endpoint: "/v3/serp/google/organic/live/advanced",
    locale: "fr:2250",
    requestedAt: sourceDate,
    deliveredAt: sourceDate,
    createdAt: sourceDate,
    status: "succeeded",
    payload: {
      query: "requête",
      organic: [{ domain: "competitor.test", url: "https://competitor.test/page", rank: 4, rank_absolute: 4 }],
    },
  };
  // Seed the original SERP record as an already-stored provider observation.
  db.rawRows.set(rawId, raw);
  db.evidence.push({
    id: `source-${siteId}`,
    projectId,
    siteId,
    kind: "serp_snapshot",
    observedAt: sourceDate,
    createdAt: sourceDate,
    rawResponseId: rawId,
    dimensions: { query: "requête", locale: "fr:2250", device: "desktop" },
    metrics: {},
    supersededById: null,
  });
}

function collectionInput(siteId: string, month: string, languageCode = "fr") {
  return {
    projectId,
    siteId,
    domain,
    runId: `run-${siteId}-${month}-${languageCode}`,
    month,
    attemptToken: "attempt",
    approval: "approved",
    languageCode,
    locationCode: 2250,
    remainingMicros: 100_000,
  };
}

function choicesFor(siteId: string, options: { mapsDevice?: "mobile" | "desktop"; labsLimit?: number } = {}) {
  return [
    {
      kind: "maps",
      sourceEvidenceIds: [`source-${siteId}`],
      keyword: "requête",
      pointId: "point-1",
      device: options.mapsDevice ?? "mobile",
      depth: 10,
    },
    {
      kind: "ranked_keywords",
      sourceEvidenceIds: [`source-${siteId}`],
      target: "competitor.test",
      limit: options.labsLimit ?? 10,
      offset: 0,
    },
  ];
}

function providerEnvelope(request: Parameters<typeof buildCompetitiveRequest>[0]) {
  const { task } = buildCompetitiveRequest(request);
  return {
    status_code: 20000,
    tasks: [{
      status_code: 20000,
      data: task,
      result: [{
        ...task,
        items: [],
        ...(request.kind === "maps" ? { se_results_count: 0 } : { total_count: 0 }),
      }],
    }],
  };
}

function dependencies(choices: unknown[], calls: { execute: number; investigate: number }) {
  return {
    investigate: async () => {
      calls.investigate++;
      return { requests: choices };
    },
    execute: async (_project: string, request: Parameters<typeof buildCompetitiveRequest>[0]) => {
      calls.execute++;
      return {
        kind: "response" as const,
        providerTaskId: `task-${calls.execute}`,
        costMicros: request.kind === "maps" ? 1_800 : 12_000,
        taskResult: null,
        rawResponse: providerEnvelope(request),
      };
    },
  };
}

async function collect(
  db: ReturnType<typeof makeDb>,
  siteId: string,
  month: string,
  languageCode: string,
  choices: unknown[],
  calls: { execute: number; investigate: number },
  resumeMeasurements?: unknown[],
) {
  return collectCompetitiveMeasurements(
    db as never,
    {
      ...collectionInput(siteId, month, languageCode),
      ...(resumeMeasurements !== undefined ? { resumeMeasurements } : {}),
    },
    dependencies(choices, calls),
  );
}

function measurementsFrom(result: { detail?: unknown }): unknown[] {
  const detail = (result.detail ?? {}) as { receipts?: Array<{ measurement?: unknown }> };
  return detail.receipts?.flatMap((receipt) => receipt.measurement ? [receipt.measurement] : []) ?? [];
}

describe("competitive observation reuse integration", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);
    vi.resetAllMocks();
    mocks.budget.mockResolvedValue({ currency: "USD", period: "2026-12", policyRevision: 1 });
    mocks.claim.mockImplementation(async (_principal, reservation) => ({
      reservation: { id: `reservation-${reservation.idempotencyKey}`, status: "RESERVED" },
      created: true,
    }));
    mocks.settle.mockResolvedValue(undefined);
    mocks.geography.mockResolvedValue(mapGeo);
  });
  afterEach(() => vi.useRealTimers());

  it("parses and stores Maps and Labs envelopes, then reuses only the matching site/month/locale/scope", async () => {
    const db = makeDb();
    addSite(db, "site-1");
    addSite(db, "site-2");
    await addSource(db, "site-1");
    await addSource(db, "site-2");

    const calls = { execute: 0, investigate: 0 };
    const originalChoices = choicesFor("site-1");
    const first = await collect(db, "site-1", "2026-12", "fr", originalChoices, calls);
    expect(first).toMatchObject({ stored: 2, reused: 0, paidCalls: 2, status: "stored" });
    expect(db.evidence.filter((row) => row.kind === "competitive_snapshot")).toHaveLength(2);
    expect(db.evidence.filter((row) => row.kind === "competitive_snapshot").map((row) => row.dimensions.requestKind))
      .toEqual(["maps", "ranked_keywords"]);

    const matching = await collect(db, "site-1", "2026-12", "fr", originalChoices, calls);
    expect(matching).toMatchObject({ stored: 0, reused: 2, paidCalls: 0, status: "reused", partial: false });
    expect(calls.execute).toBe(2);
    const resumed = await collect(
      db, "site-1", "2026-12", "fr", [], calls, measurementsFrom(first),
    );
    expect(resumed).toMatchObject({ stored: 0, reused: 2, paidCalls: 0, status: "reused", partial: false });
    expect(calls.investigate).toBe(2);
    expect(calls.execute).toBe(2);

    const differentLocale = await collect(db, "site-1", "2026-12", "en", choicesFor("site-1"), calls);
    expect(differentLocale).toMatchObject({ stored: 2, reused: 0, paidCalls: 2 });
    expect(db.evidence.filter((row) => row.kind === "competitive_snapshot").slice(-2)
      .every((row) => typeof row.dimensions.locale === "string" && row.dimensions.locale.startsWith("en:"))).toBe(true);

    const differentScope = await collect(
      db, "site-1", "2026-12", "fr",
      choicesFor("site-1", { mapsDevice: "desktop", labsLimit: 11 }), calls,
    );
    expect(differentScope).toMatchObject({ stored: 2, reused: 0, paidCalls: 2 });

    const differentMonth = await collect(db, "site-1", "2027-01", "fr", originalChoices, calls);
    expect(differentMonth).toMatchObject({ stored: 2, reused: 0, paidCalls: 2 });

    const differentSite = await collect(db, "site-2", "2026-12", "fr", choicesFor("site-2"), calls);
    expect(differentSite).toMatchObject({ stored: 2, reused: 0, paidCalls: 2 });
    expect(calls.execute).toBe(10);
    expect(db.evidence.filter((row) => row.kind === "competitive_snapshot" && row.siteId === "site-2"))
      .toHaveLength(2);
  });

  it("rejects resumed Maps and Labs measurements when their cited evidence is no longer visible", async () => {
    const db = makeDb();
    addSite(db, "site-1");
    await addSource(db, "site-1");
    const calls = { execute: 0, investigate: 0 };
    const first = await collect(db, "site-1", "2026-12", "fr", choicesFor("site-1"), calls);
    expect(db.evidence.filter((row) => row.kind === "competitive_snapshot")).toHaveLength(2);

    db.evidence.splice(0, db.evidence.length, ...db.evidence.filter((row) => row.id !== "source-site-1"));
    const resumed = await collect(
      db, "site-1", "2026-12", "fr", [], calls, measurementsFrom(first),
    );

    expect(resumed).toMatchObject({ stored: 0, reused: 0, paidCalls: 0, partial: true });
    expect(resumed.error).toContain("Unknown source evidence");
    expect(calls.investigate).toBe(1);
    expect(calls.execute).toBe(2);
  });

  it("does not dispatch resumed measurements when locale or accepted Maps geography changed", async () => {
    const db = makeDb();
    addSite(db, "site-1");
    await addSource(db, "site-1");
    const calls = { execute: 0, investigate: 0 };
    const first = await collect(db, "site-1", "2026-12", "fr", choicesFor("site-1"), calls);

    const changedLocale = await collect(
      db, "site-1", "2026-12", "en", [], calls, measurementsFrom(first),
    );
    expect(changedLocale).toMatchObject({ stored: 0, reused: 0, paidCalls: 0, partial: true });
    expect(changedLocale.error).toContain("Original measurement no longer matches");
    expect(calls.execute).toBe(2);

    mocks.geography.mockResolvedValue({
      ...mapGeo,
      points: [{ ...mapPoint, latitude: mapPoint.latitude + 0.25 }],
      revision: mapGeo.revision + 1,
      acceptanceId: "accept-4",
    });
    const changedGeography = await collect(
      db, "site-1", "2026-12", "fr", [], calls, measurementsFrom(first),
    );
    expect(changedGeography).toMatchObject({ stored: 0, reused: 1, paidCalls: 0, partial: true });
    expect(changedGeography.error).toContain("Original Maps measurement no longer matches");
    expect(calls.investigate).toBe(1);
    expect(calls.execute).toBe(2);
  });

  it("invalidates a resumed Maps measurement when its acceptance changed despite identical coordinates", async () => {
    const db = makeDb();
    addSite(db, "site-1");
    await addSource(db, "site-1");
    const calls = { execute: 0, investigate: 0 };
    const first = await collect(db, "site-1", "2026-12", "fr", choicesFor("site-1"), calls);

    mocks.geography.mockResolvedValue({
      ...mapGeo,
      revision: mapGeo.revision + 1,
      acceptanceId: "new-acceptance",
    });
    const resumed = await collect(
      db, "site-1", "2026-12", "fr", [], calls, measurementsFrom(first),
    );

    expect(resumed).toMatchObject({ stored: 0, reused: 1, paidCalls: 0, partial: true });
    expect(resumed.error).toContain("Original Maps measurement no longer matches");
    expect(calls.investigate).toBe(1);
    expect(calls.execute).toBe(2);
  });

  it("rejects a resumed Maps receipt with missing accepted-geography identity while retaining Labs reuse", async () => {
    const db = makeDb();
    addSite(db, "site-1");
    await addSource(db, "site-1");
    const calls = { execute: 0, investigate: 0 };
    const first = await collect(db, "site-1", "2026-12", "fr", choicesFor("site-1"), calls);
    const [mapsMeasurement, labsMeasurement] = measurementsFrom(first) as Array<Record<string, unknown>>;
    const missingRevision = { ...mapsMeasurement };
    delete missingRevision.knowledgeRevision;
    const resumed = await collect(
      db,
      "site-1",
      "2026-12",
      "fr",
      [],
      calls,
      [missingRevision, labsMeasurement],
    );

    expect(resumed).toMatchObject({ stored: 0, reused: 1, paidCalls: 0, partial: true });
    expect(resumed.error).toContain("Original Maps measurement no longer matches");
    expect(calls.investigate).toBe(1);
    expect(calls.execute).toBe(2);
  });
});
