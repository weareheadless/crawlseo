/** Validate private replay outputs without changing proposals or review decisions. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { checkReview, checkSubmission } from "@/lib/research/opportunity-review";

const root = process.argv[2];
const stage = process.argv[3];
const analyst = process.argv[4] ?? "luna";
if (!["luna", "astra"].includes(analyst)) throw new Error("Expected luna or astra");
const prefix = analyst === "luna" ? "" : `${analyst}-`;
if (!root || !["check", "corrections", "report"].includes(stage)) throw new Error("Expected snapshot directory and check|corrections|report");
const read = (file: string) => JSON.parse(readFileSync(join(root, file), "utf8"));
const save = (file: string, data: unknown) =>
  writeFileSync(join(root, file), JSON.stringify(data, null, 2), { flag: "wx", mode: 0o600 });
const { sites, cutoff } = read("manifest.json");
const results = [];
for (let n = 1; n <= sites; n++) {
  const key = String(n).padStart(3, "0");
  try {
    const digest = createHash("sha256");
    const input = (name: string) => {
      const bytes = readFileSync(join(root, key, `${name}.json`));
      digest.update(`${name}:${bytes.length}:`).update(bytes);
      return JSON.parse(bytes.toString("utf8"));
    };
    const context = input("context");
    if (context.cutoff !== cutoff) throw new Error("Snapshot mismatch");
    if (context.totals !== undefined && input("totals").length !== context.totals) throw new Error("Incomplete totals");
    const refs = new Set(["context"]);
    for (const source of ["pages", "search", "ga4"]) {
      const rows = input(source);
      if (rows.length !== context[source]) throw new Error("Incomplete snapshot");
      for (const row of rows) refs.add(`${source}:${row.id}`);
    }
    const original = checkSubmission(input(analyst), refs);
    const originalHash = digest.copy().digest("hex");
    if (stage !== "check" && read(`${key}/${prefix}checked.json`).fingerprint !== originalHash) throw new Error("Review inputs changed");
    const corrected = stage !== "check" && existsSync(join(root, key, `${analyst}-correction.json`));
    if (corrected && !original.entries.some(entry => entry.errors)) throw new Error("Unexpected correction");
    if (!corrected && stage === "corrections") continue;
    const checked = corrected ? checkSubmission(input(`${analyst}-correction`), refs) : original;
    const fingerprint = digest.digest("hex");
    const invalid = checked.entries.filter(entry => entry.errors).length;
    const suffix = corrected ? "-correction" : "";
    if (stage !== "report") save(`${key}/${prefix}checked${suffix}.json`, { fingerprint, ...checked });
    else if (corrected && read(`${key}/${prefix}checked-correction.json`).fingerprint !== fingerprint) throw new Error("Correction changed");
    const review = stage === "report" ? checkReview(read(`${key}/${prefix}sol${suffix}.json`), checked) : undefined;
    results.push({ key, fingerprint, corrected, domain: context.brief.domain, proposed: checked.entries.length, invalid, notes: checked.notes, review });
  } catch (error) {
    results.push({ key, failure: error instanceof Error ? error.message : "Unknown failure" });
    process.exitCode = 1;
  }
}
if (stage === "report") save(`${prefix}review.json`, { cutoff, analyst, results });
console.log(results.map(({ key, proposed, invalid, failure, review }) =>
  ({ key, proposed, invalid, failed: Boolean(failure), priorities: review?.priorities.length })));
