import { expect, it, vi, afterEach } from "vitest";
import { excerpt, opportunitySession, type Snapshot } from "@/lib/research/opportunity-session";

afterEach(() => vi.unstubAllEnvs());
it("retains the original defect and permits one contract correction", async () => {
  vi.stubEnv("AI_GATEWAY_URL", "https://gateway.invalid");
  vi.stubEnv("AI_GATEWAY_TOKEN", "test");
  const record = vi.fn();
  const infer = vi.fn().mockResolvedValue({ notes: "Missing output" });
  await expect(opportunitySession(snapshot, undefined, record, infer)).rejects.toThrow();
  expect(infer).toHaveBeenCalledTimes(2);
  expect(record.mock.calls[0][0]).toMatchObject({ output: { notes: "Missing output" } });
  expect(record.mock.calls[1][0].correction).toBeTruthy();
});
const snapshot: Snapshot = {
  context: { pages: 1, search: 0, competition: 0, research: 0, work: 0, totals: 0, ga4: 0 },
  pages: [{ id: "p", text: "abc".repeat(5000) }], search: [], competition: [], research: [], work: [], totals: [], ga4: [],
};
it("reconstructs the full original record across excerpt boundaries", () => {
  const first = excerpt(snapshot, { collection: "pages", contains: "ABC", offset: 0 });
  const second = excerpt(snapshot, { collection: "pages", contains: "ABC", offset: first.content.length });
  expect(first.remainingUnits).toBe(second.content.length);
  expect(JSON.parse(first.content + second.content)).toEqual(snapshot.pages[0]);
});
it("leaves reads optional, records coverage and separates a hold from failure", async () => {
  vi.stubEnv("AI_GATEWAY_URL", "https://gateway.invalid");
  vi.stubEnv("AI_GATEWAY_TOKEN", "test");
  const record = vi.fn();
  const hold = { notes: "Wait", opportunities: [] };
  const infer = vi.fn().mockResolvedValueOnce({ read: { collection: "pages", offset: 0 } })
    .mockResolvedValueOnce(hold).mockResolvedValueOnce({ priorities: [], assessment: "Agree" });
  expect(await opportunitySession(snapshot, undefined, record, infer)).toEqual(hold);
  expect(record.mock.calls[0][0].read.remainingUnits).toBeGreaterThan(0);
  expect(await opportunitySession(snapshot, hold, record, infer)).toMatchObject({ priorities: [] });
  expect(infer.mock.calls[2][0].messages).toHaveLength(2);
  expect(infer.mock.calls[2][0].chain[0].model).toBe("gpt-6.2-sol");
  await expect(opportunitySession(snapshot, undefined, record, vi.fn().mockRejectedValue(new Error("offline")))).rejects.toThrow("offline");
});
