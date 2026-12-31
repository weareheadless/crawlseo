/** Scheduled read-only fleet assessment. Captures evidence once and runs an
 * isolated assessment per exact platform mapping. Only complete reviews and
 * minimal attempt metadata reach the dashboard root. It never sends a message,
 * accepts a plan, designates an owner, enqueues work or buys data. Every tenant
 * follows the same path; the registry is the only source of scopes. */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync,
  renameSync, statSync, unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { mappings as bindingRows, readBoundReview } from "@/lib/platform/marketing-history";
import { attemptFile, attemptRecord, mappingDigest, type MarketingRefresh } from "@/lib/platform/marketing-attempt";
import { captureDigest, historyPath, historyStore, type History } from "./marketing-cycle";
import { strategyView } from "./marketing-runtime";
import { collections, optionalSources, type Snapshot } from "./opportunity-session";

/** The director used by the last verified assessment (Luna investigators, Sol synthesis). */
export const FLEET_DIRECTOR = "gpt-5.6-sol";
/** Attempts per scope in one invocation, and across resumes of the same capture. */
export const ATTEMPTS_PER_RUN = 3;
export const ATTEMPTS_PER_CAPTURE = 6;
export const RETRY_DELAYS_MS = [5 * 60_000, 20 * 60_000];
/** An interrupted run resumes its own capture only while it is still this week's evidence. */
export const RESUME_WINDOW_MS = 6 * 86_400_000;
export const EVIDENCE_TIMEOUT_MS = 2 * 3_600_000;
export const ASSESS_TIMEOUT_MS = 6 * 3_600_000;

export type Mapping = { business: string; project: string; site: string; siteRef: string };
export type Scope = { business: string; project: string; site: string; owner: null };
export type Registry = {
  project: { findMany(args: typeof projectQuery): Promise<{ id: string; externalProjectId: string;
    sites: { id: string; siteRef: string | null }[] }[]> };
  crawl: { count(args: { where: Prisma.CrawlWhereInput }): Promise<number> };
};
export type Runner = (script: "evidence" | "assess", args: string[], log: string, timeoutMs: number) => Promise<number>;

const PREFIX = "platform:";
const exact = (value: string) => /^[^:\s]+$/.test(value);
export const scopeOf = (m: Mapping): Scope => ({ business: m.business, project: m.project, site: m.site, owner: null });
/** Opaque scope key: the history file prefix. Logs and reports carry this, never a customer id. */
export const scopeKey = (m: Mapping) => createHash("sha256")
  .update(JSON.stringify([m.business, m.project, m.site])).digest("hex");

const projectQuery = {
    where: { externalProjectId: { startsWith: PREFIX }, retiredAt: null, status: "ACTIVE", workspace: { status: "ACTIVE" } },
    select: { id: true, externalProjectId: true, sites: { where: { retiredAt: null }, select: { id: true, siteRef: true },
      orderBy: { id: "asc" } } },
    orderBy: { id: "asc" },
} satisfies Prisma.ProjectFindManyArgs;

/** All active exact platform mappings, plus an account of everything that is not one. */
export async function discoverMappings(db: Registry) {
  const projects = await db.project.findMany(projectQuery);
  const groups = new Map<string, typeof projects>();
  for (const p of projects) groups.set(p.externalProjectId, [...(groups.get(p.externalProjectId) ?? []), p]);
  const mappings: Mapping[] = [];
  const account = { ambiguousProjects: 0, ambiguousSites: 0, invalidProjects: 0, projectsWithoutSites: 0,
    sitesWithoutExactRef: 0 };
  for (const [ref, group] of groups) {
    const business = ref.slice(PREFIX.length);
    if (!exact(business)) { account.invalidProjects += group.length; continue; }
    // Two live projects for one customer is a registry fault; never pick one.
    if (group.length !== 1) {
      account.ambiguousProjects += group.length;
      account.ambiguousSites += group.reduce((n, p) => n + p.sites.length, 0);
      continue;
    }
    const [project] = group;
    if (!project.sites.length) account.projectsWithoutSites++;
    const refs = new Map<string | null, number>();
    for (const site of project.sites) refs.set(site.siteRef, (refs.get(site.siteRef) ?? 0) + 1);
    for (const site of project.sites) {
      if (site.siteRef === null || !exact(site.siteRef)) { account.sitesWithoutExactRef++; continue; }
      if (refs.get(site.siteRef) !== 1) { account.ambiguousSites++; continue; }
      mappings.push({ business, project: project.id, site: site.id, siteRef: site.siteRef });
    }
  }
  return { mappings, account };
}

/** Same files and digest as scripts/marketing-assess.ts reads. */
export function readCapture(dir: string): Snapshot {
  return Object.fromEntries(["context", ...collections, ...optionalSources, "changes", "crawlChanges"].map(name =>
    [name, JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8"))])) as Snapshot;
}

const context = z.object({ cutoff: z.string().datetime(),
  brief: z.object({ projectId: z.string().min(1), siteId: z.string().min(1) }).passthrough() }).passthrough();

/** Index one capture directory by exact native ids. A pair captured twice is ambiguous. */
export function indexCapture(dir: string) {
  const manifest = z.object({ cutoff: z.string().datetime(), sites: z.number().int().nonnegative() })
    .parse(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")));
  const subdirs = readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name)
    .sort((a, b) => Number(a) - Number(b));
  if (subdirs.length !== manifest.sites || subdirs.some((name, i) => name !== String(i + 1).padStart(3, "0")))
    throw Error("Incomplete capture");
  const byPair = new Map<string, string[]>();
  for (const name of subdirs) {
    const ctx = context.parse(JSON.parse(readFileSync(join(dir, name, "context.json"), "utf8")));
    if (ctx.cutoff !== manifest.cutoff) throw Error("Mixed capture cutoff");
    const pair = `${ctx.brief.projectId}\0${ctx.brief.siteId}`;
    byPair.set(pair, [...(byPair.get(pair) ?? []), join(dir, name)]);
  }
  return { cutoff: manifest.cutoff, byPair, total: subdirs.length };
}

function inside(child: string, parent: string) {
  const path = relative(parent, child);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
}

/** Private (0700-style) directory outside the checkout. */
export function privateDir(path: string, checkout: string) {
  if (!isAbsolute(path)) throw Error("Absolute private directory required");
  const root = realpathSync(path);
  if (!statSync(root).isDirectory() || statSync(root).mode & 0o077 || inside(root, realpathSync(checkout)))
    throw Error("Private directory outside the checkout required");
  return root;
}

/** The trusted dashboard root the web slot reads. Never the history, capture or cache root. */
export function dashboardDir(path: string, checkout: string, privateRoots: string[]) {
  if (!isAbsolute(path)) throw Error("Absolute dashboard root required");
  const root = realpathSync(path);
  if (!statSync(root).isDirectory() || statSync(root).mode & 0o022 || inside(root, realpathSync(checkout)) ||
      privateRoots.some(p => inside(root, p) || inside(p, root)))
    throw Error("Separate trusted dashboard root required");
  return root;
}

/** One fleet run at a time. systemd also never starts a running oneshot twice. */
export function acquireLock(path: string) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx", 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => { try { if (readFileSync(path, "utf8") === String(process.pid)) unlinkSync(path); } catch { /* gone */ } };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const pid = Number(readFileSync(path, "utf8"));
      let alive = Number.isInteger(pid) && pid > 0;
      if (alive) {
        try { process.kill(pid, 0); } catch (e) { alive = (e as NodeJS.ErrnoException).code === "EPERM"; }
      }
      if (alive) throw Error("Another fleet review is running");
      unlinkSync(path);
    }
  }
  throw Error("Fleet lock unavailable");
}

function ownerBound(history: History) {
  return history.team.scope.owner !== null || history.team.events.length > 0 || history.team.planRevision !== 0 ||
    (history.acceptedPlans?.length ?? 0) > 0 || history.outcomes.length > 0 || history.team.reviews.length > 0;
}

type Binding = z.infer<typeof bindingRows>[number];

function readBindings(root: string): Binding[] {
  return bindingRows.parse(JSON.parse(readFileSync(join(root, "bindings.json"), "utf8")));
}

function writeAtomic(root: string, name: string, data: string, replace = true) {
  const temp = join(root, `.${randomUUID()}.tmp`);
  writeFileSync(temp, data, { flag: "wx", mode: 0o440 });
  if (replace) renameSync(temp, join(root, name));
  else {
    try { linkSync(temp, join(root, name)); } finally { unlinkSync(temp); }
  }
}

function initializeBindings(root: string) {
  // Only a pristine dashboard can acquire an empty registry. Never make an
  // existing dashboard's orphaned reviews or attempts visible again.
  if (readdirSync(root).some(name => !/^\.[a-f0-9-]{36}\.tmp$/.test(name))) return;
  try { writeAtomic(root, "bindings.json", "[]", false); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

function clearAttempt(dashboard: string, digest: string) {
  try { unlinkSync(join(dashboard, attemptFile(digest))); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function recordAttempt(dashboard: string, digest: string, refresh: MarketingRefresh) {
  const record = attemptRecord.parse({ mappingDigest: digest, refresh });
  writeAtomic(dashboard, attemptFile(digest), JSON.stringify(record));
}

/** Copy one immutable version without ever replacing an existing file. */
function copyVersion(source: string, target: string, root: string) {
  const bytes = readFileSync(source);
  if (existsSync(target)) {
    if (!readFileSync(target).equals(bytes)) throw Error("Dashboard history diverged");
    return;
  }
  const temp = join(root, `.${randomUUID()}.tmp`);
  writeFileSync(temp, bytes, { flag: "wx", mode: 0o440 });
  try { linkSync(temp, target); } finally { unlinkSync(temp); }
}

/** A binding row that carries an owner, or a history that does, is never touched by this runner. */
export async function ownerProtected(m: Mapping, historyRoot: string, dashboard: string) {
  const rows = readBindings(dashboard).filter(b => b.project === m.project && b.site === m.site);
  if (rows.length > 1 || (rows.length && rows[0].business !== m.business)) throw Error("Ambiguous dashboard binding");
  if (rows.length) {
    if (rows[0].owner !== null) return true;
    if (!await readBoundReview(dashboard, rows[0])) throw Error("Invalid dashboard history");
  }
  let version = 0;
  while (existsSync(historyPath(historyRoot, scopeOf(m), version + 1))) version++;
  if (!version) return false;
  const head = JSON.parse(readFileSync(historyPath(historyRoot, scopeOf(m), version), "utf8")) as History;
  if (ownerBound(head)) return true;
  if (!isDeepStrictEqual(head.team.scope, scopeOf(m))) throw Error("Wrong private history scope");
  return false;
}

/** Publish the private head only when it is the complete review of this exact capture. */
export async function publish(m: Mapping, historyRoot: string, dashboard: string, expected: { cutoff: string; digest: string }) {
  const scope = scopeOf(m);
  const { version, history } = historyStore(historyRoot, scope).load();
  const last = history?.cycles.at(-1);
  if (!history || history.reviewAttempt || !last || last.affectedOnly || last.key !== `assessment:${expected.cutoff}` ||
      last.inputDigest !== expected.digest || ownerBound(history))
    throw Error("Incomplete review");
  const view = strategyView(history, scope);
  if (view.status !== "reviewed" || view.cutoff !== expected.cutoff) throw Error("Incomplete review");
  const before = readBindings(dashboard);
  const rows = before.filter(b => b.project === m.project && b.site === m.site);
  if (rows.length > 1 || rows.some(b => b.owner !== null || b.business !== m.business)) throw Error("Protected binding");
  const prior = rows[0];
  if (prior) {
    if (prior.version > version) throw Error("Dashboard ahead of history");
    const path = historyPath(dashboard, scope, prior.version);
    if (!readFileSync(prior.snapshot ? `${path}.snapshot` : path)
      .equals(readFileSync(historyPath(historyRoot, scope, prior.version)))) throw Error("Dashboard history diverged");
    if (prior.version === version) {
      if (!isDeepStrictEqual(await readBoundReview(dashboard, prior), view)) throw Error("Invalid dashboard view");
      return "unchanged" as const;
    }
  }
  const candidate = { ...scope, version, snapshot: true as const };
  const next = bindingRows.parse([...before.filter(b => b !== prior), candidate]);
  copyVersion(historyPath(historyRoot, scope, version), `${historyPath(dashboard, scope, version)}.snapshot`, dashboard);
  if (!isDeepStrictEqual(await readBoundReview(dashboard, candidate), view)) throw Error("Staged view differs from review");
  if (!isDeepStrictEqual(readBindings(dashboard), before)) throw Error("Dashboard bindings changed");
  writeAtomic(dashboard, "bindings.json", JSON.stringify(next));
  return "published" as const;
}

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const runIdSchema = z.string().regex(/^\d{8}T\d{9}Z-[0-9a-f]{8}$/);
const scopeState = z.object({
  state: z.enum(["pending", "published", "unchanged", "failed", "owner-bound", "duplicate-capture"]),
  attempts: z.number().int().min(0).max(ATTEMPTS_PER_CAPTURE),
  mappingDigest: digest.optional(), inputDigest: digest.optional(),
});
const manifestSchema = z.object({
  runId: runIdSchema, startedAt: z.string().datetime(), capture: z.string(), cutoff: z.string().datetime().optional(),
  complete: z.boolean(), scopes: z.record(digest, scopeState),
});
type Manifest = z.infer<typeof manifestSchema>;

function requireFreshCutoff(cutoff: string, now: Date) {
  const age = now.getTime() - Date.parse(cutoff);
  if (!(age >= 0 && age < RESUME_WINDOW_MS)) throw Error("Retry capture cutoff is stale or in the future");
}

function checkReplayHistory(m: Mapping, root: string, expected: { cutoff: string; digest: string }) {
  const { history } = historyStore(root, scopeOf(m)).load();
  const key = `assessment:${expected.cutoff}`;
  const attempt = history?.reviewAttempt;
  if (attempt && (attempt.key !== key || attempt.cutoff !== expected.cutoff || attempt.inputDigest !== expected.digest))
    throw Error("Retry does not match private attempt");
  const last = history?.cycles.at(-1);
  if (last && (Date.parse(last.cutoff) > Date.parse(expected.cutoff) ||
      ((last.key === key || last.cutoff === expected.cutoff) &&
        (last.key !== key || last.cutoff !== expected.cutoff || last.inputDigest !== expected.digest || last.affectedOnly))))
    throw Error("Retry does not match private review");
}

async function alreadyPublished(m: Mapping, dashboard: string, cutoff: string) {
  const rows = readBindings(dashboard).filter(b => b.project === m.project && b.site === m.site);
  if (rows.length > 1 || rows.some(b => b.owner !== null || b.business !== m.business)) throw Error("Protected binding");
  if (!rows.length) return false;
  const view = await readBoundReview(dashboard, rows[0]);
  if (view?.status !== "reviewed" || !view.cutoff) throw Error("Invalid dashboard view");
  return Date.parse(view.cutoff) >= Date.parse(cutoff);
}

export type FleetOptions = {
  state: string; history: string; dashboard: string; checkout: string;
  db: Registry; run: Runner; now?: () => Date; sleep?: (ms: number) => Promise<void>;
  retryFailed?: string;
};

/** Run the fleet or explicitly retry its failures. Scope detail stays in the private run directory. */
export async function runFleet(options: FleetOptions) {
  const now = options.now ?? (() => new Date());
  const sleep = options.sleep ?? (ms => new Promise(r => setTimeout(r, ms)));
  process.umask(0o077);
  const state = privateDir(options.state, options.checkout);
  const history = privateDir(options.history, options.checkout);
  if (state === history || inside(state, history) || inside(history, state)) throw Error("Separate state and history required");
  const dashboard = dashboardDir(options.dashboard, options.checkout, [state, history]);
  const release = acquireLock(join(state, "fleet.lock"));
  try {
    const runs = join(state, "runs");
    const captures = join(state, "captures");
    mkdirSync(runs, { recursive: true, mode: 0o700 });
    mkdirSync(captures, { recursive: true, mode: 0o700 });
    const save = (m: Manifest) => writeAtomicPrivate(join(runs, m.runId), "manifest.json", JSON.stringify(m, null, 2));

    const latest = readdirSync(runs).filter(id => existsSync(join(runs, id, "manifest.json"))).sort().at(-1);
    let manifest: Manifest | undefined;
    const retry = options.retryFailed !== undefined;
    if (retry) {
      const id = runIdSchema.parse(options.retryFailed);
      if (id !== latest) throw Error("Retry requires the latest fleet run ID");
      const dir = join(runs, id);
      const prior = manifestSchema.parse(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")));
      if (prior.runId !== id || !prior.complete || !prior.cutoff || !existsSync(join(dir, "report.json")))
        throw Error("Retry requires a completed fleet capture and report for this run ID");
      requireFreshCutoff(prior.cutoff, now());
      const capturePaths = Array.from({ length: ATTEMPTS_PER_RUN }, (_, i) => join(captures, i ? `${id}.${i + 1}` : id));
      if (!capturePaths.includes(prior.capture) || realpathSync(prior.capture) !== prior.capture)
        throw Error("Retry capture does not belong to this run ID");
      manifest = prior;
    } else if (latest) {
      // Resume the newest interrupted scheduled run while its capture is still current.
      const prior = JSON.parse(readFileSync(join(runs, latest, "manifest.json"), "utf8")) as Manifest;
      if (!prior.complete && prior.cutoff && now().getTime() - Date.parse(prior.startedAt) < RESUME_WINDOW_MS) manifest = prior;
    }
    const resumed = !retry && Boolean(manifest);
    if (!manifest) {
      const startedAt = now().toISOString();
      const runId = `${startedAt.replace(/[-:.]/g, "")}-${randomUUID().slice(0, 8)}`;
      mkdirSync(join(runs, runId), { mode: 0o700 });
      manifest = { runId, startedAt, capture: join(captures, runId), complete: false, scopes: {} };
      save(manifest);
      // The evidence script creates the directory itself; each attempt gets a new one.
      let code = 1;
      for (let attempt = 1; attempt <= ATTEMPTS_PER_RUN && code !== 0; attempt++) {
        if (attempt > 1) await sleep(RETRY_DELAYS_MS[Math.min(attempt - 2, RETRY_DELAYS_MS.length - 1)]);
        manifest.capture = join(captures, attempt === 1 ? runId : `${runId}.${attempt}`);
        code = await options.run("evidence", [manifest.capture], join(runs, runId, "evidence.log"), EVIDENCE_TIMEOUT_MS);
      }
      if (code !== 0) {
        save(manifest);
        return { runId: manifest.runId, resumed, captureFailed: true as const };
      }
      manifest.cutoff = indexCapture(manifest.capture).cutoff;
      save(manifest);
    }
    const capture = indexCapture(manifest.capture);
    if (retry && capture.cutoff !== manifest.cutoff) throw Error("Retry capture cutoff does not match the fleet run");
    const { mappings, account } = await discoverMappings(options.db);
    const candidates = retry ? mappings.filter(m => manifest.scopes[scopeKey(m)]?.state === "failed") : mappings;
    if (candidates.length) initializeBindings(dashboard);
    const counts = { mapped: candidates.length, captured: capture.total, unmappedCaptures: 0, uncrawled: 0, uncaptured: 0,
      duplicateCaptures: 0, ownerBound: 0, published: 0, unchanged: 0, failed: 0, ...account };
    let retrySkipped = retry ? Object.values(manifest.scopes).filter(e => e.state === "failed").length - candidates.length : 0;
    const mapped = new Set(mappings.map(m => `${m.project}\0${m.site}`));
    counts.unmappedCaptures = [...capture.byPair.keys()].filter(p => !mapped.has(p)).length;

    for (const m of candidates) {
      const key = scopeKey(m);
      const entry = manifest.scopes[key] ??= { state: "pending", attempts: 0 };
      const log = join(runs, manifest.runId, `${key.slice(0, 16)}${retry ? ".retry" : ""}.log`);
      try {
      const dirs = capture.byPair.get(`${m.project}\0${m.site}`) ?? [];
      if (!dirs.length) {
        if (retry) throw Error("Missing retry capture for scope");
        delete manifest.scopes[key];
        const crawled = await options.db.crawl.count({ where: { siteId: m.site, status: "COMPLETED",
          finishedAt: { lte: new Date(capture.cutoff) } } });
        if (crawled) counts.uncaptured++; else counts.uncrawled++;
        continue;
      }
      if (dirs.length > 1) { entry.state = "duplicate-capture"; counts.duplicateCaptures++; save(manifest); continue; }
      if (entry.state === "published" || entry.state === "unchanged") { counts[entry.state]++; continue; }
      const mapping = mappingDigest(m);
      const protectedByOwner = async () => {
        try {
          if (!await ownerProtected(m, history, dashboard)) return false;
        } catch (error) {
          // If ownership cannot be established, leave the failure in the private report only.
          clearAttempt(dashboard, mapping);
          throw error;
        }
        clearAttempt(dashboard, mapping);
        return true;
      };
      if (await protectedByOwner()) { entry.state = "owner-bound"; counts.ownerBound++; save(manifest); continue; }
      const snapshot = readCapture(dirs[0]);
      const { brief, cutoff } = context.parse(snapshot.context);
      if (brief.projectId !== m.project || brief.siteId !== m.site || cutoff !== capture.cutoff) throw Error("Capture mismatch");
      const expected = { cutoff: capture.cutoff, digest: captureDigest(snapshot) };
      if (retry && (!entry.mappingDigest || !entry.inputDigest)) throw Error("Missing exact retry mapping or capture pin");
      if (entry.mappingDigest && entry.mappingDigest !== mapping) {
        if (retry) { retrySkipped++; continue; }
        throw Error("Scope mapping changed");
      }
      if (entry.inputDigest && entry.inputDigest !== expected.digest) throw Error("Scope capture changed");
      let outcome: "published" | "unchanged" | "owner-bound" | undefined;
      if (retry && await alreadyPublished(m, dashboard, expected.cutoff)) outcome = "unchanged";
      for (let attempt = 1; attempt <= ATTEMPTS_PER_RUN && entry.attempts < ATTEMPTS_PER_CAPTURE && !outcome; attempt++) {
        if (attempt > 1) await sleep(RETRY_DELAYS_MS[Math.min(attempt - 2, RETRY_DELAYS_MS.length - 1)]);
        if (attempt > 1 && await protectedByOwner()) { outcome = "owner-bound"; break; }
        if (retry) {
          requireFreshCutoff(expected.cutoff, now());
          if (attempt > 1 && await alreadyPublished(m, dashboard, expected.cutoff)) { outcome = "unchanged"; break; }
          checkReplayHistory(m, history, expected);
        }
        entry.mappingDigest = mapping;
        entry.inputDigest = expected.digest;
        // Charge the capture before spawning; a crash cannot buy another attempt.
        entry.attempts++;
        save(manifest);
        const refresh = { cutoff: expected.cutoff, attemptedAt: now().toISOString(), attempt: entry.attempts };
        recordAttempt(dashboard, mapping, { ...refresh, state: "started" });
        const failAttempt = async () => {
          if (await protectedByOwner()) outcome = "owner-bound";
          else recordAttempt(dashboard, mapping, { ...refresh, state: "failed" });
        };
        let code: number;
        try {
          code = await options.run("assess", [dirs[0], history, m.business, m.siteRef, FLEET_DIRECTOR], log, ASSESS_TIMEOUT_MS);
        } catch (error) {
          await failAttempt();
          throw error;
        }
        if (code !== 0) { await failAttempt(); continue; }
        try {
          outcome = await publish(m, history, dashboard, expected);
        } catch (error) {
          appendPrivate(log, `publish: ${(error as Error).message}\n`);
          await failAttempt();
          // A rejected publication is not retried by re-running the model: the review is identical.
          break;
        }
      }
      if (outcome === "published" || outcome === "unchanged") {
        // A crash before cleanup still leaves the binding cutoff as the read-side guard.
        try { clearAttempt(dashboard, mapping); } catch { appendPrivate(log, "Could not clear assessment attempt\n"); }
      }
      entry.state = outcome ?? "failed";
      counts[outcome === "owner-bound" ? "ownerBound" : outcome ?? "failed"]++;
      } catch (error) {
        appendPrivate(log, `scope: ${(error as Error).message}\n`);
        entry.state = "failed";
        counts.failed++;
      }
      save(manifest);
    }
    const summary = { ...counts, ...(retry && { retry: true, retrySkipped }) };
    writeAtomicPrivate(join(runs, manifest.runId), retry ? "retry-report.json" : "report.json", JSON.stringify(summary, null, 2));
    // Explicit retries keep the run complete even mid-retry, so the scheduler
    // cannot accidentally resume one as an ordinary run and expand its scope.
    if (!retry) {
      manifest.complete = true;
      save(manifest);
    }
    return { runId: manifest.runId, resumed, captureFailed: false as const, cutoff: capture.cutoff, ...summary };
  } finally {
    release();
  }
}

function writeAtomicPrivate(dir: string, name: string, data: string) {
  const temp = join(dir, `.${randomUUID()}.tmp`);
  writeFileSync(temp, data, { flag: "wx", mode: 0o600 });
  renameSync(temp, join(dir, name));
}

function appendPrivate(path: string, line: string) {
  writeFileSync(path, line, { flag: "a", mode: 0o600 });
}
