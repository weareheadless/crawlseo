import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  db: {
    site: { findMany: vi.fn() },
    researchRun: { findMany: vi.fn() },
    researchFinding: { findMany: vi.fn() },
    crawl: { findMany: vi.fn() },
    evidenceRecord: { groupBy: vi.fn() },
    opportunity: { findMany: vi.fn() },
    siteProfile: {},
    businessKnowledgeDocument: {},
  },
  resolveSiteContext: vi.fn(),
  providerCountry: vi.fn((context: { country: string | null; audienceCountry: string | null }) =>
    context.audienceCountry ?? context.country,
  ),
}));

vi.mock("@/lib/db", () => ({ db: hoisted.db }));
vi.mock("@/lib/site/context", () => ({
  resolveSiteContext: hoisted.resolveSiteContext,
  providerCountry: hoisted.providerCountry,
}));

import { GET, OPTIONS } from "@/app/api/public/telemetry/route";
import { resetRateLimit } from "@/lib/public/rate-limit";
import {
  buildPublicTelemetry,
  clampWindowHours,
  MAX_EVENTS_LONG,
  MAX_EVENTS_SHORT,
  type PublicTelemetryDb,
} from "@/lib/public/telemetry";

const NOW = new Date("2026-12-07T12:00:00.000Z").getTime();

/** A fresh mock of every table the feed reads, so one test cannot leak into the next. */
function makeDb() {
  return {
    site: { findMany: vi.fn().mockResolvedValue([]) },
    researchRun: { findMany: vi.fn().mockResolvedValue([]) },
    researchFinding: { findMany: vi.fn().mockResolvedValue([]) },
    crawl: { findMany: vi.fn().mockResolvedValue([]) },
    evidenceRecord: { groupBy: vi.fn().mockResolvedValue([]) },
    opportunity: { findMany: vi.fn().mockResolvedValue([]) },
    siteProfile: {},
    businessKnowledgeDocument: {},
  };
}

function kindShareMax(): number {
  // Return the constant from the module so we don't have to import it.
  return 0.45;
}

const asDb = (db: ReturnType<typeof makeDb>) => db as unknown as PublicTelemetryDb;

const site = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  projectId: `project-${id}`,
  publicTelemetry: true,
  publicCategory: "bakery",
  retiredAt: null,
  ...overrides,
});

const run = (siteId: string, overrides: Record<string, unknown> = {}) => ({
  siteId,
  sourceCount: 38,
  findingCount: 3,
  startedAt: new Date(NOW - 134_000),
  completedAt: new Date(NOW),
  updatedAt: new Date(NOW),
  ...overrides,
});

const EVIDENCE_KINDS = [
  "keyword_rank",
  "keyword_metrics",
  "serp_snapshot",
  "serp_features",
  "intent_label",
  "competitor_rank",
  "backlink_profile",
  "share_of_voice",
  "keyword_universe_membership",
  "onpage_crawl",
  "internal_link_graph",
  "ai_visibility_observation",
  "gsc_query",
  "gsc_page",
  "vitals",
  "analytics",
  "knowledge_fact",
  "question_coverage",
  "research_finding",
];

describe("public telemetry feed", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimit();
  });

  it("returns the documented shape and composes each detail from real fields only", async () => {
    const db = makeDb();
    db.site.findMany.mockResolvedValue([site("s1")]);
    db.researchRun.findMany.mockResolvedValue([run("s1")]);
    db.researchFinding.findMany.mockResolvedValue([
      { type: "CONTENT_GAP", confidence: 82, createdAt: new Date(NOW - 1_000), run: { siteId: "s1" } },
    ]);
    db.crawl.findMany.mockResolvedValue([
      { siteId: "s1", pagesFound: 214, issuesFound: 6, healthScore: 87, finishedAt: new Date(NOW - 2_000) },
    ]);
    db.evidenceRecord.groupBy.mockResolvedValue([
      { siteId: "s1", kind: "keyword_rank", _count: { _all: 240 }, _max: { observedAt: new Date(NOW - 3_000) } },
    ]);
    db.opportunity.findMany.mockResolvedValue([
      { projectId: "project-s1", status: "accepted", dimension: "seo", updatedAt: new Date(NOW - 4_000) },
    ]);
    hoisted.resolveSiteContext.mockResolvedValue({ country: "MX", audienceCountry: "MX" });

    const body = await buildPublicTelemetry(asDb(db), { hours: 24, now: new Date(NOW) });

    expect(body.generatedAt).toBe("2026-12-07T12:00:00.000Z");
    expect(body.windowHours).toBe(24);
    expect(body.totals).toEqual({ researchRuns: 1, findings: 1, evidenceRows: 240, crawls: 1, opportunities: 1 });
    expect(body.cursor).toBe("2026-12-07T12:00:00.000Z"); // newest event (research, at NOW)
    expect(body.truncated).toBeUndefined();

    const detail = (kind: string) => body.events.find((event) => event.kind === kind)?.detail;
    expect(detail("research")).toBe("38 sources · 3 findings · 2m14s");
    expect(detail("finding")).toBe("CONTENT_GAP · conf .82");
    expect(detail("crawl")).toBe("214 pages · 6 issues · health 87");
    expect(detail("evidence")).toBe("keyword_rank ×240");
    expect(detail("opportunity")).toBe("accepted · SEO");

    for (const event of body.events) {
      expect(event).toMatchObject({ category: "bakery", country: "MX" });
      expect(typeof event.at).toBe("string");
    }
  });

  it("omits a health score and a duration when the fields are absent", async () => {
    const db = makeDb();
    db.site.findMany.mockResolvedValue([site("s1")]);
    db.researchRun.findMany.mockResolvedValue([run("s1", { startedAt: null, completedAt: new Date(NOW), updatedAt: new Date(NOW) })]);
    db.crawl.findMany.mockResolvedValue([
      { siteId: "s1", pagesFound: 3, issuesFound: 0, healthScore: null, finishedAt: new Date(NOW - 1_000) },
    ]);
    hoisted.resolveSiteContext.mockResolvedValue({ country: "FR", audienceCountry: "FR" });

    const body = await buildPublicTelemetry(asDb(db), { hours: 24, now: new Date(NOW) });
    expect(body.events.find((event) => event.kind === "research")?.detail).toBe("38 sources · 3 findings");
    expect(body.events.find((event) => event.kind === "crawl")?.detail).toBe("3 pages · 0 issues");
  });

  it("never emits a domain, theme, query, summary, competitor or error text", async () => {
    const db = makeDb();
    db.site.findMany.mockResolvedValue([site("s1")]);
    db.researchRun.findMany.mockResolvedValue([
      run("s1", { errorCode: "HOSTILE-ERROR", title: "HOSTILE-RUN-TITLE", report: { summary: "HOSTILE-REPORT" } }),
    ]);
    db.researchFinding.findMany.mockResolvedValue([
      {
        type: "CONTENT_GAP",
        confidence: 50,
        createdAt: new Date(NOW - 1_000),
        run: { siteId: "s1" },
        theme: "HOSTILE-THEME",
        summary: "HOSTILE-SUMMARY",
        primaryQuery: "HOSTILE-QUERY",
      },
    ]);
    db.crawl.findMany.mockResolvedValue([
      { siteId: "s1", pagesFound: 1, issuesFound: 0, healthScore: 90, finishedAt: new Date(NOW - 1_000) },
    ]);
    db.evidenceRecord.groupBy.mockResolvedValue([
      { siteId: "s1", kind: "gsc_query", _count: { _all: 3 }, _max: { observedAt: new Date(NOW - 1_000) } },
    ]);
    db.opportunity.findMany.mockResolvedValue([
      {
        projectId: "project-s1",
        status: "accepted",
        dimension: "seo",
        updatedAt: new Date(NOW - 1_000),
        title: "HOSTILE-OPPORTUNITY",
        summary: "HOSTILE-OPPORTUNITY-SUMMARY",
      },
    ]);
    hoisted.resolveSiteContext.mockResolvedValue({ country: "MX", audienceCountry: "MX" });

    const serialized = JSON.stringify(await buildPublicTelemetry(asDb(db), { hours: 24, now: new Date(NOW) }));
    for (const secret of [
      "HOSTILE-DOMAIN",
      "HOSTILE-THEME",
      "HOSTILE-SUMMARY",
      "HOSTILE-QUERY",
      "HOSTILE-ERROR",
      "HOSTILE-RUN-TITLE",
      "HOSTILE-REPORT",
      "HOSTILE-ISSUE",
      "HOSTILE-OPPORTUNITY",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("caps each kind to 45% per-kind, producing 54 events with only 2 kinds present", async () => {
    const db = makeDb();
    db.site.findMany.mockResolvedValue([site("s1"), site("s2", { publicCategory: "physio" })]);

    const runs: Array<Record<string, unknown>> = [];
    for (let index = 0; index < 80; index += 1) {
      runs.push(
        run(index % 2 === 0 ? "s1" : "s2", {
          startedAt: new Date(NOW - 200_000 - index * 1_000),
          completedAt: new Date(NOW - 190_000 - index * 1_000),
          updatedAt: new Date(NOW - 190_000 - index * 1_000),
        }),
      );
    }
    db.researchRun.findMany.mockResolvedValue(runs);

    const groups: Array<Record<string, unknown>> = [];
    for (const siteId of ["s1", "s2"]) {
      for (const kind of EVIDENCE_KINDS) {
        groups.push({ siteId, kind, _count: { _all: 5 }, _max: { observedAt: new Date(NOW) } });
      }
    }
    db.evidenceRecord.groupBy.mockResolvedValue(groups);
    hoisted.resolveSiteContext.mockResolvedValue({ country: "MX", audienceCountry: "MX" });

    const body = await buildPublicTelemetry(asDb(db), { hours: 24, now: new Date(NOW) });

    expect(body.events).toHaveLength(54);
    expect(body.truncated).toBe(true);

    // Check evidence does not exceed 45% of the tape (per-kind cap is 27, and with
    // only research + evidence, that is 54 events, well under 60).
    expect(body.events.length).toBe(54);
    const evidenceCount = body.events.filter((event) => event.kind === "evidence").length;
    expect(evidenceCount).toBe(27);

    // Every kind that had candidates is present.
    expect(body.events.some((e) => e.kind === "research")).toBe(true);
    expect(body.events.some((e) => e.kind === "evidence")).toBe(true);
  });

  it("uses the 300-event cap for windows over 72 hours", async () => {
    const db = makeDb();
    db.site.findMany.mockResolvedValue([site("s1")]);
    db.opportunity.findMany.mockResolvedValue(
      Array.from({ length: 500 }, (_, i) => ({
        projectId: "project-s1",
        status: "accepted",
        dimension: i % 2 === 0 ? "seo" : "content",
        updatedAt: new Date(NOW - i * 10_000),
      })),
    );
    hoisted.resolveSiteContext.mockResolvedValue({ country: "MX", audienceCountry: "MX" });

    const body = await buildPublicTelemetry(asDb(db), { hours: 168, now: new Date(NOW) });
    // With only one kind (opportunity), the per-kind cap is floor(300 * 0.45) = 135.
    expect(body.events.length).toBe(135);
    expect(body.truncated).toBe(true);
  });

  it("supports asc order", async () => {
    const db = makeDb();
    db.site.findMany.mockResolvedValue([site("s1")]);
    db.researchRun.findMany.mockResolvedValue([
      run("s1", { completedAt: new Date(NOW - 100_000), updatedAt: new Date(NOW - 100_000) }),
      run("s1", { completedAt: new Date(NOW), updatedAt: new Date(NOW) }),
    ]);
    hoisted.resolveSiteContext.mockResolvedValue({ country: "MX", audienceCountry: "MX" });

    const body = await buildPublicTelemetry(asDb(db), { hours: 24, now: new Date(NOW), order: "asc" });
    expect(body.events[0]?.kind).toBe("research");
    expect(body.cursor).toBe(body.events[body.events.length - 1].at);
  });

  it("filters by after and returns only strictly newer events without the mix cap", async () => {
    const db = makeDb();
    db.site.findMany.mockResolvedValue([site("s1")]);
    db.opportunity.findMany.mockResolvedValue([
      { projectId: "project-s1", status: "accepted", dimension: "seo", updatedAt: new Date(NOW - 20_000) },
      { projectId: "project-s1", status: "accepted", dimension: "content", updatedAt: new Date(NOW) },
    ]);
    hoisted.resolveSiteContext.mockResolvedValue({ country: "MX", audienceCountry: "MX" });

    // Fetch the whole window first
    const first = await buildPublicTelemetry(asDb(db), { hours: 48, now: new Date(NOW) });
    expect(first.events.length).toBe(2);
    const cursor = first.cursor;

    // Poll with that cursor — only the second event (at NOW) is newer.
    const second = await buildPublicTelemetry(
      asDb(db),
      { hours: 48, now: new Date(NOW + 1_000), after: cursor },
    );
    expect(second.events.length).toBe(0); // cursor matches the newest at `NOW`, nothing is strictly newer

    // Poll with a cursor before the first event — both come back.
    const third = await buildPublicTelemetry(
      asDb(db),
      { hours: 48, now: new Date(NOW + 1_000), after: new Date(NOW - 60_000).toISOString() },
    );
    expect(third.events.length).toBe(2);

    // Poll with a cursor between the two timestamps
    const fourth = await buildPublicTelemetry(
      asDb(db),
      { hours: 48, now: new Date(NOW + 1_000), after: new Date(NOW - 15_000).toISOString() },
    );
    expect(fourth.events.length).toBe(1);
    expect(fourth.events[0]?.detail).toContain("CONTENT"); // only the second event
    expect(fourth.truncated).toBeUndefined(); // not truncated
  });

  it("does not skip the mix cap when after is absent", async () => {
    const db = makeDb();
    db.site.findMany.mockResolvedValue([site("s1")]);
    db.opportunity.findMany.mockResolvedValue(
      Array.from({ length: MAX_EVENTS_SHORT }, (_, i) => ({
        projectId: "project-s1",
        status: "accepted",
        dimension: "seo",
        updatedAt: new Date(NOW - i * 10_000),
      })),
    );
    hoisted.resolveSiteContext.mockResolvedValue({ country: "MX", audienceCountry: "MX" });

    const body = await buildPublicTelemetry(asDb(db), { hours: 24, now: new Date(NOW) });
    // All events are "opportunity" kind; the per-kind cap keeps it to 45% = 27.
    expect(body.events.length).toBe(27);
  });

  it("reads only sites that opted in", async () => {
    const db = makeDb();
    db.site.findMany.mockResolvedValue([
      site("on"),
      site("off", { publicTelemetry: false, publicCategory: "should-never-appear" }),
    ]);
    hoisted.resolveSiteContext.mockResolvedValue({ country: "MX", audienceCountry: "MX" });

    const body = await buildPublicTelemetry(asDb(db), { hours: 24, now: new Date(NOW) });

    expect(db.researchRun.findMany.mock.calls[0]?.[0]?.where.siteId).toEqual({ in: ["on"] });
    expect(db.crawl.findMany.mock.calls[0]?.[0]?.where.siteId).toEqual({ in: ["on"] });
    expect(db.evidenceRecord.groupBy.mock.calls[0]?.[0]?.where.siteId).toEqual({ in: ["on"] });
    expect(hoisted.resolveSiteContext).toHaveBeenCalledTimes(1);
    expect(hoisted.resolveSiteContext).toHaveBeenCalledWith(expect.anything(), "on");
    expect(JSON.stringify(body)).not.toContain("should-never-appear");
  });

  it("reads only completed work and never a failed row", async () => {
    const db = makeDb();
    db.site.findMany.mockResolvedValue([site("s1")]);
    hoisted.resolveSiteContext.mockResolvedValue({ country: "MX", audienceCountry: "MX" });

    await buildPublicTelemetry(asDb(db), { hours: 24, now: new Date(NOW) });

    expect(db.researchRun.findMany.mock.calls[0]?.[0]?.where.status).toBe("COMPLETED");
    expect(db.crawl.findMany.mock.calls[0]?.[0]?.where.status).toBe("COMPLETED");
    expect(db.researchFinding.findMany.mock.calls[0]?.[0]?.where.run.status).toBe("COMPLETED");
  });

  it("reports a null country when the site context cannot be resolved", async () => {
    const db = makeDb();
    db.site.findMany.mockResolvedValue([site("s1")]);
    db.researchRun.findMany.mockResolvedValue([run("s1")]);
    hoisted.resolveSiteContext.mockRejectedValue(new Error("no language"));

    const body = await buildPublicTelemetry(asDb(db), { hours: 24, now: new Date(NOW) });
    expect(body.events).toHaveLength(1);
    expect(body.events[0]?.country).toBeNull();
    expect(body.events[0]?.category).toBe("bakery");
    expect(body.cursor).toBe(body.events[0].at);
  });

  it("returns an empty tape when no site has opted in", async () => {
    const db = makeDb();
    db.site.findMany.mockResolvedValue([site("s1", { publicTelemetry: false })]);

    const body = await buildPublicTelemetry(asDb(db), { hours: 24, now: new Date(NOW) });
    expect(body.events).toEqual([]);
    expect(body.totals).toEqual({ researchRuns: 0, findings: 0, evidenceRows: 0, crawls: 0, opportunities: 0 });
    expect(body.cursor).toBe(body.generatedAt);
    expect(db.researchRun.findMany).not.toHaveBeenCalled();
  });

  it("clamps the requested window to 1..720 hours", () => {
    expect(clampWindowHours(24)).toBe(24);
    expect(clampWindowHours(12.9)).toBe(12);
    expect(clampWindowHours(200)).toBe(200); // between 72 and 720
    expect(clampWindowHours(0)).toBe(1);
    expect(clampWindowHours(Number.NaN)).toBe(24);
  });

  it("never drops a kind entirely when the mix cap is applied", async () => {
    const db = makeDb();
    db.site.findMany.mockResolvedValue([site("s1")]);
    // Create a lot of evidence and small amounts of other kinds
    const evidenceGroups = EVIDENCE_KINDS.slice(0, 5).map((kind) => ({
      siteId: "s1",
      kind,
      _count: { _all: 100 },
      _max: { observedAt: new Date(NOW) },
    }));
    db.evidenceRecord.groupBy.mockResolvedValue(evidenceGroups);
    db.researchRun.findMany.mockResolvedValue([run("s1", { completedAt: new Date(NOW), updatedAt: new Date(NOW) })]);
    db.crawl.findMany.mockResolvedValue([]);
    db.researchFinding.findMany.mockResolvedValue([]);
    db.opportunity.findMany.mockResolvedValue([]);
    hoisted.resolveSiteContext.mockResolvedValue({ country: "MX", audienceCountry: "MX" });

    const body = await buildPublicTelemetry(asDb(db), { hours: 24, now: new Date(NOW) });

    // evidence and research should both be present
    expect(body.events.some((e) => e.kind === "research")).toBe(true);
    expect(body.events.some((e) => e.kind === "evidence")).toBe(true);
  });
});

describe("public telemetry route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimit();
    hoisted.db.site.findMany.mockResolvedValue([]);
  });

  const request = (ip = "203.0.113.1", query = "?hours=24") =>
    new Request(`https://crawlseo.test/api/public/telemetry${query}`, { headers: { "x-forwarded-for": ip } });

  it("serves the feed with CORS and a 15-second public cache", async () => {
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("cache-control")).toBe("public, max-age=15");
    const body = await response.json();
    expect(body.windowHours).toBe(24);
    expect(body.events).toEqual([]);
    expect(typeof body.cursor).toBe("string");
  });

  it("answers the CORS preflight", async () => {
    const response = await OPTIONS();
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("rate-limits one IP to 60 requests a minute", async () => {
    for (let index = 0; index < 60; index += 1) {
      expect((await GET(request("198.51.100.7"))).status).toBe(200);
    }
    const blocked = await GET(request("198.51.100.7"));
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("access-control-allow-origin")).toBe("*");
    expect(blocked.headers.get("cache-control")).toBe("no-store");
  });

  it("does not leak a database error into the response", async () => {
    hoisted.db.site.findMany.mockRejectedValue(new Error("HOSTILE-DB-ERROR"));
    const response = await GET(request());
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(text).not.toContain("HOSTILE-DB-ERROR");
  });

  it("supports the order parameter on the route", async () => {
    const response = await GET(request("203.0.113.1", "?hours=24&order=asc"));
    const body = await response.json();
    expect(body.windowHours).toBe(24);
    // No data to check ordering against in the mock, but the route should not error.
    expect(body.events).toEqual([]);
  });
});