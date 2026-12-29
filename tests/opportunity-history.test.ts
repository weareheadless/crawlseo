import { expect, it } from "vitest";
import { indexOpportunityHistory } from "@/lib/research/opportunity-history";
import { excerpt, type Snapshot } from "@/lib/research/opportunity-session";

it("keeps all five prior investigations scoped and readable without importing old references", () => {
  const empty = { notes: "Sparse", findings: [] };
  const investigations = { market: empty, competition: empty, analytics: empty, website: empty,
    search: { notes: "Revisit", findings: [{ observation: "Before", implication: "Review", uncertainty: "Sparse", sources: ["search:old"] }] } };
  const row = { siteId: "s", projectId: "p", cutoff: "2026-02-01T00:00:00.000Z",
    fingerprint: "a", notes: "limited", assessment: "hold", proposals: [], investigations };
  const cutoff = new Date("2026-04-01Z");
  const lookup = indexOpportunityHistory([[row]], cutoff);
  expect(lookup("p", "other")).toEqual([]);
  const input: Snapshot = { context: { priorReviews: lookup("p", "s") }, pages: [], search: [],
    totals: [], ga4: [], competition: [], research: [], work: [] };
  expect(JSON.parse(excerpt(input, { collection: "priorReviews", offset: 0 }).content)).toEqual(row);
  expect(excerpt(input, { collection: "search", offset: 0 }).matches).toBe(0);
  expect(() => indexOpportunityHistory([[{ ...row, investigations: { market: empty } }]], cutoff)).toThrow();
});

it("carries holds and rejected proposals by project and site, independent of fleet order", () => {
  const cutoff = new Date("2026-04-01Z");
  const row = { siteId: "s", projectId: "p", cutoff: "2026-02-01T00:00:00.000Z",
    fingerprint: "a", notes: "limited", assessment: "hold", proposals: [] };
  const later = { ...row, cutoff: "2026-03-01T00:00:00.000Z",
    proposals: [{ title: "Example", change: "Review", retained: false }] };
  const lookup = indexOpportunityHistory([[later], [row, { ...row, siteId: "other" }]], cutoff);
  expect(lookup("p", "s")).toEqual([row, later]);
  expect(lookup("p", "other")).toEqual([row].map(r => ({ ...r, siteId: "other" })));
  expect(lookup("other", "s")).toEqual([]);
  expect(() => indexOpportunityHistory([[row], [row]], cutoff)).toThrow("Duplicate");
  expect(() => indexOpportunityHistory([[later]], new Date(later.cutoff))).toThrow("earlier");
  expect(() => indexOpportunityHistory([[{ ...row, siteId: "" }]], cutoff)).toThrow();
});

it("preserves review order and original measurement intent without inventing it for older reviews", () => {
  const cutoff = new Date("2026-04-01Z");
  const first = { title: "First", change: "Clarify", measure: "Requests", uncertainty: "Low volume", retained: true };
  const row = { siteId: "s", projectId: "p", cutoff: "2026-02-01T00:00:00.000Z",
    fingerprint: "a", notes: "limited", assessment: "Second first", priorityOrder: [1, 0],
    proposals: [first, { ...first, title: "Second" }, { ...first, retained: false }] };
  expect(indexOpportunityHistory([[row]], cutoff)("p", "s")).toEqual([row]);
  for (const priorityOrder of [[0], [1, 1], [0, 2], [0, 3]]) {
    expect(() => indexOpportunityHistory([[{ ...row, priorityOrder }]], cutoff)).toThrow("Review order");
  }
});
