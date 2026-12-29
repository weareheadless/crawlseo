import { expect, it } from "vitest";
import { compareCapture, compareCrawls } from "@/lib/research/opportunity-changes";

it("links only adjacent versions of the same URL and reports changed fields", () => {
  const before = { id: "a", url: "/a", title: "One", h1s: ["One"] };
  const after = { ...before, id: "b", title: "Two", h1s: [] };
  const added = { ...before, id: "c", url: "/c" };
  expect(compareCrawls([after, added], [before])).toEqual({ absent: 0, changes: [
    { source: "pages", id: "b", change: "changed", previousId: "a", changedFields: ["title", "h1s"] },
    { source: "pages", id: "c", change: "added" },
  ] });
  expect(compareCrawls([after])).toEqual({ absent: 0, changes: [] });
  expect(compareCrawls([], [before])).toEqual({ absent: 1, changes: [
    { source: "previousPages", id: "a", change: "absent" },
  ] });
});

it("ignores page ID rotation, preserves changes and distinguishes absence from deletion", () => {
  const old = Array.from({ length: 2501 }, (_, n) => ({ url: `/${n}`, id: String(n), title: "old" }));
  const current = old.slice(1).map(row => ({ ...row, id: `new-${row.id}` }));
  current[2499].title = "new";
  current.push({ url: "/next", id: "next", title: "another" });
  expect(compareCapture("pages", current, old)).toEqual({ absent: 1, changes: [
    { source: "pages", id: "new-2500", change: "changed" },
    { source: "pages", id: "next", change: "added" },
  ] });
  expect(compareCapture("pages", current)).toEqual({ absent: 0, changes: [] });
  expect(() => compareCapture("pages", [old[0], old[0]])).toThrow();
});

it("reports corrected observations even when identity stays fixed", () => {
  const row = { id: "q", clicks: 0 };
  const corrected = { ...row, clicks: 1 };
  expect(compareCapture("search", [corrected], [row]).changes).toEqual([{ source: "search", id: "q", change: "changed" }]);
});
