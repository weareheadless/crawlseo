import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  connect: vi.fn(), disconnect: vi.fn(), pipeline: vi.fn(), bundle: vi.fn(), load: vi.fn(),
  opportunities: vi.fn(), weekly: vi.fn(), writeFile: vi.fn(),
}));
vi.mock("@next/env", () => ({ loadEnvConfig: mocks.load }));
vi.mock("@prisma/client", () => ({
  PrismaClient: class {
    constructor() { mocks.connect(); }
    $disconnect = mocks.disconnect;
    site = { findUnique: vi.fn().mockResolvedValue({ id: "site-a", domain: "site.example", projectId: "project-a", retiredAt: null }) };
  },
}));
vi.mock("@/lib/research/monthly-bundle", () => ({ runMonthlyBundle: mocks.bundle, BundleError: class extends Error {} }));
vi.mock("@/lib/research/pipeline", () => ({ runResearchPipeline: mocks.pipeline }));
vi.mock("@/lib/research/opportunities-stage", () => ({ runOpportunitiesStage: mocks.opportunities }));
vi.mock("@/lib/research/weekly-refresh", () => ({
  runWeeklyRefresh: mocks.weekly,
  renderWeeklyReport: () => "weekly report",
}));
vi.mock("node:fs/promises", () => ({ writeFile: mocks.writeFile }));

import { main as bundle } from "../scripts/research-bundle";
import { main as pipeline } from "../scripts/research-pipeline";
import { main as opportunities } from "../scripts/research-opportunities";
import { main as weekly } from "../scripts/research-weekly";

const initialExitCode = process.exitCode;
const execute = ["--site", "site-a", "--month=2026-11", "--execute", "--approval", " owner-ref ", "--json"];

function bundleResult(overrides: Record<string, unknown> = {}) {
  return {
    status: "completed",
    exitCode: 0,
    runId: "bundle-run",
    totalCostMicros: 1_250_000,
    paidCalls: 2,
      sections: [
        {
          name: "keyword_metrics", status: "stored", stored: 2, reused: 0,
          costMicros: 1_250_000, uncertainMicros: 1_000_000,
        },
        {
          name: "serp_snapshots", status: "stored", stored: 1, reused: 0,
          costMicros: 700_000, uncertainMicros: 700_000,
      },
    ],
    receipt: {
      runId: "bundle-run", status: "COMPLETED", idempotencyKey: "monthly:key", month: "2026-11",
      costMicros: 1_250_000, completedAt: "2026-11-30T00:00:00Z", sourceCount: 0,
      report: { bundle: { status: "COMPLETED", month: "2026-11", actualMicros: null, committedMicros: 1_250_000, uncertainMicros: 1_000_000 } },
    },
    plan: {
      domain: "site.example", siteId: "site-a", month: "2026-11", idempotencyKey: "monthly:key",
      locale: { languageCode: "en", locationCode: 2840, marketSource: "site" },
      existingRun: null, credentials: true,
      budget: { period: "2026-11", allowanceMicros: 10_000_000, committedMicros: 0, remainingMicros: 10_000_000 },
      caps: { keywordQueries: 0, discoverySeeds: 0, serpQueries: 0, aeoQuestions: 0, newsItems: 0, capMicros: 2_000_000 },
      coverage: { keywordQueriesAvailable: 0, unmeasuredKeywordQueries: 0, keywordQueriesOmitted: 0, serpQueriesOmitted: 0, discoverySeedsOmitted: 0, queriesDroppedTooLong: 0 },
      selected: { keywordQueries: [], discoverySeeds: [], serpQueries: [], aeoQuestions: [], newsQueries: [] },
      reuse: { keywordQueries: [], discoverySources: [], serpQueries: [], aeoQuestions: [] },
      paidCalls: [], estimatedMicros: 0, storage: [], warnings: [],
    },
    ...overrides,
  };
}

beforeEach(() => {
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
  mocks.pipeline.mockResolvedValue({ stages: [{ status: "completed" }] });
  mocks.bundle.mockResolvedValue({ exitCode: 0 });
  mocks.opportunities.mockImplementation(async (_db, input) => {
    if (input.mode === "dry-run") return { status: "skipped", runId: "map-a", detail: "dry run", proposals: [] };
    await input.reports?.write("default.md", "report body");
    return { status: "completed", runId: "run-a", detail: "done", proposals: [] };
  });
  mocks.weekly.mockResolvedValue({
    status: "completed", runId: "run-w", week: "2026-W48", queries: [],
    evidence: { crawl: 0, gsc: 0, knowledge: 0, questionCoverage: 0 },
    news: { fetched: 0, stored: 0, omitted: 0, items: [] },
    gaps: [], evidenceSelection: { notes: [], truncations: [] },
    timely: { proposals: [], stored: 0, dropped: [], rejected: [], errors: [], truncations: [], undecided: [], expired: 0, superseded: 0, reason: null },
  });
});
afterEach(() => {
  process.exitCode = initialExitCode;
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe.each([{ name: "bundle", run: bundle }, { name: "pipeline", run: pipeline }])("$name authority", ({ run }) => {
  it.each([
    ["missing mode", ["--site", "site-a"]],
    ["both modes", [...execute, "--dry-run"]],
    ["missing approval", ["--site", "site-a", "--execute"]],
    ["empty approval", ["--site", "site-a", "--execute", "--approval=  "]],
    ["duplicate approval", [...execute, "--approval=other"]],
    ["unknown flag", [...execute, "--resum"]],
    ["missing site", ["--dry-run"]],
    ["two sites", [...execute, "--site=other"]],
  ] as const)("rejects %s before opening a connection", async (_, args) => {
    await expect(run([...args])).rejects.toThrow();
    expect(mocks.load).not.toHaveBeenCalled();
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(mocks.bundle).not.toHaveBeenCalled();
    expect(mocks.pipeline).not.toHaveBeenCalled();
  });

  it("forwards a preview without purchase or resume authority", async () => {
    await run(["--site=site-a", "--dry-run", "--json"]);
    const input = (run === bundle ? mocks.bundle : mocks.pipeline).mock.calls[0][1];
    expect(input).toMatchObject({ mode: "dry-run", siteId: "site-a", approval: undefined });
    expect(run === bundle ? input.resume : input.refreshBundle).toBe(false);
    expect(mocks.disconnect).toHaveBeenCalledOnce();
  });
});

it("passes bundle resume, locale, budget and the explicit reference", async () => {
  await bundle([...execute, "--resume", "--cap-usd=0.08", "--language=fr", "--country=FR"]);
  expect(mocks.bundle.mock.calls[0][1]).toMatchObject({
    mode: "execute", month: "2026-11", siteId: "site-a", approval: "owner-ref", resume: true,
    caps: { capMicros: 80_000 }, language: "fr", country: "FR",
  });
});

describe("monthly bundle cost output", () => {
  it("includes reused discovery-product count in the plan reuse summary", async () => {
    const planned = bundleResult({
      status: "planned",
      plan: {
        ...bundleResult().plan,
        reuse: {
          keywordQueries: [],
          discoverySources: [
            { seed: "first seed", product: "keyword_related" },
            { seed: "second seed", product: "keyword_suggestions" },
          ],
          serpQueries: [],
          aeoQuestions: [],
        },
      },
    });
    mocks.bundle.mockResolvedValueOnce(planned);
    await bundle(["--site=site-a", "--month=2026-11", "--dry-run"]);
    const output = vi.mocked(process.stdout.write).mock.calls.map(([value]) => String(value)).join("");
    expect(output).toContain("reuse: keywords 0 · discovery products 2 · serp 0 · aeo 0");
  });

  it("distinguishes unknown actual cost from committed and uncertain amounts in fresh text", async () => {
    mocks.bundle.mockResolvedValueOnce(bundleResult());
    await bundle(["--site=site-a", "--month=2026-11", "--execute", "--approval=ref"]);
    const output = vi.mocked(process.stdout.write).mock.calls.map(([value]) => String(value)).join("");
    expect(output).toContain("cost: actual unknown · committed $1.250000 · uncertain $1.000000");
    expect(output).toContain("keyword_metrics: stored · stored 2 · reused 0 · actual unknown · committed $1.250000 · uncertain $1.000000");
    expect(output).toContain("serp_snapshots: stored · stored 1 · reused 0 · actual unknown · committed $0.700000 · uncertain $0.700000");
    expect(output).not.toContain("committed $2.250000");
    expect(output).not.toContain("committed $1.400000");
    expect(output).not.toContain("cost: $0.000000");
  });

  it("prints known zero and legacy known stored receipts without treating them as unknown", async () => {
    mocks.bundle.mockResolvedValueOnce(bundleResult({
      status: "existing",
      sections: [],
      totalCostMicros: 0,
      paidCalls: 0,
      receipt: {
        runId: "old", status: "COMPLETED", idempotencyKey: "monthly:key", month: "2026-11",
        costMicros: 0, completedAt: null, sourceCount: 0,
        report: { bundle: { status: "COMPLETED", month: "2026-11", actualMicros: 0, paidCalls: 0 } },
      },
    }));
    await bundle(["--site=site-a", "--month=2026-11", "--execute", "--approval=ref"]);
    const output = vi.mocked(process.stdout.write).mock.calls.map(([value]) => String(value)).join("");
    expect(output).toContain("actual $0.000000 · paid calls 0");
    expect(output).toContain("no paid calls were made");
  });

  it("does not invent a stored commitment when actual cost is explicitly unknown", async () => {
    mocks.bundle.mockResolvedValueOnce(bundleResult({
      status: "existing",
      sections: [],
      receipt: {
        runId: "old-unknown", status: "PARTIAL", idempotencyKey: "monthly:key", month: "2026-11",
        costMicros: 0, completedAt: null, sourceCount: 0,
        report: { bundle: { status: "PARTIAL", month: "2026-11", actualMicros: null, sections: [] } },
      },
    }));
    await bundle(["--site=site-a", "--month=2026-11", "--execute", "--approval=ref"]);
    const output = vi.mocked(process.stdout.write).mock.calls.map(([value]) => String(value)).join("");
    expect(output).toContain("actual unknown · committed unknown · uncertain $0.000000");
    expect(output).not.toContain("stored bundle: PARTIAL · month 2026-11 · actual unknown · committed $0.000000");
  });

  it("prints mixed and wholly uncertain section charges as unknown for a reused receipt", async () => {
    mocks.bundle.mockResolvedValueOnce(bundleResult({
      status: "existing",
      totalCostMicros: 1_950_000,
      sections: [
        { name: "keyword_metrics", status: "stored", stored: 2, reused: 0, costMicros: 1_250_000, uncertainMicros: 1_000_000 },
        { name: "serp_snapshots", status: "stored", stored: 1, reused: 0, costMicros: 700_000, uncertainMicros: 700_000 },
      ],
      receipt: {
        runId: "prior", status: "PARTIAL", idempotencyKey: "monthly:key", month: "2026-11",
        costMicros: 1_950_000, completedAt: null, sourceCount: 0,
        report: {
          bundle: {
            status: "PARTIAL", month: "2026-11", actualMicros: null,
            committedMicros: 1_950_000, uncertainMicros: 1_700_000,
          },
          sections: [
            { name: "keyword_metrics", status: "stored", stored: 2, reused: 0, costMicros: 1_250_000, uncertainMicros: 1_000_000 },
            { name: "serp_snapshots", status: "stored", stored: 1, reused: 0, costMicros: 700_000, uncertainMicros: 700_000 },
          ],
        },
      },
    }));
    await bundle(["--site=site-a", "--month=2026-11", "--execute", "--approval=ref"]);
    const output = vi.mocked(process.stdout.write).mock.calls.map(([value]) => String(value)).join("");
    expect(output).toContain("keyword_metrics: stored · stored 2 · reused 0 · actual unknown · committed $1.250000 · uncertain $1.000000");
    expect(output).toContain("serp_snapshots: stored · stored 1 · reused 0 · actual unknown · committed $0.700000 · uncertain $0.700000");
    expect(output).not.toContain("committed $2.250000");
    expect(output).not.toContain("committed $1.400000");
  });

  it("keeps JSON output as the raw result, including nullable actual cost", async () => {
    const result = bundleResult();
    mocks.bundle.mockResolvedValueOnce(result);
    await bundle(["--site=site-a", "--month=2026-11", "--execute", "--approval=ref", "--json"]);
    expect(String(vi.mocked(process.stdout.write).mock.calls.at(-1)?.[0])).toBe(`${JSON.stringify(result, null, 2)}\n`);
  });
});

it.each([
  ["--refresh", true, false, false, false],
  ["--refresh-bundle", false, true, false, false],
  ["--refresh-job-map", false, false, true, false],
  ["--allow-partial", false, false, false, true],
] as const)("keeps %s independent from the other permissions", async (arg, refresh, refreshBundle, refreshJobMap, allowPartial) => {
  await pipeline([...execute, arg]);
  expect(mocks.pipeline.mock.calls[0][1]).toMatchObject({
    mode: "execute", approval: "owner-ref", refresh, refreshBundle, refreshJobMap, allowPartial,
  });
});

it("rejects cross-command options", async () => {
  await expect(pipeline([...execute, "--resume"])).rejects.toThrow();
  await expect(bundle([...execute, "--refresh-bundle"])).rejects.toThrow();
  await expect(weekly(["--site=x", "--dry-run", "--month=2026-11"])).rejects.toThrow();
  expect(mocks.connect).not.toHaveBeenCalled();
});

describe("monthly opportunities CLI", () => {
  it("requires approval for execute and preserves explicit partial permission", async () => {
    await expect(opportunities(["--site=x", "--execute"])).rejects.toThrow(/approval/);
    expect(mocks.connect).not.toHaveBeenCalled();
    await opportunities(["--site=x", "--month=2026-11", "--execute", "--approval=ref", "--allow-partial", "--json"]);
    expect(mocks.opportunities.mock.calls[0][1]).toMatchObject({
      mode: "execute", month: "2026-11", approval: "ref", allowPartial: true,
    });
  });

  it("dry run writes no report; execute keeps custom output and reports the actual path", async () => {
    await opportunities(["--site=x", "--dry-run", "--json"]);
    expect(mocks.writeFile).not.toHaveBeenCalled();
    expect(String(vi.mocked(process.stdout.write).mock.calls.at(-1)?.[0])).toContain('"status": "planned"');
    await opportunities(["--site=x", "--execute", "--approval=ref", "--out=custom/report.md", "--json"]);
    expect(mocks.writeFile).toHaveBeenCalledWith("custom/report.md", expect.any(String), "utf8");
    expect(String(vi.mocked(process.stdout.write).mock.calls.at(-1)?.[0])).toContain('"reportPath": "custom/report.md"');
  });

  it("includes the actual report path on failed partial output and uses exit code 4", async () => {
    mocks.opportunities.mockImplementationOnce(async (_db, input) => {
      await input.reports?.write("default.md", "report body");
      return { status: "failed", runId: "run-f", detail: "incomplete", proposals: [] };
    });
    await opportunities(["--site=x", "--execute", "--approval=ref", "--json"]);
    expect(String(vi.mocked(process.stdout.write).mock.calls.at(-1)?.[0])).toContain('"reportPath": "docs/default.md"');
    expect(process.exitCode).toBe(4);
  });
});

describe("weekly CLI", () => {
  it("allows an approval-free free sweep and writes no report for dry run", async () => {
    await weekly(["--site=x", "--dry-run", "--json"]);
    expect(mocks.weekly.mock.calls[0][1]).toMatchObject({ mode: "dry-run", approval: undefined });
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });

  it("writes execute reports to the requested path and includes that path in JSON", async () => {
    await weekly(["--site=x", "--execute", "--out=weekly.md", "--json"]);
    expect(mocks.writeFile).toHaveBeenCalledWith("weekly.md", "weekly report", "utf8");
    expect(String(vi.mocked(process.stdout.write).mock.calls.at(-1)?.[0])).toContain('"reportPath": "weekly.md"');
  });

  it("preserves partial status as exit code 4", async () => {
    mocks.weekly.mockResolvedValueOnce({
      status: "partial", runId: "run-partial", week: "2026-W48", queries: [],
      evidence: { crawl: 0, gsc: 0, knowledge: 0, questionCoverage: 0 },
      news: { fetched: 0, stored: 0, omitted: 0, items: [] },
      gaps: [], evidenceSelection: { notes: [], truncations: [] },
      timely: { proposals: [], stored: 0, dropped: [], rejected: [], errors: [], truncations: [], undecided: [], expired: 0, superseded: 0, reason: null },
    });
    await weekly(["--site=x", "--execute"]);
    expect(process.exitCode).toBe(4);
  });
});
