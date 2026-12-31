import { describe, expect, it, vi } from "vitest";

import {
  PLAN_SEARCH_BYTES_PER_SURFACE,
  readPlanSearchObservations,
} from "@/lib/research/search-observations";

const cutoff = new Date("2027-01-01T00:00:00.000Z");
const locale = "en:2840";

function evidence(
  id: string,
  observedAt: Date,
  payload: Record<string, unknown>,
) {
  const rawResponseId = `raw-${id}`;
  return {
    id,
    kind: "serp_snapshot",
    dimensions: { query: payload.query, locale, device: "desktop" },
    observedAt,
    rawResponseId,
    rawResponse: {
      id: rawResponseId,
      createdAt: observedAt,
      deliveredAt: observedAt,
      status: "succeeded",
      provider: "dataforseo",
      product: "serp",
      endpoint: "google/organic/live/advanced",
      locale,
      payload,
    },
  };
}

function reader(rows: ReturnType<typeof evidence>[]) {
  const findMany = vi.fn(async (args: { skip?: number; take?: number }) =>
    rows.slice(args.skip ?? 0, (args.skip ?? 0) + (args.take ?? rows.length)),
  );
  const client = { evidenceRecord: { findMany } };
  return {
    findMany,
    read: (projectId: string | null) =>
      readPlanSearchObservations(
        client as unknown as Parameters<typeof readPlanSearchObservations>[0],
        { siteId: "site-fixture", projectId, cutoff },
      ),
  };
}

describe("readPlanSearchObservations", () => {
  it("reads multiple pages newest-first and retains evidence and raw response IDs", async () => {
    const rows = Array.from({ length: 101 }, (_, index) => {
      const number = 101 - index;
      const observedAt = new Date(Date.UTC(2026, 11, 1, 0, 0, number));
      return evidence(`evidence-${number}`, observedAt, {
        query: `query ${number}`,
        peopleAlsoAsk: [{ question: `Question ${number}`, url: null }],
      });
    });
    const { read, findMany } = reader(rows);

    const result = await read("project-fixture");

    expect(findMany).toHaveBeenCalledTimes(2);
    expect(findMany.mock.calls.map(([args]) => args.skip)).toEqual([0, 100]);
    expect(findMany.mock.calls[0][0]).toMatchObject({
      orderBy: [{ observedAt: "desc" }, { id: "asc" }],
    });
    expect(result.items).toHaveLength(101);
    expect(result.items[0]).toMatchObject({
      evidenceId: "evidence-101",
      rawResponseId: "raw-evidence-101",
      query: "query 101",
      question: "Question 101",
    });
    expect(result.items.at(-1)).toMatchObject({
      evidenceId: "evidence-1",
      rawResponseId: "raw-evidence-1",
      query: "query 1",
    });
    expect(result.coverage).toMatchObject({
      rows: 101,
      excludedRows: 0,
      invalidItems: 0,
      omitted: { people_also_ask: 0, google_ai_overview: 0 },
      unavailable: false,
    });
  });

  it("bounds whole UTF-8 JSON lines independently for each surface and counts omitted items", async () => {
    const large = "界".repeat(7_000);
    const small = "最後の質問";
    const row = evidence("evidence-multibyte", new Date("2026-12-20T00:00:00.000Z"), {
      query: "fixture query",
      peopleAlsoAsk: [
        { question: large, url: null },
        { question: large, url: null },
        { question: small, url: null },
      ],
      aiOverviews: [
        { text: large, citations: [] },
        { text: large, citations: [] },
        { text: small, citations: [] },
      ],
    });
    const { read } = reader([row]);

    const result = await read("project-fixture");
    const paa = result.items.filter((item) => item.surface === "people_also_ask");
    const ai = result.items.filter((item) => item.surface === "google_ai_overview");

    expect(paa.map((item) => item.question)).toEqual([large, small]);
    expect(ai.map((item) => item.answer)).toEqual([large, small]);
    expect(result.coverage.omitted).toEqual({ people_also_ask: 1, google_ai_overview: 1 });
    for (const surface of ["people_also_ask", "google_ai_overview"] as const) {
      const items = result.items.filter((item) => item.surface === surface);
      const byteCount = items.reduce((total, item) => total + Buffer.byteLength(JSON.stringify(item)) + 1, 0);
      expect(byteCount).toBeLessThanOrEqual(PLAN_SEARCH_BYTES_PER_SURFACE);
      expect(Buffer.byteLength(JSON.stringify(items[0])) + 1).toBeLessThanOrEqual(PLAN_SEARCH_BYTES_PER_SURFACE);
    }
    expect(paa[0]).toMatchObject({ evidenceId: "evidence-multibyte", rawResponseId: "raw-evidence-multibyte" });
  });

  it("returns unavailable without querying when project scope is absent", async () => {
    const { read, findMany } = reader([]);

    const result = await read(null);

    expect(result).toEqual({
      items: [],
      coverage: {
        rows: 0,
        excludedRows: 0,
        invalidItems: 0,
        omitted: { people_also_ask: 0, google_ai_overview: 0 },
        unavailable: true,
      },
    });
    expect(findMany).not.toHaveBeenCalled();
  });
});
