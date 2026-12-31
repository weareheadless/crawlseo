/** Weekly read-only fleet assessment: `marketing-fleet.ts STATE HISTORY DASHBOARD [--retry-failed RUN_ID]`.
 * STATE and HISTORY are private directories outside the checkout; DASHBOARD is
 * the web slot's MARKETING_DASHBOARD_ROOT. Prints counts only. */
import { spawn } from "node:child_process";
import { openSync, closeSync } from "node:fs";
import { join } from "node:path";
import { PrismaClient } from "@prisma/client";
import { runFleet, type Registry, type Runner } from "@/lib/research/marketing-fleet";

const checkout = join(import.meta.dirname, "..");
const scripts = { evidence: "scripts/opportunity-evidence.ts", assess: "scripts/marketing-assess.ts" };

/** Each step is its own process with its own output log; a failure cannot leak into another scope. */
const run: Runner = (script, args, log, timeoutMs) => new Promise(resolve => {
  const fd = openSync(log, "a", 0o600);
  const child = spawn(process.execPath, ["--import", "tsx", scripts[script], ...args],
    { cwd: checkout, env: process.env, stdio: ["ignore", fd, fd] });
  const timer = setTimeout(() => {
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 60_000).unref();
  }, timeoutMs);
  child.on("error", () => { clearTimeout(timer); closeSync(fd); resolve(1); });
  child.on("exit", code => { clearTimeout(timer); closeSync(fd); resolve(code ?? 1); });
});

async function main() {
  const [state, history, dashboard, ...flags] = process.argv.slice(2);
  if (!state || !history || !dashboard || (flags.length && (flags.length !== 2 || flags[0] !== "--retry-failed" || !flags[1])))
    throw Error("Usage: marketing-fleet.ts STATE HISTORY DASHBOARD [--retry-failed RUN_ID]");
  const db = new PrismaClient();
  try {
    const registry: Registry = {
      project: { findMany: args => db.project.findMany(args) },
      crawl: { count: args => db.crawl.count(args) },
    };
    const result = await runFleet({ state, history, dashboard, checkout, db: registry, run, retryFailed: flags[1] });
    console.log(JSON.stringify(result));
    // Missing and uncrawled scopes are normal fleet states; a failed scope or a registry fault is not.
    if (result.captureFailed || result.failed || result.duplicateCaptures || result.ambiguousProjects ||
      result.ambiguousSites || result.invalidProjects) process.exitCode = 1;
  } finally {
    await db.$disconnect();
  }
}
main().catch(error => {
  console.error(error instanceof Error ? error.message : "Fleet review failed");
  process.exitCode = 1;
});
