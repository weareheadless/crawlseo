import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
    expect(run("check")).toBe(1);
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
    expect(read(readdirSync(root).find(f => f.startsWith("astra-failure-"))!.slice(0,-5)).results[0].failure).toBe("Review inputs changed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

it("validates optional evidence ids and fingerprints version 2 evidence while keeping old snapshots compatible", () => {
  const root = mkdtempSync(join(tmpdir(), "opportunity-evidence-"));
  const write = (name: string, value: unknown) => writeFileSync(join(root, `${name}.json`), JSON.stringify(value));
  const read = (name: string) => JSON.parse(readFileSync(join(root, `${name}.json`), "utf8"));
  const run = (stage: string) => spawnSync(process.execPath,
    ["--import", "tsx", "scripts/opportunity-review.ts", root, stage], { encoding: "utf8" }).status;
  const submission = (source: string) => ({ notes: "coverage", opportunities: [{
    title: "T", case: "C", change: "A", measure: "M", uncertainty: "U", sources: [source],
  }] });
  try {
    mkdirSync(join(root, "001"));
    write("manifest", { sites: 1, cutoff: "date" });
    write("001/context", { cutoff: "date", brief: { domain: "fixture.invalid" }, pages: 1, search: 0, ga4: 0,
      formatVersion: 2, totals: 0, competition: 1, work: 1, research: 1 });
    write("001/pages", [{ id: "p" }]);
    write("001/search", []);
    write("001/ga4", []);
    write("001/totals", []);
    write("001/competition", [{ id: "c" }]);
    write("001/work", [{ id: "w" }]);
    write("001/research", [{ id: "r" }]);
    write("001/luna", { ...submission("research:r"), opportunities: [
      ...submission("research:r").opportunities, ...submission("competition:c").opportunities,
    ] });
    expect(run("check")).toBe(0);
    const fingerprint = read("001/checked").fingerprint;
    expect(read("001/checked").entries.map((e: { errors?: string[] }) => e.errors)).toEqual([undefined, undefined]);
    rmSync(join(root, "001/checked.json"));
    write("001/luna", submission("work:missing"));
    expect(run("check")).toBe(1);
    expect(read("001/checked").entries[0].errors).toEqual(["Unknown reference: work:missing"]);
    write("001/luna-correction", submission("work:w"));
    expect(run("corrections")).toBe(0);
    write("001/sol-correction", { priorities: [0], assessment: "review" });
    write("001/work", [{ id: "w", changed: true }]);
    expect(run("report")).toBe(1);
    expect(read(readdirSync(root).find(f => f.startsWith("failure-"))!.slice(0,-5)).results[0].failure).toBe("Review inputs changed");
    expect(fingerprint).not.toBe(read("001/checked-correction").fingerprint);

    write("001/context", { cutoff: "date", brief: { domain: "fixture.invalid" }, pages: 1, search: 0, ga4: 0 });
    rmSync(join(root, "001/checked.json"));
    write("001/luna", submission("pages:p"));
    expect(run("check")).toBe(0);
    const oldFingerprint = read("001/checked").fingerprint;
    const oldDigest = createHash("sha256");
    for (const name of ["context", "pages", "search", "ga4", "luna"]) {
      const bytes = readFileSync(join(root, "001", `${name}.json`));
      oldDigest.update(`${name}:${bytes.length}:`).update(bytes);
    }
    expect(oldFingerprint).toBe(oldDigest.digest("hex"));
    rmSync(join(root, "001/checked.json"));
    write("001/context", { cutoff: "date", brief: { domain: "fixture.invalid" }, pages: 1, search: 0, ga4: 0,
      formatVersion: 2, totals: 0, competition: 0, work: 0 });
    expect(run("check")).toBe(1);
    write("001/context", { cutoff: "date", brief: { domain: "fixture.invalid" }, pages: 1, search: 0, ga4: 0,
      competition: 2 });
    write("001/competition", [{ id: "dup" }, { id: "dup" }]);
    expect(run("check")).toBe(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
