import { afterEach, expect, it, vi } from "vitest";
import type { ChatJsonInput } from "@/lib/ai/chat";
import { opportunitySession, type Snapshot } from "@/lib/research/opportunity-session";

const snapshot: Snapshot = {
  context: { pages: 1, search: 0, totals: 1, ga4: 0, work: 0, competition: 0, research: 0, earlierSearch: 1,
    priorReviews: [{ id: "old" }] },
  pages: [{ id: "crawl:record-9", url: "https://example.test/path" }],
  search: [], totals: [{ id: "period" }], ga4: [], work: [], competition: [], research: [],
  earlierSearch: [{ id: "gsc:older-7", query: "sample query" }],
};
const report = (...sources: string[]) => ({
  notes: "Reviewed the available evidence",
  findings: [{ observation: "Observed", implication: "Worth assessing", uncertainty: "Limited", sources }],
});
const last = (input: ChatJsonInput) => JSON.parse(input.messages!.at(-1)!.content);
afterEach(() => vi.unstubAllEnvs());

it("names every invalid citation and lets the investigator inspect exact current IDs before its one correction", async () => {
  vi.stubEnv("AI_GATEWAY_URL", "https://gateway.invalid");
  vi.stubEnv("AI_GATEWAY_TOKEN", "test");
  const invalid = report("pages:https://example.test/path", "search:gsc:older-7", "priorReviews:old");
  const accepted = report("pages:crawl:record-9", "earlierSearch:gsc:older-7");
  let step = 0;
  const infer = vi.fn(async (input: ChatJsonInput) => {
    switch (step++) {
      case 0:
        expect(input.messages![0].content).toContain("Cite original collection:id observations.");
        return { read: { collection: "pages", contains: "/path" } };
      case 1:
        expect(last(input).content).toContain('"id":"crawl:record-9"');
        return invalid;
      case 2:
        expect(last(input).instruction).toContain('fields:["id"]');
        expect(last(input)).toMatchObject({
          contractError: 'Unknown observation: "pages:https://example.test/path" at findings[0].sources[0]; ' +
            '"search:gsc:older-7" at findings[0].sources[1]; "priorReviews:old" at findings[0].sources[2]',
          readsLeft: expect.any(Number),
          instruction: expect.stringContaining("do not guess a replacement"),
        });
        return { read: { collection: "earlierSearch", contains: "sample query", fields: ["id"] } };
      case 3:
        expect(last(input)).toMatchObject({ content: '{"id":"gsc:older-7"}', remainingUnits: 0 });
        return accepted;
      default:
        throw new Error("Unexpected inference after correction");
    }
  });
  const record = vi.fn();
  await expect(opportunitySession(snapshot, undefined, record, infer, { investigate: "search" })).resolves.toEqual(accepted);
  expect(record.mock.calls.filter(([event]) => event.correction)).toHaveLength(1);
});

it("rejects a repeated invalid report without a further correction or weakening the evidence check", async () => {
  vi.stubEnv("AI_GATEWAY_URL", "https://gateway.invalid");
  vi.stubEnv("AI_GATEWAY_TOKEN", "test");
  const infer = vi.fn().mockResolvedValue(report("totals:period", "context"));
  const record = vi.fn();
  const reason = 'Unknown observation: "totals:period" at findings[0].sources[0]; "context" at findings[0].sources[1]';
  await expect(opportunitySession(snapshot, undefined, record, infer, { investigate: "analytics" })).rejects.toThrow(reason);
  expect(infer).toHaveBeenCalledTimes(2);
  expect(record.mock.calls.filter(([event]) => event.correction)).toEqual([[{ turn: 0, correction: reason }]]);
  expect(record).toHaveBeenCalledWith({ turn: 1, rejection: reason });
});
