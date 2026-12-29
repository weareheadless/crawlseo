import { expect, it } from "vitest";
import { checkReview, checkSubmission } from "@/lib/research/opportunity-review";

const proposal = { title: "T", case: "C", change: "A", measure: "M", uncertainty: "U", sources: ["pages:a"] };
const references = new Set(["context", "pages:a"]);
const check = (...opportunities: unknown[]) => checkSubmission({ notes: "Coverage", opportunities }, references);
const review = (...priorities: number[]) => ({ assessment: "Review", priorities });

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
