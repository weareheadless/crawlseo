import { describe, expect, it } from "vitest";

import { BUNDLE_RECEIPT_MAX_BYTES, receiptFromRun } from "@/lib/research/monthly-bundle";

const run = (report: unknown) => ({
  id: "run-receipt-1",
  status: "PARTIAL",
  idempotencyKey: "monthly:site-1:2026-11",
  costMicros: 84_000,
  completedAt: "2026-11-30T12:00:00.000Z",
  sourceCount: 12,
  brief: { month: "2026-11" },
  report,
});

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

describe("bounded bundle receipts", () => {
  it("reports how many deferred forms remain in the full report", () => {
    const researchDeferred = Array.from({ length: 1500 }, (_, i) =>
      ({ query: `query ${i}`, reason: "no_approved_topic_claim" }));
    const receipt = receiptFromRun(run({ researchDeferred }));
    expect(bytes(receipt)).toBeLessThanOrEqual(BUNDLE_RECEIPT_MAX_BYTES);
    expect(receipt.report).toMatchObject({
      completeReportRunId: "run-receipt-1", researchDeferredOmitted: researchDeferred.length,
    });
  });

  it("counts the linked history written by real resumes and retains the original selection in storage", () => {
    const original = { selected: { keywordQueries: ["original"] }, previousAttempt: null };
    const report = {
      previousAttempt: { previousAttempt: original },
      bundle: { committedMicros: 2, uncertainMicros: 1, actualMicros: null, paidCalls: 3 },
      sections: [{ name: "計".repeat(30_000) }],
    };
    const receipt = receiptFromRun(run(report));
    expect(bytes(receipt)).toBeLessThanOrEqual(BUNDLE_RECEIPT_MAX_BYTES);
    expect(receipt.report).toMatchObject({
      bundle: report.bundle, omittedFieldCounts: { previousAttempts: 2 }, omittedSections: 1,
    });
    expect(report.previousAttempt.previousAttempt.selected.keywordQueries).toEqual(["original"]);
  });

  it.each(["x".repeat(70_000), ["x".repeat(70_000)]])("bounds non-object stored reports", (report) => {
    const receipt = receiptFromRun(run(report));
    expect(bytes(receipt)).toBeLessThanOrEqual(BUNDLE_RECEIPT_MAX_BYTES);
    expect(receipt.report).toMatchObject({ receiptSummary: true, omittedFieldCounts: { report: 1 } });
  });

  it("discloses omitted oversized optional fields and keeps the full report address", () => {
    const receipt = receiptFromRun({ ...run(null), brief: { month: "月".repeat(30_000) } });
    expect(bytes(receipt)).toBeLessThanOrEqual(BUNDLE_RECEIPT_MAX_BYTES);
    expect(receipt.report).toMatchObject({ completeReportRunId: "run-receipt-1", omittedReceiptFields: ["month"] });
  });

  it("preserves the legacy shape when the stored report is small", () => {
    const report = { bundle: { month: "2026-11", committedMicros: 84_000 }, selected: { keywordQueries: ["lampes"] } };
    const receipt = receiptFromRun(run(report));

    expect(receipt.report).toBe(report);
    expect(receipt).toMatchObject({ runId: "run-receipt-1", month: "2026-11", report });
    expect(bytes(receipt)).toBeLessThanOrEqual(BUNDLE_RECEIPT_MAX_BYTES);
  });

  it("bounds multibyte reports and preserves accounting, coverage, and section summaries", () => {
    const report = {
      previousAttempt: Array.from({ length: 8 }, (_, index) => ({ attempt: index, detail: "前回の詳細".repeat(5_000) })),
      bundle: {
        month: "2026-11", status: "PARTIAL", estimatedMicros: 100_000, actualMicros: null,
        committedMicros: 84_000, uncertainMicros: 4_000, paidCalls: 7,
        attemptMicros: 20_000, attemptPaidCalls: 2,
      },
      coverage: { queriesMeasured: 14, queriesUnmeasured: 3, provider: "詳細".repeat(20_000) },
      sections: [{
        name: "keywords", status: "partial", stored: 14, reused: 2, costMicros: 84_000,
        uncertainMicros: 4_000, paidCalls: 7, detail: "詳細".repeat(20_000), evidenceIds: ["evidence-1"],
      }],
      selected: { keywordQueries: ["lampes"] },
    };

    const receipt = receiptFromRun(run(report));
    const summary = receipt.report as {
      receiptSummary: boolean;
      completeReportRunId: string;
      omittedCount: number;
      omittedFieldCounts: Record<string, number>;
      bundle: Record<string, unknown>;
      coverage: Record<string, unknown>;
      sections: Array<Record<string, unknown>>;
    };
    expect(bytes(receipt)).toBeLessThanOrEqual(BUNDLE_RECEIPT_MAX_BYTES);
    expect(summary).toMatchObject({
      receiptSummary: true,
      completeReportRunId: "run-receipt-1",
      bundle: { committedMicros: 84_000, uncertainMicros: 4_000, paidCalls: 7, attemptPaidCalls: 2 },
      coverage: { queriesMeasured: 14, queriesUnmeasured: 3 },
    });
    expect(summary.omittedCount).toBeGreaterThan(0);
    expect(summary.omittedFieldCounts).toMatchObject({ previousAttempts: 8, coverage: 1, report: 2 });
    expect(summary.sections[0]).toMatchObject({ name: "keywords", stored: 14, omittedFieldCount: 2 });
  });

  it("summarizes repeated attempts without changing the stored report or its accounting", () => {
    const previousAttempt = Array.from({ length: 6 }, (_, index) => ({
      runId: `earlier-run-${index}`,
      report: { detail: "測定結果".repeat(6_000) },
    }));
    const report = {
      previousAttempt,
      bundle: { committedMicros: 120_000, uncertainMicros: 10_000, paidCalls: 9, attemptMicros: 20_000, attemptPaidCalls: 1 },
      coverage: { queried: 8, omitted: 2 },
      sections: [{ name: "serp", status: "partial", stored: 3, reused: 1, costMicros: 120_000, detail: "結果".repeat(15_000) }],
    };
    const before = JSON.stringify(report);

    const receipt = receiptFromRun(run(report));
    const summary = receipt.report as { bundle: Record<string, unknown>; omittedFieldCounts: Record<string, number> };

    expect(bytes(receipt)).toBeLessThanOrEqual(BUNDLE_RECEIPT_MAX_BYTES);
    expect(summary.bundle).toMatchObject({
      committedMicros: 120_000,
      uncertainMicros: 10_000,
      paidCalls: 9,
      attemptMicros: 20_000,
      attemptPaidCalls: 1,
    });
    expect(summary.omittedFieldCounts.previousAttempts).toBe(6);
    expect(JSON.stringify(report)).toBe(before);
  });
});
