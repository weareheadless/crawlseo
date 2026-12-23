#!/usr/bin/env node
import { cp, lstat, mkdir, open, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

function usage() {
  return [
    "Usage: node scripts/stage-production-worker.mjs SOURCE RELEASE_DIR SHA --env-file FILE",
    "  SOURCE        Isolated source checkout at SHA",
    "  RELEASE_DIR   New final release path; an existing path is never replaced",
    "  SHA           Full 40-character source commit SHA",
    "  --env-file    Required runtime env file containing a non-empty DATABASE_URL",
  ].join("\n");
}

export function parseArgs(args) {
  let envFile;
  const positional = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--env-file") {
      if (envFile !== undefined) throw new Error("Duplicate option: --env-file");
      const value = args[index + 1];
      if (!value || value.startsWith("--")) throw new Error("Missing value for --env-file");
      envFile = value;
      index += 1;
    } else if (arg.startsWith("--env-file=")) {
      if (envFile !== undefined) throw new Error("Duplicate option: --env-file");
      const value = arg.slice("--env-file=".length);
      if (!value) throw new Error("Missing value for --env-file");
      envFile = value;
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 3) {
    throw new Error("Expected SOURCE, RELEASE_DIR and SHA arguments");
  }
  if (envFile === undefined) throw new Error("Missing required option: --env-file");
  const [source, releaseDir, sha] = positional;
  return { source, releaseDir, sha, envFile };
}

function envValue(content, name) {
  let value = "";
  for (const rawLine of String(content).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match || match[1] !== name) continue;
    let raw = match[2].trim();
    if (raw.startsWith('"') || raw.startsWith("'")) {
      const quote = raw[0];
      const end = raw.lastIndexOf(quote);
      raw = end > 0 ? raw.slice(1, end) : raw.slice(1);
    } else {
      raw = raw.replace(/\s+#.*$/, "").trim();
    }
    value = raw.trim();
  }
  return value;
}

async function readRuntimeEnv(envFile) {
  if (typeof envFile !== "string" || envFile.trim() === "") {
    throw new Error("Worker staging requires an explicit env file (--env-file)");
  }
  const info = await stat(envFile).catch(() => null);
  if (!info?.isFile()) throw new Error(`Worker env file is missing or is not a file: ${envFile}`);
  const content = await readFile(envFile, "utf8");
  if (!envValue(content, "DATABASE_URL")) {
    throw new Error(`Worker env file must define a non-empty DATABASE_URL: ${envFile}`);
  }
  // The runtime needs keys that only exist in .env.local (LLM credentials,
  // internal tokens). Add what is missing; never override the release env,
  // and never import NODE_ENV, which would flip the worker to development.
  const localEnv = path.join(path.dirname(envFile), ".env.local");
  if (path.resolve(localEnv) !== path.resolve(envFile) && (await lstat(localEnv).catch(() => null))) {
    const extra = (await readFile(localEnv, "utf8")).split("\n").filter((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) return false;
      const key = trimmed.split("=")[0].trim();
      if (!/^[A-Z0-9_]+$/.test(key) || key === "NODE_ENV") return false;
      return !new RegExp(`^(?:export\\s+)?${key}\\s*=`, "m").test(content);
    });
    if (extra.length > 0) return `${content.replace(/\n*$/, "\n")}${extra.join("\n")}\n`;
  }
  return content;
}

async function writeSecretEnv(envPath, content) {
  // Create the file 0600 before writing any secret, instead of copying it with
  // the source permissions and tightening them afterwards.
  const handle = await open(envPath, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.chmod(0o600);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function stageWorker({ source, releaseDir, sha, envFile }) {
  const actualSha = execFileSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (!/^[0-9a-f]{40}$/.test(sha) || sha !== actualSha) throw new Error(`Worker source SHA mismatch: expected ${sha}, found ${actualSha}`);
  await readFile(path.join(source, "package.json"), "utf8");
  for (const item of ["scripts/job-worker.ts", "scripts/check-worker-release.mjs", "mcp/http-server.ts", "node_modules/.bin/tsx", "prisma/schema.prisma", "node_modules/.prisma/client/schema.prisma"]) {
    await lstat(path.join(source, item)).catch(() => { throw new Error(`Worker source is incomplete: ${item}`); });
  }
  const envContent = await readRuntimeEnv(envFile);
  await mkdir(path.dirname(releaseDir), { recursive: true });
  if (await lstat(releaseDir).catch(() => null)) throw new Error("Worker release path already exists");
  const tmp = `${releaseDir}.stage-${process.pid}`;
  await mkdir(tmp, { recursive: false });
  try {
    for (const item of ["scripts", "mcp", "lib", "prisma", "node_modules", "package.json", "package-lock.json", "tsconfig.json", "next.config.ts", "next-env.d.ts"]) {
      if (await lstat(path.join(source, item)).catch(() => null)) await cp(path.join(source, item), path.join(tmp, item), { recursive: true, dereference: true });
    }
    // The worker start script sources `.env` from the release directory, so a
    // release without one runs on whatever pm2/systemd captured at start time —
    // which is how CRAWLSEO_LEGACY_FUNNEL_FREEZE silently failed to reach the
    // process that writes the legacy tables, and leaves the worker without a DB.
    await writeSecretEnv(path.join(tmp, ".env"), envContent);
    // `cp` with dereference copies `node_modules/.bin/tsx` as a standalone file, but
    // it is a symlink into `../tsx/dist` and imports its siblings relatively, so the
    // copy cannot resolve them and the worker dies with ERR_MODULE_NOT_FOUND.
    // Restore the symlink the start script expects.
    const tsxBin = path.join(tmp, "node_modules/.bin/tsx");
    const tsxTarget = path.join(tmp, "node_modules/tsx/dist/cli.mjs");
    if (await lstat(tsxTarget).catch(() => null)) {
      await rm(tsxBin, { force: true });
      await symlink("../tsx/dist/cli.mjs", tsxBin);
    }
    await writeFile(path.join(tmp, "RELEASE_SHA"), `${sha}\n`, { flag: "wx" });
    await rename(tmp, releaseDir);
  } catch (error) { await rm(tmp, { recursive: true, force: true }); throw error; }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    const options = parseArgs(process.argv.slice(2));
    await stageWorker(options);
    process.stdout.write(`Staged worker release ${path.basename(options.releaseDir)} from ${options.sha}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "Worker staging failed"}\n${usage()}\n`);
    process.exitCode = 1;
  }
}
