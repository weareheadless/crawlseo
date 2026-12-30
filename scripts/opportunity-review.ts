/** Validate private replay outputs without changing proposals or review decisions. */
import { existsSync, readFileSync, writeFileSync, linkSync, unlinkSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { checkReview, checkSubmission } from "@/lib/research/opportunity-review";
import { checkInvestigation, optionalSources, specialistJobs } from "@/lib/research/opportunity-session";

const root = process.argv[2];
const stage = process.argv[3];
const analyst = process.argv[4] ?? "luna";
if (!["luna", "astra", "astra-next"].includes(analyst)) throw new Error("Expected luna, astra or astra-next");
const prefix = analyst === "luna" ? "" : `${analyst}-`;
if (!root || !["check", "corrections", "report"].includes(stage)) throw new Error("Expected snapshot directory and check|corrections|report");
const read = (file: string) => JSON.parse(readFileSync(join(root, file), "utf8"));
const save = (file: string, data: unknown) => {
  const target = join(root, file);
  const bytes = JSON.stringify(data, null, 2);
  if (existsSync(target)) {
    if (readFileSync(target, "utf8") !== bytes) throw new Error("Existing review output differs");
    return;
  }
  const temp = `${target}.${randomUUID()}`;
  writeFileSync(temp, bytes, { flag: "wx", mode: 0o600 });
  try { linkSync(temp, target); } finally { unlinkSync(temp); }
};
const { sites, cutoff } = read("manifest.json");
if (!Number.isSafeInteger(sites) || sites < 1 || !cutoff) throw new Error("Invalid fleet manifest");
const results = [];
const history = [];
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
    for (const key of ["changes", "crawlChanges"]) {
      if (context[key] === undefined) continue;
      const rows = input(key);
      if (!Array.isArray(rows) || rows.length !== context[key]) throw new Error(`Incomplete ${key}`);
    }
    if (context.totals !== undefined && input("totals").length !== context.totals) throw new Error("Incomplete totals");
    const refs = new Set(["context"]);
    const sources = ["pages", "search", "ga4"];
    for (const source of optionalSources) if (context[source] !== undefined) sources.push(source);
    const evidence = ["competition", "work", "research"];
    if (context.formatVersion === 2) {
      if (context.totals === undefined || evidence.some(source => context[source] === undefined)) {
        throw new Error("Incomplete version 2 snapshot");
      }
    }
    for (const source of evidence) {
      if (context[source] !== undefined) sources.push(source);
    }
    const urls = new Map<string, string>();
    for (const source of sources) {
      const rows = input(source);
      if (!Array.isArray(rows) || rows.length !== context[source]) throw new Error("Incomplete snapshot");
      const ids = new Set<string>();
      for (const row of rows) {
        if (!row || typeof row.id !== "string" || !row.id.trim() || ids.has(row.id)) {
          throw new Error(`Invalid ${source} id`);
        }
        ids.add(row.id);
        if (source === "pages" && typeof row.url === "string") urls.set(row.id, row.url);
        refs.add(`${source}:${row.id}`);
      }
    }
    if (analyst === "astra-next") {
      const prior = checkSubmission(input("astra"), refs);
      const priorHash = digest.copy().digest("hex");
      if (read(`${key}/astra-checked.json`).fingerprint !== priorHash || prior.entries.some(e => e.errors)) {
        throw new Error("Unverified prior submission");
      }
      checkReview(input("astra-sol"), prior);
    }
    // Earlier captures used five specialties. Never partially load the expanded roster.
    // Independent manual replays may have a different set of investigators.
    const investigations = context.investigationHistoryVersion === 1 && analyst === "astra" && existsSync(join(root, key, "astra.input"))
      ? Object.fromEntries(Object.keys(specialistJobs).filter(name =>
          ["competition", "market", "search", "analytics", "website"].includes(name) ||
          ["brand", "copywriting", "social"].some(role => existsSync(join(root, key, `${role}-luna.json`)))).map(name =>
          [name, checkInvestigation(input(`${name}-luna`), refs)]))
      : undefined;
    const bookmarks = investigations && context.inventoryVersion === 1
      ? Object.fromEntries(Object.entries(investigations).flatMap(([name, report]) => {
          if (!report.resumeAfterPageId) return [];
          const url = urls.get(report.resumeAfterPageId);
          if (!url) throw new Error("Missing bookmark URL");
          return [[name, url]];
        })) : undefined;
    const original = checkSubmission(input(analyst), refs);
    const originalHash = digest.copy().digest("hex");
    if (stage !== "check" && read(`${key}/${prefix}checked.json`).fingerprint !== originalHash) throw new Error("Review inputs changed");
    const corrected = stage !== "check" && existsSync(join(root, key, `${analyst}-correction.json`));
    if (corrected && !original.entries.some(entry => entry.errors)) throw new Error("Unexpected correction");
    if (!corrected && stage === "corrections") continue;
    const checked = corrected ? checkSubmission(input(`${analyst}-correction`), refs) : original;
    const fingerprint = digest.digest("hex");
    const invalid = checked.entries.filter(entry => entry.errors).length;
    if (invalid) process.exitCode = 1;
    const suffix = corrected ? "-correction" : "";
    if (stage !== "report") save(`${key}/${prefix}checked${suffix}.json`, { fingerprint, ...checked });
    else if (corrected && read(`${key}/${prefix}checked-correction.json`).fingerprint !== fingerprint) throw new Error("Correction changed");
    const review = stage === "report" ? checkReview(read(`${key}/${prefix}sol${suffix}.json`), checked) : undefined;
    if (review && context.formatVersion === 2 && !invalid) {
      const { projectId, siteId } = context.brief;
      if (!projectId || !siteId) throw new Error("Missing review ownership");
      const retained = new Set(review.priorities.map(item => item.index));
      // Keep reports from pre-adjacent captures byte-identical on retry.
      const includeIntent = context.previousPages !== undefined;
      history.push({ projectId, siteId, cutoff, fingerprint, notes: checked.notes, assessment: review.assessment, investigations, bookmarks, strategy: checked.strategy,
        proposals: checked.entries.map(item => {
          const { title, change, measure, uncertainty } = item.opportunity!;
          return { title, change, ...(includeIntent ? { measure, uncertainty } : {}), retained: retained.has(item.index) };
        }),
        ...(includeIntent ? { priorityOrder: review.priorities.map(item => item.index) } : {}) });
    }
    results.push({ key, fingerprint, corrected, domain: context.brief.domain, proposed: checked.entries.length, invalid, notes: checked.notes, review });
  } catch (error) {
    results.push({ key, failure: error instanceof Error ? error.message : "Unknown failure" });
    process.exitCode = 1;
  }
}
if (stage === "report") {
  const file = process.exitCode ? `${prefix}failure-${randomUUID()}.json` : `${prefix}review.json`;
  save(file, { cutoff, analyst, results });
}
if (stage === "report" && history.length === sites) save(`${prefix}history.json`, history);
console.log(results.map(({ key, proposed, invalid, failure, review }) =>
  ({ key, proposed, invalid, failed: Boolean(failure), priorities: review?.priorities.length })));
