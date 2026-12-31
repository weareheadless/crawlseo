/** Private read-only assessment. Does not publish a binding, issue a command or send a message. */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { PrismaClient } from "@prisma/client";
import { chatJson, type ChatJsonInput } from "@/lib/ai/chat";
import { captureDigest, historyStore } from "@/lib/research/marketing-cycle";
import { marketingRuntime } from "@/lib/research/marketing-runtime";
import { collections, optionalSources, type Snapshot } from "@/lib/research/opportunity-session";

function privatePath(path: string) {
  const root = realpathSync(path);
  if (statSync(root).mode & 0o077 || !relative(process.cwd(), root).startsWith(`..${sep}`))
    throw Error("Private directory outside the checkout required");
  return root;
}

async function main() {
  process.umask(0o077);
  const [input, destination, business, siteRef, director] = process.argv.slice(2);
  if (director !== undefined && director !== "gpt-5.6-sol") throw Error("Unknown assessment director");
  const source = privatePath(input);
  const root = privatePath(destination);
  if (!business || !siteRef || business.includes(":") || siteRef.includes(":")) throw Error("Exact references required");
  const db = new PrismaClient();
  const projectRef = `platform:${business}`;
  const resolve = async () => {
    const projects = await db.project.findMany({ where: { externalProjectId: projectRef, retiredAt: null,
      status: "ACTIVE", workspace: { status: "ACTIVE" } }, select: { id: true } });
    if (projects.length !== 1) throw Error("Ambiguous project");
    const sites = await db.site.findMany({ where: { projectId: projects[0].id, retiredAt: null, siteRef }, select: { id: true } });
    if (sites.length !== 1) throw Error("Ambiguous site");
    return { business, project: projects[0].id, site: sites[0].id, owner: null };
  };
  try {
    const mapping = await resolve();
    const snapshot = Object.fromEntries(["context", ...collections, ...optionalSources, "changes", "crawlChanges"].map(name =>
      [name, JSON.parse(readFileSync(join(source, `${name}.json`), "utf8"))])) as Snapshot;
    const brief = snapshot.context.brief as { projectId: string; siteId: string };
    if (brief.projectId !== mapping.project || brief.siteId !== mapping.site) throw Error("Capture mismatch");
    const digest = captureDigest(snapshot);
    const cache = join(root, digest);
    mkdirSync(cache, { recursive: true, mode: 0o700 });
    const record = (event: object) => appendFileSync(join(cache, "events.ndjson"),
      JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n");
    // Resume transport interruptions only for identical model requests within this capture.
    const infer = async (request: ChatJsonInput) => {
      // Explicit alternate run after Astra refusals. Keep one model across all
      // director turns and provider attempts; never reuse another model's cache.
      if (director && request.chain![0].model === "gpt-6.3-astra") {
        request = { ...request, chain: request.chain!.map(config => ({ ...config,
          model: config.provider === "OPENROUTER" ? `openai/${director}` : director, reserveModel: director })) };
      }
      const model = request.chain![0].model;
      const hash = createHash("sha256").update(JSON.stringify([model, request.messages])).digest("hex");
      const file = join(cache, `${hash}.json`);
      if (existsSync(file)) {
        record({ resumed: hash, model });
        return JSON.parse(readFileSync(file, "utf8"));
      }
      const response = await chatJson(request);
      writeFileSync(file, JSON.stringify(response), { flag: "wx", mode: 0o600 });
      record({ completed: hash, model });
      return response;
    };
    const runtime = marketingRuntime(root, mapping, record, infer);
    const store = historyStore(root, mapping);
    if (!store.load().version) runtime.initialize(0, []);
    const result = await runtime.run(`assessment:${snapshot.context.cutoff}`, snapshot);
    if (JSON.stringify(await resolve()) !== JSON.stringify(mapping)) throw Error("Registry changed");
    const view = runtime.read();
    console.log({ result, version: store.load().version, status: view.status, roles: view.investigations?.length,
      findings: view.investigations?.reduce((n, r) => n + r.findings.length, 0), items: view.items.length });
  } finally {
    await db.$disconnect();
  }
}
main().catch(error => {
  console.error(error instanceof Error ? error.message.split(". OPENCODE:")[0] : "Assessment failed");
  process.exitCode = 1;
});
