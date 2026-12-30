/** Trusted local process, one operation on stdin. Never install as a public route. */
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { z } from "zod";
import { marketingRuntime } from "../lib/research/marketing-runtime";
import { collections, optionalSources, specialistJobs, type Snapshot } from "../lib/research/opportunity-session";
import { factRequest } from "../lib/research/opportunity-review";

const text = z.string().min(1);
const scope = z.object({ business: text, project: text, site: text, owner: text }).strict();
const request = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("initialize"), planRevision: z.number().int().nonnegative(),
    items: z.array(z.object({ id: text, revision: z.number().int().positive(),
      reasoning: text, dependsOn: z.array(text) }).strict()) }).strict(),
  z.object({ operation: z.literal("run"), key: text, capture: text }).strict(),
  z.object({ operation: z.literal("request"), role: z.enum([
    ...Object.keys(specialistJobs) as (keyof typeof specialistJobs)[], "director", "copywriter", "social_media_manager",
  ] as const), question: factRequest }).strict(),
  z.object({ operation: z.literal("reply"), key: text, payload: z.json(), capture: text }).strict(),
  z.object({ operation: z.literal("plan"), scope, plan: z.json() }).strict(),
  z.object({ operation: z.literal("measure"), evidence: z.json() }).strict(),
  z.object({ operation: z.literal("read") }).strict(),
  z.object({ operation: z.literal("evidence"), opportunity: text,
    revision: z.number().int().positive(), capture: text }).strict(),
]);

function privatePath(path: string) {
  const resolved = realpathSync(path);
  const rel = relative(realpathSync(join(import.meta.dirname, "..")), resolved);
  if (!rel.startsWith(`..${sep}`) || statSync(resolved).mode & 0o077) throw Error("Private path required");
  return resolved;
}
function capture(path: string) {
  const dir = privatePath(path);
  const load = (name: string) => JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8"));
  const context = load("context");
  if (context.formatVersion !== 2) throw Error("Unknown capture");
  const snapshot = { context } as Snapshot;
  for (const name of [...collections, ...optionalSources, "changes", "crawlChanges"] as const) {
    if (context[name] === undefined && !collections.some(key => key === name)) continue;
    const rows = load(name);
    if (!Array.isArray(rows) || rows.length !== context[name]) throw Error("Incomplete capture");
    snapshot[name] = rows;
  }
  return snapshot;
}
async function main() {
  const root = privatePath(process.argv[2]);
  const mapping = scope.parse(JSON.parse(readFileSync(privatePath(process.argv[3]), "utf8")));
  const op = request.parse(JSON.parse(readFileSync(0, "utf8")));
  const log = join(root, `attempt-${randomUUID()}.jsonl`);
  const app = marketingRuntime(root, mapping, event =>
    appendFileSync(log, JSON.stringify(event) + "\n", { mode: 0o600 }));
  switch (op.operation) {
    case "initialize": app.initialize(op.planRevision, op.items); return "initialized";
    case "run": return app.run(op.key, capture(op.capture));
    case "request": return app.request(op.role, op.question);
    case "reply": return app.reply(op.key, op.payload, capture(op.capture));
    case "plan": return app.projectPlan(op.scope, op.plan);
    case "measure": return app.measure(op.evidence, new Date());
    case "read": return app.read();
    case "evidence": return app.evidence(op.opportunity, op.revision, capture(op.capture));
  }
}
main().then(value => console.log(JSON.stringify(value))).catch(error => {
  console.error("Marketing operation failed:", error instanceof Error ? error.name : "Unknown");
  process.exitCode = 1;
});
