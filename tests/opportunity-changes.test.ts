import { expect, it } from "vitest";
import { compareCapture } from "@/lib/research/opportunity-changes";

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
