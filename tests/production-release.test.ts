import { afterEach, describe, expect, it } from "vitest";
import { lstat, mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs, stage } from "../scripts/stage-production-web.mjs";

const repoRoot = path.resolve(__dirname, "..");
const startupScript = path.join(repoRoot, "scripts", "start-production.sh");
const tempRoots: string[] = [];

async function tempRoot() {
  const root = await mkdtemp(path.join(os.tmpdir(), "crawlseo-release-test-"));
  tempRoots.push(root);
  return root;
}

/**
 * A source checkout the stager will accept: a real git repository with one commit.
 *
 * The stager now refuses to build a release from a tree it cannot identify — that is the
 * gate this fixture has to satisfy rather than bypass. A fake directory cannot be staged,
 * which is the point: a release must correspond to a commit.
 */
async function gitInit(dir: string) {
  const { execFile } = await import("node:child_process");
  const run = (args: string[]) =>
    new Promise<void>((resolve, reject) => {
      execFile("git", args, { cwd: dir }, (error) => (error ? reject(error) : resolve()));
    });
  await run(["init", "-q"]);
  await run(["config", "user.email", "release-test@example.test"]);
  await run(["config", "user.name", "release test"]);
  await run(["add", "-A"]);
  await run(["commit", "-qm", "fixture"]);
}

async function gitAdd(dir: string) {
  const { execFile } = await import("node:child_process");
  await new Promise<void>((resolve, reject) => {
    execFile("git", ["add", "-A"], { cwd: dir }, (error) => (error ? reject(error) : resolve()));
  });
}

async function gitCommit(dir: string, message: string) {
  const { execFile } = await import("node:child_process");
  const run = (args: string[]) =>
    new Promise<void>((resolve, reject) => {
      execFile("git", args, { cwd: dir }, (error) => (error ? reject(error) : resolve()));
    });
  await run(["add", "-A"]);
  await run(["commit", "-qm", message]);
}

async function makeBuild(root: string) {
  const source = path.join(root, "source");
  const buildDir = path.join(source, ".next");
  await mkdir(path.join(buildDir, "standalone", ".next"), { recursive: true });
  await mkdir(path.join(buildDir, "static"), { recursive: true });
  await mkdir(path.join(source, "public"), { recursive: true });
  await writeFile(path.join(buildDir, "BUILD_ID"), "build-123\n");
  await writeFile(path.join(buildDir, "standalone", ".next", "BUILD_ID"), "build-123\n");
  await writeFile(path.join(buildDir, "standalone", "server.js"), "// fake standalone server\n");
  await writeFile(path.join(buildDir, "standalone", ".env"), "BUILD_ONLY_SECRET=must-not-ship\n");
  await writeFile(path.join(buildDir, "standalone", ".env.production.local"), "BUILD_OVERRIDE=must-not-ship\n");
  await writeFile(path.join(buildDir, "static", "asset.txt"), "static asset\n");
  await writeFile(path.join(source, "public", "robots.txt"), "User-agent: *\n");
  const envFile = path.join(root, "runtime.env");
  await writeFile(envFile, "DATABASE_URL=secret-test-value\n");
  await gitInit(source);
  return { source, buildDir, envFile };
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("a release must correspond to a commit", () => {
  /**
   * The failure this guards, measured on the live box 2026-12-03: the deployed release was
   * six commits behind the head of its own branch, built from a checkout holding 24
   * uncommitted files totalling 2,235 lines. Nothing recorded what the release was, so the
   * only way to find out was to read the tree by hand — and the running application
   * disagreed with every branch in the repository.
   */
  it("refuses a source checkout with uncommitted tracked changes", async () => {
    const root = await tempRoot();
    const paths = await makeBuild(root);
    await writeFile(path.join(paths.source, "public", "edited-after-commit.txt"), "work in progress\n");
    await gitAdd(paths.source);

    await expect(stage({ ...paths, releaseDir: path.join(root, "releases", "release-1") }))
      .rejects.toThrow(/uncommitted/);
  });

  it("stamps every release with the commit it was built from", async () => {
    const root = await tempRoot();
    const paths = await makeBuild(root);
    const releaseDir = path.join(root, "releases", "release-1");
    await stage({ ...paths, releaseDir });
    const sha = await readFile(path.join(releaseDir, "RELEASE_SHA"), "utf8");
    expect(sha.trim()).toMatch(/^[0-9a-f]{40}$/);
    // And it is the commit that was actually staged, not an arbitrary one.
    const { execFile } = await import("node:child_process");
    const head = await new Promise<string>((resolve, reject) => {
      execFile("git", ["rev-parse", "HEAD"], { cwd: paths.source }, (error, stdout) =>
        error ? reject(error) : resolve(stdout.trim()),
      );
    });
    expect(sha.trim()).toBe(head);
  });

  it("refuses a source that is not a git checkout at all", async () => {
    const root = await tempRoot();
    const paths = await makeBuild(root);
    const plain = path.join(root, "plain");
    await mkdir(path.join(plain, "public"), { recursive: true });
    await writeFile(path.join(plain, "public", "robots.txt"), "User-agent: *\n");
    await expect(stage({ ...paths, source: plain, releaseDir: path.join(root, "releases", "r") }))
      .rejects.toThrow(/not a readable git checkout/);
  });
});

describe("production web release slots", () => {
  it("stages a complete release and copies runtime env with restrictive permissions", async () => {
    const root = await tempRoot();
    const paths = await makeBuild(root);
    const releaseDir = path.join(root, "releases", "release-1");
    await stage({ ...paths, releaseDir });
    await expect(readFile(path.join(releaseDir, "server.js"), "utf8")).resolves.toContain("fake standalone");
    await expect(readFile(path.join(releaseDir, ".next", "BUILD_ID"), "utf8")).resolves.toBe("build-123\n");
    await expect(readFile(path.join(releaseDir, ".next", "static", "asset.txt"), "utf8")).resolves.toBe("static asset\n");
    await expect(readFile(path.join(releaseDir, "public", "robots.txt"), "utf8")).resolves.toContain("User-agent");
    await expect(readFile(path.join(releaseDir, ".env"), "utf8")).resolves.toBe("DATABASE_URL=secret-test-value\n");
    await expect(readFile(path.join(paths.buildDir, "standalone", ".env"), "utf8")).resolves.toContain("must-not-ship");
    expect((await stat(path.join(releaseDir, ".env"))).mode & 0o777).toBe(0o600);
    await expect(stat(path.join(releaseDir, ".env.production.local"))).rejects.toThrow();
  });

  it("rejects a standalone build from a different BUILD_ID", async () => {
    const root = await tempRoot();
    const paths = await makeBuild(root);
    await writeFile(path.join(paths.buildDir, "standalone", ".next", "BUILD_ID"), "other-build\n");
    // Commit the mutation so the identity gate does not fire first: this test is about
    // the build-ID check, and the stager now refuses a dirty tree before reaching it.
    await gitCommit(paths.source, "mismatched build id");

    await expect(stage({ ...paths, releaseDir: path.join(root, "releases", "release-1") }))
      .rejects.toThrow("does not match");
  });

  it("refuses an existing release path without changing its contents", async () => {
    const root = await tempRoot();
    const paths = await makeBuild(root);
    const releaseDir = path.join(root, "releases", "release-1");
    await mkdir(releaseDir, { recursive: true });
    await writeFile(path.join(releaseDir, "keep.txt"), "existing release\n");

    await expect(stage({ ...paths, releaseDir })).rejects.toThrow("refusing to overwrite");
    await expect(readFile(path.join(releaseDir, "keep.txt"), "utf8")).resolves.toBe("existing release\n");
    await expect(stat(path.join(releaseDir, "server.js"))).rejects.toThrow();
  });

  it("resolves a configured slot and execs its server without asset mutation", async () => {
    const startup = await readFile(startupScript, "utf8");
    const releaseBranch = startup.slice(0, startup.indexOf("# Backwards-compatible path"));

    expect(releaseBranch).toContain('readlink -f -- "$CRAWLSEO_WEB_RELEASE_DIR"');
    expect(releaseBranch).toContain('[[ ! -d "$release_dir" || ! -f "$release_dir/server.js" || ! -f "$release_dir/.next/BUILD_ID" ]]');
    expect(releaseBranch).toContain('cd "$release_dir"');
    // The server is started through the cluster launcher beside this script, so
    // both branches use every configured core and share one code path.
    expect(releaseBranch).toContain('exec node "$script_dir/cluster-server.cjs"');
    expect(releaseBranch).not.toMatch(/\b(rm|cp|mv)\b/);
    expect(startup).toContain('exec node "$script_dir/cluster-server.cjs"');
  });

  it("requires explicit staging inputs", () => {
    expect(() => parseArgs([])).toThrow("Missing required option");
    expect(() => parseArgs(["--source", "/tmp/source"])).toThrow("Missing required option");
  });
});

describe("release symlink safety", () => {
  it("replaces symlinks in the staged .next/node_modules with real files", async () => {
    const root = await tempRoot();
    const { source, buildDir, envFile } = await makeBuild(root);
    const clientDir = path.join(buildDir, "standalone", "node_modules", "@prisma", "client");
    await mkdir(clientDir, { recursive: true });
    await writeFile(path.join(clientDir, "default.js"), "module.exports = {};\n");
    await mkdir(path.join(buildDir, "standalone", ".next", "node_modules", "@prisma"), { recursive: true });
    await symlink(clientDir, path.join(buildDir, "standalone", ".next", "node_modules", "@prisma", "client-hash"));
    const releaseDir = path.join(root, "releases", "web", "abc-1");
    await stage({ source, buildDir, releaseDir, envFile });
    const staged = path.join(releaseDir, ".next", "node_modules", "@prisma", "client-hash");
    const info = await lstat(staged);
    expect(info.isSymbolicLink()).toBe(false);
    expect(await readFile(path.join(staged, "default.js"), "utf8")).toContain("module.exports");
    // The staged copy must survive deleting the build checkout.
    await rm(buildDir, { recursive: true, force: true });
    expect(await readFile(path.join(staged, "default.js"), "utf8")).toContain("module.exports");
  });
});
