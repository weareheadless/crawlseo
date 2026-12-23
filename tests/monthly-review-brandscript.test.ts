import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  order: [] as string[],
  draft: vi.fn(),
  buildBrief: vi.fn(),
  runAnalyst: vi.fn(),
  save: vi.fn(),
}));

vi.mock("@/lib/brandscript/draft", () => ({
  draftBrandscriptForSite: (input: unknown) => {
    calls.order.push("draft");
    return calls.draft(input);
  },
}));
vi.mock("@/lib/site/brief", () => ({
  buildSiteBrief: (db: unknown, siteId: string) => {
    calls.order.push("inputs");
    return calls.buildBrief(db, siteId);
  },
}));
vi.mock("@/lib/reports/monthly-site-review-pack", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/reports/monthly-site-review-pack")>();
  return {
    ...actual,
    buildMonthlyReviewPack: vi.fn(async () => ({
      schema_version: 1,
      cutoff: "2026-12-17",
      period: { start: "2025-09-01", end: "2026-12-17", months: [] },
      citations: {},
    })),
  };
});
vi.mock("@/lib/ai/provider-chain", () => ({
  analystLlmChainConfigs: () => [{ provider: "fixture", model: "fixture-model" }],
}));
vi.mock("@/lib/reports/monthly-review-analyst", () => ({
  ANALYST_PROMPT_CHAR_LIMIT: 700_000,
  runMonthlyReview: (input: unknown) => {
    calls.order.push("analyst");
    return calls.runAnalyst(input);
  },
}));
vi.mock("@/lib/reports/monthly-review-store", () => ({
  saveMonthlyReview: (input: unknown) => calls.save(input),
}));

import { runMonthlySiteReview } from "@/lib/reports/monthly-review-run";

function fakeDb() {
  return {
    site: {
      findUnique: vi.fn(async () => ({ id: "site-1", domain: "example.test", projectId: "project-1" })),
    },
    opportunity: { findMany: vi.fn(async () => []) },
  };
}

const brief = {
  siteId: "site-1",
  projectId: "project-1",
  domain: "example.test",
  language: "en",
  country: null,
  market: null,
  audienceMarket: null,
  audienceCountry: null,
  audience: null,
  topics: [],
  goals: [],
  facts: [],
  unconfirmedFacts: [],
  withheldFields: [],
};

const analystResult = {
  status: "failed",
  review: null,
  raw: null,
  issues: [{ path: "run", message: "fixture" }],
  spend: { toolCalls: 0, paidCalls: 0, costMicros: 0 },
  usage: { promptTokens: 0, completionTokens: 0, costMicros: 0 },
  promptChars: 0,
  turns: 0,
  model: "fixture-model",
  provider: "fixture",
};

const draftResult = {
  status: "drafted",
  reason: null,
  documentId: "business-project-1",
  revision: 2,
  written: true,
  brandscript: { oneLiner: "Lamps.", segments: [] },
  provenanceNote: null,
  directCtaOwnerDeclared: true,
  droppedProofLines: [],
  issues: [],
  model: "deepseek-v4.1-flash",
  provider: "OPENCODE",
  usage: { promptTokens: 1, completionTokens: 1, costMicros: 1 },
  truncations: [],
  inputsSummary: null,
};

beforeEach(() => {
  calls.order.length = 0;
  calls.draft.mockReset();
  calls.buildBrief.mockReset();
  calls.runAnalyst.mockReset();
  calls.save.mockReset();
  calls.draft.mockResolvedValue(draftResult);
  calls.buildBrief.mockResolvedValue(brief);
  calls.runAnalyst.mockResolvedValue(analystResult);
});

describe("monthly review brandscript trigger", () => {
  it("drafts a brandscript before the analyst runs when saving is enabled", async () => {
    const outcome = await runMonthlySiteReview({
      db: fakeDb() as never,
      siteId: "site-1",
      cutoff: new Date("2026-12-17T23:59:59.999Z"),
      save: true,
    });

    expect(calls.draft).toHaveBeenCalledWith({
      db: expect.anything(),
      siteId: "site-1",
      dryRun: false,
      force: false,
    });
    expect(calls.order.slice(0, 2)).toEqual(["draft", "inputs"]);
    expect(calls.order.indexOf("draft")).toBeLessThan(calls.order.indexOf("analyst"));
    expect(outcome.brandscriptDraft).toEqual(draftResult);
  });

  it("does not draft when saving is off (replay/no-write mode)", async () => {
    const outcome = await runMonthlySiteReview({
      db: fakeDb() as never,
      siteId: "site-1",
      cutoff: new Date("2026-12-17T23:59:59.999Z"),
      save: false,
    });
    expect(calls.draft).not.toHaveBeenCalled();
    expect(outcome.brandscriptDraft).toBeNull();
  });

  it("continues the analyst when drafting fails", async () => {
    calls.draft.mockRejectedValue(new Error("model unavailable"));
    const outcome = await runMonthlySiteReview({
      db: fakeDb() as never,
      siteId: "site-1",
      cutoff: new Date("2026-12-17T23:59:59.999Z"),
      save: true,
    });
    expect(calls.runAnalyst).toHaveBeenCalled();
    expect(outcome.brandscriptDraft?.status).toBe("failed");
    expect(outcome.brandscriptDraft?.reason).toContain("model unavailable");
  });
});
