/** One private UTC cycle. Run before the analyst, then after independent
 * review. A missing review is unfinished work, never a no-action result. */
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, renameSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, relative, resolve, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { indexOpportunityHistory } from "@/lib/research/opportunity-history";

const [directory, stage] = process.argv.slice(2);
if (!directory || !["start", "finish", "run"].includes(stage)) throw new Error("Expected private ledger directory and start|finish|run");
const root = resolve(directory);
if (!existsSync(root)) mkdirSync(root, { mode: 0o700 });
const path = relative(realpathSync(join(import.meta.dirname, "..")), realpathSync(root));
if ((path !== ".." && !path.startsWith(`..${sep}`)) || (statSync(root).mode & 0o077)) {
  throw new Error("Use a private ledger outside the checkout");
}
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const today = new Date().toISOString().slice(0, 10);
const days = readdirSync(root).filter(d => /^\d{4}-\d\d-\d\d$/.test(d)).sort();
const histories: string[] = [];
const unfinished: string[] = [];
for (const day of days) {
  const cycle = join(root, day);
  const file = join(cycle, "astra-history.json");
  if (day > today || realpathSync(cycle) !== join(realpathSync(root), day)) throw new Error("Invalid cycle directory");
  if (!existsSync(file)) {
    unfinished.push(day);
    continue;
  }
  const manifest = read(join(cycle, "manifest.json"));
  const history = read(file);
  indexOpportunityHistory([history], new Date());
  if (!history.length || history.length !== manifest.sites || history.some((r: { cutoff: string }) => r.cutoff !== manifest.cutoff)) {
    throw new Error("Incomplete cycle history");
  }
  histories.push(file);
}
if (unfinished.length > 1) throw new Error("Multiple unfinished cycles");
const day = unfinished[0] ?? today;
const cycle = join(root, day);
const run = (script: string, ...args: string[]) =>
  execFileSync(process.execPath, ["--import", "tsx", `scripts/${script}.ts`, cycle, ...args], { stdio: "inherit" });
if (existsSync(join(cycle, "astra-history.json"))) {
  console.log(JSON.stringify({ day, state: "complete" }));
} else {
  if (stage === "finish" && !unfinished.length) throw new Error("Start a cycle first");
  if (!existsSync(cycle)) {
    const staging = join(root, `.capture-${randomUUID()}`);
    execFileSync(process.execPath, ["--import", "tsx", "scripts/opportunity-evidence.ts", staging, ...histories], { stdio: "inherit" });
    if (!read(join(staging, "manifest.json")).sites) throw new Error("No eligible sites");
    renameSync(staging, cycle);
  }
  const { sites, cutoff } = read(join(cycle, "manifest.json"));
  if (!sites) throw new Error("No eligible sites");
  if (stage === "start") {
    console.log(JSON.stringify({ day, cycle, sites, cutoff, priorCycles: histories.length, state: "pending" }));
    process.exit(0);
  }
  if (stage === "run") {
    run("opportunity-infer");
    run("opportunity-review", "check", "astra");
  }
  run("opportunity-review", "report", "astra");
  if (!existsSync(join(cycle, "astra-history.json"))) throw new Error("Incomplete review");
  console.log(JSON.stringify({ day, state: "complete" }));
}
