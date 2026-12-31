import { expect, it } from "vitest";
import { checkReview, checkSubmission } from "@/lib/research/opportunity-review";
import { queryPageTotals } from "@/lib/research/query-page-totals";

const proposal = { title: "T", case: "C", change: "A", measure: "M", uncertainty: "U", sources: ["pages:a"] };
const references = new Set(["context", "pages:a"]);
const check = (...opportunities: unknown[]) => checkSubmission({ notes: "Coverage", opportunities }, references);
const review = (...priorities: number[]) => ({ assessment: "Review", priorities });

it("requires a distinct observation and owner role for new director recommendations", () => {
  const complete = { ...proposal, observation: "Two requests", ownerRole: "Confirm dates before booking" };
  const { entries } = checkSubmission({ notes: "Review", opportunities: [
    proposal, { ...complete, ownerRole: " " }, { ...complete, observation: "" }, complete,
  ] }, references, true);
  expect(entries.slice(0, 3).every(entry => entry.errors?.length)).toBe(true);
  expect(entries[3].opportunity).toEqual(complete);
  expect(check(complete).entries[0].opportunity).toEqual(complete);
});

it("keeps exact query and URL identities, observed days and impression-weighted positions", () => {
  const row = { query: "a+b", page: "/a", clicks: 0, impressions: 2, position: 10, date: new Date("2026-01-01Z") };
  const totals = queryPageTotals([
    { ...row, id: "a" }, { ...row, id: "b", clicks: 1, impressions: 6, position: 2 },
    { ...row, id: "c", impressions: 0, date: new Date("2026-01-02Z") },
    { ...row, id: "d", page: "/b", impressions: 0 }, { ...row, id: "e", query: "a b" },
  ]);
  expect(totals).toHaveLength(3);
  expect(totals[0]).toMatchObject({ clicks: 1, impressions: 8, weightedPosition: 4, observedDays: 2, rowIds: ["a", "b", "c"] });
  expect(totals[1].weightedPosition).toBeNull();
  expect(queryPageTotals([])).toEqual([]);
});

it("preserves original positions and rejects ungrounded, cross-site and malformed priorities", () => {
  const checked = check({}, { ...proposal, sources: ["context"] }, { ...proposal, sources: ["pages:b"] }, proposal);
  for (const index of [0, 1, 2, 4]) expect(() => checkReview(review(index), checked)).toThrow("Invalid priority");
  expect(checkReview(review(3), checked).priorities).toEqual([{ index: 3, opportunity: proposal }]);
  expect(() => checkReview(review(3, 3), checked)).toThrow("Duplicate");
});

it("keeps no action distinct from failure or an invented priority", () => {
  expect(checkReview(review(), check()).priorities).toEqual([]);
  expect(() => checkReview(review(0), check())).toThrow();
  expect(() => checkReview({}, check())).toThrow();
  expect(() => checkSubmission(null, references)).toThrow();
});
