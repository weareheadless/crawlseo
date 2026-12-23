import { afterEach, describe, expect, it } from "vitest";
import { chmod, copyFile, mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { verifyWorkerRelease } from "../scripts/check-worker-release.mjs";
import { stage } from "../scripts/stage-production-web.mjs";
import { parseArgs, stageWorker } from "../scripts/stage-production-worker.mjs";

const sha = "a".repeat(40);
let temp: string;
afterEach(async () => { if (temp) await rm(temp, { recursive: true, force: true }); });

async function makeWorkerSource() {
  const source = path.join(temp, "source");
  await mkdir(source, { recursive: true });
  const { execFileSync } = await import("node:child_process");
  execFileSync("git", ["init", "-q", source]);
  for (const dir of ["scripts", "mcp", "lib", "prisma", "node_modules/.bin", "node_modules/.prisma/client"]) {
    await mkdir(path.join(source, dir), { recursive: true });
  }
  for (const item of ["scripts/job-worker.ts", "scripts/check-worker-release.mjs", "mcp/http-server.ts", "node_modules/.bin/tsx", "prisma/schema.prisma", "node_modules/.prisma/client/schema.prisma"]) {
    await writeFile(path.join(source, item), "fixture");
  }
  await writeFile(path.join(source, "package.json"), "{}");
  execFileSync("git", ["-C", source, "add", "."]);
  execFileSync("git", ["-C", source, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "fixture"]);
  const actualSha = execFileSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  return { source, actualSha };
}

async function makeStartupSlot(slotName: string, releaseSha: string, envContent = "") {
  const release = path.join(temp, "releases", slotName);
  for (const dir of ["scripts", "mcp", "node_modules/.bin", "node_modules/.prisma/client", "prisma"]) {
    await mkdir(path.join(release, dir), { recursive: true });
  }
  await copyFile(
    path.join(__dirname, "..", "scripts", "check-worker-release.mjs"),
    path.join(release, "scripts", "check-worker-release.mjs")
  );
  await writeFile(path.join(release, "scripts/job-worker.ts"), "fixture");
  await writeFile(path.join(release, "mcp/http-server.ts"), "fixture");
  await writeFile(
    path.join(release, "node_modules/.bin/tsx"),
    '#!/usr/bin/env bash\nif [[ -n "${CRAWLSEO_WORKER_EXPECTED_SHA+x}" ]]; then printf "envset|%s|%s\\n" "$CRAWLSEO_WORKER_EXPECTED_SHA" "$1"; else printf "unset|%s\\n" "$1"; fi\n'
  );
  await chmod(path.join(release, "node_modules/.bin/tsx"), 0o755);
  await writeFile(path.join(release, "RELEASE_SHA"), `${releaseSha}\n`);
  await writeFile(path.join(release, "prisma/schema.prisma"), "model Job { siteId String? }\n");
  await writeFile(path.join(release, "node_modules/.prisma/client/schema.prisma"), "model Job { siteId String? }\n");
  if (envContent) await writeFile(path.join(release, ".env"), envContent);
  const link = path.join(temp, "current");
  await symlink(release, link, "dir");
  return { release, link };
}

function startupEnv(link: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "production",
    PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`,
    HOME: os.homedir(),
    CRAWLSEO_WORKER_RELEASE_DIR: link,
    ...extra,
  };
}

describe("worker release guard", () => {
  it("rejects the wrong expected SHA and stale generated Prisma client", async () => {
    temp = await mkdtemp(path.join(os.tmpdir(), "crawlseo-worker-release-"));
    const root = path.join(temp, "release");
    for (const name of ["scripts", "mcp", "node_modules/.bin", "node_modules/.prisma/client", "prisma"]) await mkdir(path.join(root, name), { recursive: true });
    for (const name of ["scripts/job-worker.ts", "mcp/http-server.ts", "scripts/check-worker-release.mjs", "node_modules/.bin/tsx"]) await writeFile(path.join(root, name), "fixture");
    await writeFile(path.join(root, "RELEASE_SHA"), `${sha}\n`);
    await writeFile(path.join(root, "prisma/schema.prisma"), "model Job { siteId String? }");
    await writeFile(path.join(root, "node_modules/.prisma/client/schema.prisma"), "model Job { siteId String }");
    await expect(verifyWorkerRelease({ releaseDir: root, expectedSha: "b".repeat(40) })).rejects.toThrow("SHA mismatch");
    await expect(verifyWorkerRelease({ releaseDir: root, expectedSha: sha })).rejects.toThrow("does not match");
  });

  it("stages runtime code under the exact source SHA without changing web stage", async () => {
    temp = await mkdtemp(path.join(os.tmpdir(), "crawlseo-worker-stage-"));
    const { source, actualSha } = await makeWorkerSource();
    const release = path.join(temp, "releases", actualSha);
    const env = path.join(temp, "runtime.env");
    await writeFile(env, "DATABASE_URL=postgresql://user:pass@localhost/db\nSECRET=value\n");
    await stageWorker({ source, releaseDir: release, sha: actualSha, envFile: env });
    expect((await readFile(path.join(release, "RELEASE_SHA"), "utf8")).trim()).toBe(actualSha);
    expect(await readFile(path.join(release, ".env"), "utf8")).toBe("DATABASE_URL=postgresql://user:pass@localhost/db\nSECRET=value\n");
    expect((await stat(path.join(release, ".env"))).mode & 0o777).toBe(0o600);
    await expect(stageWorker({ source, releaseDir: path.join(temp, "bad"), sha, envFile: env })).rejects.toThrow("SHA mismatch");
  });

  it("requires an explicit env file with a non-empty DATABASE_URL", async () => {
    temp = await mkdtemp(path.join(os.tmpdir(), "crawlseo-worker-env-"));
    const { source, actualSha } = await makeWorkerSource();
    const releaseBase = path.join(temp, "releases");

    // @ts-expect-error -- envFile is required; this negative fixture intentionally omits it.
    await expect(stageWorker({ source, releaseDir: path.join(releaseBase, "missing"), sha: actualSha }))
      .rejects.toThrow(/env file|--env-file/i);

    const noDb = path.join(temp, "no-db.env");
    await writeFile(noDb, "SECRET=value\n# DATABASE_URL=commented-out\n");
    await expect(stageWorker({ source, releaseDir: path.join(releaseBase, "no-db"), sha: actualSha, envFile: noDb }))
      .rejects.toThrow("DATABASE_URL");

    const emptyDb = path.join(temp, "empty-db.env");
    await writeFile(emptyDb, 'DATABASE_URL=""\n');
    await expect(stageWorker({ source, releaseDir: path.join(releaseBase, "empty-db"), sha: actualSha, envFile: emptyDb }))
      .rejects.toThrow("DATABASE_URL");

    const missingFile = path.join(temp, "absent.env");
    await expect(stageWorker({ source, releaseDir: path.join(releaseBase, "absent"), sha: actualSha, envFile: missingFile }))
      .rejects.toThrow(/env file/i);
  });

  it("protects the staged env and merges only missing keys from .env.local", async () => {
    temp = await mkdtemp(path.join(os.tmpdir(), "crawlseo-worker-secrets-"));
    const { source, actualSha } = await makeWorkerSource();
    const envDir = path.join(temp, "env");
    await mkdir(envDir);
    const env = path.join(envDir, "runtime.env");
    await writeFile(env, 'export DATABASE_URL="postgresql://user:pass@localhost/db"\nRELEASE_ONLY=base\n');
    await writeFile(path.join(envDir, ".env.local"), "LOCAL_SECRET=local\nRELEASE_ONLY=must-not-override\nNODE_ENV=development\n");
    const release = path.join(temp, "releases", actualSha);

    await stageWorker({ source, releaseDir: release, sha: actualSha, envFile: env });

    const staged = await readFile(path.join(release, ".env"), "utf8");
    expect(staged).toContain('export DATABASE_URL="postgresql://user:pass@localhost/db"');
    expect(staged).toContain("RELEASE_ONLY=base");
    expect(staged).toContain("LOCAL_SECRET=local");
    expect(staged).not.toContain("RELEASE_ONLY=must-not-override");
    expect(staged).not.toContain("NODE_ENV=development");
    expect((await stat(path.join(release, ".env"))).mode & 0o777).toBe(0o600);
  });

  it("requires --env-file on the command line and rejects malformed options", () => {
    expect(() => parseArgs(["src", "release", sha])).toThrow("Missing required option: --env-file");
    expect(parseArgs(["src", "release", sha, "--env-file", "/tmp/runtime.env"]))
      .toEqual({ source: "src", releaseDir: "release", sha, envFile: "/tmp/runtime.env" });
    expect(() => parseArgs(["src", "release", sha, "--env-file"])).toThrow("Missing value");
    expect(() => parseArgs(["src", "release", sha, "--env-file", "a", "--env-file", "b"])).toThrow("Duplicate option");
    expect(() => parseArgs(["src", "release", sha, "--env-file", "a", "--unknown"])).toThrow("Unknown option");
  });

  it("startup sources the release env once and refuses a missing database before the worker", async () => {
    const startup = await readFile(path.join(__dirname, "..", "scripts", "start-worker-production.sh"), "utf8");
    expect(startup).toContain('readlink -f -- "$CRAWLSEO_WORKER_RELEASE_DIR"');
    expect(startup).toContain("unset CRAWLSEO_WORKER_EXPECTED_SHA");
    expect(startup).toContain('node "$script_dir/check-worker-release.mjs"');
    expect(startup.match(/for env_file in \.env\.local \.env; do/g)).toHaveLength(1);
    expect(startup.match(/source "\$env_file"/g)).toHaveLength(1);
    const guard = startup.indexOf('if [[ -z "${DATABASE_URL:-}"');
    expect(guard).toBeGreaterThan(startup.indexOf('source "$env_file"'));
    expect(guard).toBeLessThan(startup.indexOf("scripts/job-worker.ts"));
    expect(guard).toBeLessThan(startup.indexOf("scripts/smoke-worker-release.ts"));
  });

  it("starts MCP and the worker from the resolved slot SHA without trusting an env SHA", async () => {
    temp = await mkdtemp(path.join(os.tmpdir(), "crawlseo-startup-slot-"));
    const actualSha = "c".repeat(40);
    const { link } = await makeStartupSlot(actualSha, actualSha, "DATABASE_URL=postgresql://user:pass@localhost/db\n");
    const { execFileSync } = await import("node:child_process");
    const staleSha = "d".repeat(40);

    const mcpOutput = execFileSync("/bin/bash", [path.join(__dirname, "..", "scripts", "start-mcp-production.sh")], {
      env: startupEnv(link, { CRAWLSEO_WORKER_EXPECTED_SHA: staleSha }),
      encoding: "utf8",
    });
    expect(mcpOutput).toContain(`Verified CrawlSEO worker release ${actualSha}`);
    expect(mcpOutput).toContain("unset|mcp/http-server.ts");
    expect(mcpOutput).not.toContain("envset|");

    const workerOutput = execFileSync("/bin/bash", [path.join(__dirname, "..", "scripts", "start-worker-production.sh"), "--smoke"], {
      env: startupEnv(link, { CRAWLSEO_WORKER_EXPECTED_SHA: staleSha }),
      encoding: "utf8",
    });
    expect(workerOutput).toContain(`Verified CrawlSEO worker release ${actualSha}`);
    expect(workerOutput).toContain("unset|scripts/smoke-worker-release.ts");
    expect(workerOutput).not.toContain("envset|");
  });

  it("refuses startup when the resolved slot name does not match RELEASE_SHA", async () => {
    temp = await mkdtemp(path.join(os.tmpdir(), "crawlseo-startup-bad-slot-"));
    const slotSha = "e".repeat(40);
    const { link } = await makeStartupSlot(slotSha, "f".repeat(40));
    const { spawnSync } = await import("node:child_process");
    const result = spawnSync("/bin/bash", [path.join(__dirname, "..", "scripts", "start-mcp-production.sh")], {
      env: startupEnv(link),
      encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`Worker release SHA mismatch: expected ${slotSha}`);
  });

  it("does not persist CRAWLSEO_WORKER_EXPECTED_SHA in the PM2 ecosystem", async () => {
    const ecosystem = await readFile(path.join(__dirname, "..", "deploy", "ecosystem.config.cjs"), "utf8");
    expect(ecosystem).not.toContain("CRAWLSEO_WORKER_EXPECTED_SHA");
  });

  it("keeps web release staging functional", async () => {
    temp = await mkdtemp(path.join(os.tmpdir(), "crawlseo-web-stage-"));
    const build = path.join(temp, "build");
    const source = path.join(temp, "source");
    const output = path.join(temp, "release");
    for (const name of ["standalone/.next", "static"]) await mkdir(path.join(build, name), { recursive: true });
    await mkdir(source, { recursive: true });
    await writeFile(path.join(build, "BUILD_ID"), "id\n");
    await writeFile(path.join(build, "standalone/server.js"), "server");
    await writeFile(path.join(build, "standalone/.next/BUILD_ID"), "id\n");
    await writeFile(path.join(build, "static/asset.js"), "asset");
    await mkdir(path.join(source, "public"));
    await writeFile(path.join(source, "public/index.html"), "ok");
    // The web stager now refuses a source it cannot identify, so the fixture is a real
    // one-commit repository rather than a bare directory. That requirement is the point.
    const { execFile } = await import("node:child_process");
    const git = (args: string[]) =>
      new Promise<void>((resolve, reject) => {
        execFile("git", args, { cwd: source }, (error) => (error ? reject(error) : resolve()));
      });
    await git(["init", "-q"]);
    await git(["config", "user.email", "release-test@example.test"]);
    await git(["config", "user.name", "release test"]);
    await git(["add", "-A"]);
    await git(["commit", "-qm", "fixture"]);
    const env = path.join(temp, "env"); await writeFile(env, "SECRET=value\n");
    await stage({ source, buildDir: build, releaseDir: output, envFile: env });
    expect(await readFile(path.join(output, "server.js"), "utf8")).toBe("server");
  });
});
