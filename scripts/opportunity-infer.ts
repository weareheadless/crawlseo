/** Private Gateway evaluation only. Consume a dated capture, never a live database. */
import { appendFileSync, existsSync, linkSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join, relative, sep } from "node:path";
import { collections, opportunitySession, optionalSources, specialistJobs, type Snapshot } from "@/lib/research/opportunity-session";

function publish(file: string, bytes: string) {
  const temp = `${file}.${randomUUID()}`;
  writeFileSync(temp, bytes, { flag: "wx", mode: 0o600 });
  try { linkSync(temp, file); } finally { unlinkSync(temp); }
}

async function main() {
  const root = realpathSync(process.argv[2]);
  const path = relative(realpathSync(join(import.meta.dirname, "..")), root);
  if (!path.startsWith(`..${sep}`) || statSync(root).mode & 0o077) throw new Error("Private directory required");
  const { sites, cutoff } = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
  if (!Number.isSafeInteger(sites) || sites < 1 || !cutoff) throw new Error("Invalid manifest");
  for (let i = 1; i <= sites; i++) {
    const key = String(i).padStart(3, "0");
    const dir = join(root, key);
    if (realpathSync(dir) !== dir || statSync(dir).mode & 0o077) throw new Error("Invalid site directory");
    const receipt = join(dir, `inference-${randomUUID()}.jsonl`);
    const record = (event: object) => appendFileSync(receipt, JSON.stringify(event) + "\n", { mode: 0o600 });
    try {
      const hash = createHash("sha256");
      const snapshot = Object.fromEntries(["context", ...collections].map(name => {
        const bytes = readFileSync(join(dir, `${name}.json`));
        hash.update(`${name}:${bytes.length}:`).update(bytes);
        return [name, JSON.parse(bytes.toString("utf8"))];
      })) as Snapshot;
      if (snapshot.context.cutoff !== cutoff || snapshot.context.formatVersion !== 2) throw new Error("Snapshot mismatch");
      for (const key of ["changes", ...optionalSources, "crawlChanges"] as const) {
        if (snapshot.context[key] === undefined) continue;
        const bytes = readFileSync(join(dir, `${key}.json`));
        hash.update(`${key}:${bytes.length}:`).update(bytes);
        const rows = JSON.parse(bytes.toString("utf8"));
        if (!Array.isArray(rows) || rows.length !== snapshot.context[key]) throw new Error(`Incomplete ${key}`);
        snapshot[key] = rows;
      }
      const digest = hash.digest("hex");
      let proposal: unknown;
      type Specialty = keyof typeof specialistJobs;
      const specialists: Partial<Record<Specialty, unknown>> = {};
      const jobs = Object.keys(specialistJobs) as Specialty[];
      for (const stage of [...jobs, "astra", "astra-sol"] as const) {
        const investigate = stage === "astra" || stage === "astra-sol" ? undefined : stage;
        const name = investigate ? `${stage}-luna` : stage;
        const options = investigate ? { investigate } : { specialists };
        const file = join(dir, `${name}.json`);
        const binding = join(dir, `${name}.input`);
        const fingerprint = createHash("sha256").update(digest).update(JSON.stringify({ name, proposal, options })).digest("hex");
        if (!existsSync(binding)) {
          if (existsSync(file)) throw new Error("Existing output from another evaluation");
          publish(binding, fingerprint);
        }
        if (readFileSync(binding, "utf8") !== fingerprint) throw new Error("Changed inference input");
        if (!existsSync(file)) {
          record({ name, fingerprint });
          const result = await opportunitySession(snapshot, proposal, record, undefined, options);
          publish(file, JSON.stringify(result, null, 2));
        }
        const output = JSON.parse(readFileSync(file, "utf8"));
        if (investigate) specialists[investigate] = output;
        else proposal = output;
      }
      console.log(key, "reviewed");
    } catch (error) {
      record({ failure: error instanceof Error ? error.name : "Unknown" });
      console.error(key, "failed");
      process.exitCode = 1;
    }
  }
}
main().catch(() => { console.error("Invalid private capture"); process.exitCode = 1; });
