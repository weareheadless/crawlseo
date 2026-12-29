import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("separates analysts and preserves original references through one correction", () => {
  const root = mkdtempSync(join(tmpdir(), "opportunity-replay-"));
  const write = (name: string, value: unknown) => writeFileSync(join(root, `${name}.json`), JSON.stringify(value));
  const read = (name: string) => JSON.parse(readFileSync(join(root, `${name}.json`), "utf8"));
  const run = (stage: string, analyst = "luna") => spawnSync(process.execPath,
    ["--import", "tsx", "scripts/opportunity-review.ts", root, stage, analyst], { encoding: "utf8" }).status;
  const submission = (source: string) => ({ notes: "coverage", opportunities: [{
    title: "T", case: "C", change: "A", measure: "M", uncertainty: "U", sources: [source],
  }] });
  try {
    mkdirSync(join(root, "001"));
    write("manifest", { sites: 1, cutoff: "date" });
    write("001/context", { cutoff: "date", brief: { domain: "fixture.invalid" }, pages: 1, search: 0, ga4: 0 });
    write("001/pages", [{ id: "a" }]);
    write("001/search", []);
    write("001/ga4", []);
    write("001/luna", submission("pages:b"));
    expect(run("check")).toBe(0);
    expect(read("001/checked").entries[0].errors).toEqual(["Unknown reference: pages:b"]);
    write("001/luna-correction", submission("pages:a"));
    expect(run("corrections")).toBe(0);
    write("001/sol-correction", { priorities: [0], assessment: "review" });
    expect(run("report")).toBe(0);
    expect(read("review").results[0].review.priorities[0].opportunity).toEqual(submission("pages:a").opportunities[0]);
    expect(read("001/luna")).toEqual(submission("pages:b"));
    write("001/astra", submission("pages:a"));
    expect(run("check", "astra")).toBe(0);
    write("001/pages", [{ id: "a", title: "edited after review" }]);
    expect(run("report", "astra")).toBe(1);
    expect(read("astra-review").results[0].failure).toBe("Review inputs changed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
