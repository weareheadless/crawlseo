import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureDigest, historyPath, historyStore, type History } from "@/lib/research/marketing-cycle";
import { newTeam } from "@/lib/research/marketing-team";
import { strategyView } from "@/lib/research/marketing-runtime";
import { dashboardHistory } from "@/lib/platform/marketing-history";
import { attemptFile, mappingDigest } from "@/lib/platform/marketing-attempt";
import {
  acquireLock, ATTEMPTS_PER_CAPTURE, ATTEMPTS_PER_RUN, discoverMappings, FLEET_DIRECTOR, readCapture,
  RESUME_WINDOW_MS, runFleet, scopeKey, type Registry, type Runner,
} from "@/lib/research/marketing-fleet";
import { collections, optionalSources } from "@/lib/research/opportunity-session";

let base: string;
let state: string, history: string, dashboard: string;
const CUTOFF = "2027-01-04T06:00:00.000Z";
const NEXT = "2027-01-11T06:00:00.000Z";
const target = { business: "b1", project: "P1", site: "S1" };
const attemptPath = () => join(dashboard, attemptFile(mappingDigest({ ...target, siteRef: "r1" })));

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "fleet-"));
  [state, history, dashboard] = ["state", "history", "dashboard"].map(name => {
    const dir = join(base, name);
    mkdirSync(dir, { mode: 0o700 });
    return dir;
  });
  chmodSync(dashboard, 0o750);
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2027-02-01T00:00:00.000Z"));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(base, { recursive: true, force: true }); });

type Row = { id: string; externalProjectId: string; sites: { id: string; siteRef: string | null }[] };
function registry(projects: Row[], crawled: string[] = []): Registry {
  return { project: { findMany: vi.fn(async () => projects) },
    crawl: { count: vi.fn(async (args: unknown) => crawled.includes((args as { where: { siteId: string } }).where.siteId) ? 1 : 0) } };
}

/** Disposable stand-in for scripts/opportunity-evidence.ts: one numbered directory per captured site. */
function evidence(pairs: [string, string][], cutoff = CUTOFF) {
  return (dir: string) => {
    mkdirSync(dir, { mode: 0o700 });
    pairs.forEach(([projectId, siteId], i) => {
      const sub = join(dir, String(i + 1).padStart(3, "0"));
      mkdirSync(sub, { mode: 0o700 });
      writeFileSync(join(sub, "context.json"), JSON.stringify({ cutoff, brief: { projectId, siteId } }));
      for (const name of [...collections, ...optionalSources, "changes", "crawlChanges"])
        writeFileSync(join(sub, `${name}.json`), "[]");
    });
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ cutoff, sites: pairs.length }));
  };
}

/** Disposable stand-in for scripts/marketing-assess.ts: commits a complete review of the capture. */
function assess(capture: string, root: string, business: string, project: string, site: string) {
  const scope = { business, project, site, owner: null };
  const store = historyStore(root, scope);
  if (!store.load().version) store.commit(0, { team: newTeam(scope, 0, []), cycles: [], outcomes: [], acceptedPlans: [] });
  const snapshot = readCapture(capture);
  const cutoff = (snapshot.context as { cutoff: string }).cutoff;
  const { version, history: head } = store.load();
  const key = `assessment:${cutoff}`;
  if (head!.cycles.some(c => c.key === key)) return;
  const next: History = structuredClone(head!);
  delete next.reviewAttempt; // a completed review clears the attempt, as the runtime does
  next.cycles.push({ key, cutoff, planRevision: 0, affectedOnly: false, inputDigest: captureDigest(snapshot),
    reports: {} as never, output: { opportunities: [] }, reviewedEvents: [], evidence: [],
    decision: { objective: "O", audience: "A", offer: "F", channels: [], rationale: "R", measure: "M",
      window: "W", continuity: "C", decisions: [] } as never });
  store.commit(version, next);
}

function runner(capture: (dir: string) => void, projects: Row[], fail = new Set<string>()) {
  const calls: { script: string; args: string[] }[] = [];
  const run: Runner = async (script, args) => {
    calls.push({ script, args });
    if (script === "evidence") { capture(args[0]); return 0; }
    const [dir, root, business, siteRef, director] = args;
    expect(director).toBe(FLEET_DIRECTOR);
    const project = projects.find(p => p.externalProjectId === `platform:${business}`)!;
    const site = project.sites.find(s => s.siteRef === siteRef)!;
    if (fail.has(site.id)) {
      // A failed attempt leaves running and failed versions in the private history.
      const scope = { business, project: project.id, site: site.id, owner: null };
      const store = historyStore(root, scope);
      if (!store.load().version) store.commit(0, { team: newTeam(scope, 0, []), cycles: [], outcomes: [], acceptedPlans: [] });
      const { version, history: head } = store.load();
      const snapshot = readCapture(dir);
      const cutoff = snapshot.context.cutoff as string;
      store.commit(version, { ...head!, reviewAttempt: {
        key: `assessment:${cutoff}`, cutoff, inputDigest: captureDigest(snapshot), state: "failed",
      } });
      return 1;
    }
    assess(dir, root, business, project.id, site.id);
    return 0;
  };
  return { run, calls };
}

const fleet = (db: Registry, run: Runner, now = new Date(CUTOFF), retryFailed?: string) =>
  runFleet({ state, history, dashboard, checkout: process.cwd(), db, run, now: () => now, sleep: async () => {}, retryFailed });

const runFile = (id: string, name: string) => join(state, "runs", id, name);
const retryNow = new Date("2027-01-04T09:00:00.000Z");

const projects: Row[] = [
  { id: "P1", externalProjectId: "platform:b1", sites: [{ id: "S1", siteRef: "r1" }, { id: "S1b", siteRef: null }] },
  { id: "P2", externalProjectId: "platform:b2", sites: [{ id: "S2", siteRef: "r2" }] },
  { id: "P3", externalProjectId: "platform:b3", sites: [{ id: "S3", siteRef: "r3" }] },
  { id: "P4a", externalProjectId: "platform:b4", sites: [{ id: "S4a", siteRef: "r4" }] },
  { id: "P4b", externalProjectId: "platform:b4", sites: [{ id: "S4b", siteRef: "r4" }] },
  { id: "P5", externalProjectId: "platform:b5", sites: [] },
];

it("accounts for every registry row and never picks one of two projects for a customer", async () => {
  const { mappings, account } = await discoverMappings(registry(projects));
  expect(mappings.map(m => m.site)).toEqual(["S1", "S2", "S3"]);
  expect(account).toEqual({ ambiguousProjects: 2, ambiguousSites: 2, invalidProjects: 0, projectsWithoutSites: 1,
    sitesWithoutExactRef: 1 });
});

it("rejects duplicate site refs without losing the other site", async () => {
  const { mappings, account } = await discoverMappings(registry([{ ...projects[0], sites: [
    { id: "A", siteRef: "same" }, { id: "B", siteRef: "same" }, { id: "C", siteRef: "unique" },
  ] }]));
  expect(account.ambiguousSites).toBe(2);
  expect(mappings.map(m => m.site)).toEqual(["C"]);
});

it("keeps a legacy view readable when staging fails, and still publishes a sibling", async () => {
  const one = [projects[0]];
  await fleet(registry(one), runner(evidence([["P1", "S1"]]), one).run);
  const target = { business: "b1", project: "P1", site: "S1" };
  const scope = { ...target, owner: null };
  chmodSync(join(dashboard, "bindings.json"), 0o600);
  writeFileSync(join(dashboard, "bindings.json"), JSON.stringify([{ ...scope, version: 2 }]));
  writeFileSync(historyPath(dashboard, scope, 2), readFileSync(historyPath(history, scope, 2)));
  vi.stubEnv("MARKETING_DASHBOARD_ROOT", dashboard);
  const good = await dashboardHistory(target, "r1");
  expect(good?.status).toBe("reviewed");
  writeFileSync(historyPath(dashboard, scope, 3) + ".snapshot", "invalid");
  const two = projects.slice(0, 2);
  const next = "2027-01-11T06:00:00.000Z";
  const { run } = runner(evidence([["P1", "S1"], ["P2", "S2"]], next), two);
  expect(await fleet(registry(two), run, new Date(next))).toMatchObject({ failed: 1, published: 1 });
  expect(await dashboardHistory(target, "r1")).toEqual({ ...good, refresh: {
    state: "failed", cutoff: next, attemptedAt: next, attempt: 1,
  } });
});

it("recovers an interrupted legacy upgrade and rejects a divergent bound snapshot", async () => {
  const one = [projects[0]];
  const target = { business: "b1", project: "P1", site: "S1" };
  const scope = { ...target, owner: null };
  const runAt = (date: string) => fleet(registry(one), runner(evidence([["P1", "S1"]], date), one).run, new Date(date));
  await runAt(CUTOFF);
  const bindings = join(dashboard, "bindings.json");
  chmodSync(bindings, 0o600);
  writeFileSync(bindings, JSON.stringify([{ ...scope, version: 2 }]));
  writeFileSync(historyPath(dashboard, scope, 2), readFileSync(historyPath(history, scope, 2)));
  const legacy = readFileSync(bindings);
  const next = "2027-01-11T06:00:00.000Z";
  expect(await runAt(next)).toMatchObject({ published: 1 });
  // Simulate death after linking the immutable snapshot but before swapping bindings.
  chmodSync(bindings, 0o600);
  writeFileSync(bindings, legacy);
  vi.stubEnv("MARKETING_DASHBOARD_ROOT", dashboard);
  expect(await dashboardHistory(target, "r1")).toMatchObject({ cutoff: CUTOFF });
  expect(await runAt(next)).toMatchObject({ published: 1 });
  const good = await dashboardHistory(target, "r1");
  expect(good).toMatchObject({ cutoff: next });
  const privateHead = historyPath(history, scope, 3);
  chmodSync(privateHead, 0o600);
  writeFileSync(privateHead, readFileSync(privateHead, "utf8") + "\n");
  expect(await runAt("2027-01-18T06:00:00.000Z")).toMatchObject({ failed: 1, published: 0 });
  expect(await dashboardHistory(target, "r1")).toEqual({ ...good, refresh: {
    state: "failed", cutoff: "2027-01-18T06:00:00.000Z", attemptedAt: "2027-01-18T06:00:00.000Z", attempt: 1,
  } });
});

it("publishes complete reviews, accounts for gaps and leaves other bindings untouched", async () => {
  const other = { business: "x", project: "PX", site: "SX", owner: "someone", version: 3 };
  writeFileSync(join(dashboard, "bindings.json"), JSON.stringify([other]));
  // S2 crawled but not captured; S3 never crawled; S9 captured but not a platform mapping.
  const { run, calls } = runner(evidence([["P1", "S1"], ["P9", "S9"]]), projects);
  const result = await fleet(registry(projects, ["S2"]), run);
  expect(result).toMatchObject({ captureFailed: false, mapped: 3, captured: 2, published: 1, failed: 0,
    uncaptured: 1, uncrawled: 1, unmappedCaptures: 1, ambiguousProjects: 2, sitesWithoutExactRef: 1 });
  expect(calls.filter(c => c.script === "evidence")).toHaveLength(1);
  expect(calls.filter(c => c.script === "assess")).toHaveLength(1);
  const bindings = JSON.parse(readFileSync(join(dashboard, "bindings.json"), "utf8"));
  expect(bindings).toEqual([other, { business: "b1", project: "P1", site: "S1", owner: null, version: 2, snapshot: true }]);
  vi.stubEnv("MARKETING_DASHBOARD_ROOT", dashboard);
  const view = await dashboardHistory(target, "r1");
  expect(view).toMatchObject({ status: "reviewed", cutoff: CUTOFF });
  // Only history files and bindings reach the dashboard; no capture, cache or log.
  expect(readdirSync(dashboard).sort()).toEqual([
    historyPath("", { business: "b1", project: "P1", site: "S1", owner: null }, 2) + ".snapshot", "bindings.json"].sort());
  expect(readdirSync(state).sort()).toEqual(["captures", "runs"]);
});

it("keeps the last good review when a later assessment fails, within bounded attempts", async () => {
  const one = [projects[0]];
  await fleet(registry(one), runner(evidence([["P1", "S1"]]), one).run);
  const before = readFileSync(join(dashboard, "bindings.json"), "utf8");
  vi.stubEnv("MARKETING_DASHBOARD_ROOT", dashboard);
  const good = await dashboardHistory(target, "r1");
  const files = readdirSync(dashboard).sort();
  const { run, calls } = runner(evidence([["P1", "S1"]], "2027-01-11T06:00:00.000Z"), one, new Set(["S1"]));
  const result = await fleet(registry(one), run, new Date("2027-01-11T06:00:00.000Z"));
  expect(result).toMatchObject({ failed: 1, published: 0 });
  expect(calls.filter(c => c.script === "assess")).toHaveLength(ATTEMPTS_PER_RUN);
  expect(readFileSync(join(dashboard, "bindings.json"), "utf8")).toBe(before);
  expect(readdirSync(dashboard).sort()).toEqual([...files, attemptFile(mappingDigest({ ...target, siteRef: "r1" }))].sort());
  expect(await dashboardHistory(target, "r1")).toEqual({ ...good, refresh: {
    state: "failed", cutoff: NEXT, attemptedAt: NEXT, attempt: ATTEMPTS_PER_RUN,
  } });
  const stored = JSON.parse(readFileSync(attemptPath(), "utf8"));
  chmodSync(attemptPath(), 0o600);
  for (const bytes of [
    "{",
    JSON.stringify({ ...stored, refresh: { ...stored.refresh, cutoff: CUTOFF } }),
    JSON.stringify({ ...stored, refresh: { ...stored.refresh, cutoff: "2027-01-03T06:00:00.000Z" } }),
    JSON.stringify({ ...stored, refresh: { ...stored.refresh, attempt: 0 } }),
    JSON.stringify({ ...stored, refresh: { ...stored.refresh, state: "running" } }),
    JSON.stringify({ ...stored, refresh: { ...stored.refresh, attemptedAt: "2028-01-11T06:00:00.000Z" } }),
    JSON.stringify({ ...stored, refresh: { ...stored.refresh, attemptedAt: CUTOFF } }),
  ]) {
    writeFileSync(attemptPath(), bytes);
    expect(await dashboardHistory(target, "r1")).toEqual(good);
  }
  rmSync(attemptPath());
  expect(await dashboardHistory(target, "r1")).toEqual(good);
  // The private history keeps every attempt.
  expect(historyStore(history, { business: "b1", project: "P1", site: "S1", owner: null }).load().version).toBeGreaterThan(2);
});

it("resumes an interrupted run on its own capture and replays a completed review unchanged", async () => {
  const one = [projects[0], projects[1]];
  const first = runner(evidence([["P1", "S1"], ["P2", "S2"]]), one, new Set(["S2"]));
  await fleet(registry(one), first.run);
  // Simulate an interruption after S1 published: mark the run incomplete.
  const runId = readdirSync(join(state, "runs"))[0];
  const manifestPath = join(state, "runs", runId, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, complete: false }));
  const second = runner(() => { throw Error("must not capture again"); }, one);
  const result = await fleet(registry(one), second.run, new Date("2027-01-04T09:00:00.000Z"));
  expect(result).toMatchObject({ resumed: true, runId, published: 2 });
  // S2 resumes with its remaining attempts; S1 is not re-run.
  expect(second.calls.map(c => c.args[3])).toEqual(["r2"]);
  // A new run on the same evidence replays: nothing changes.
  const before = readFileSync(join(dashboard, "bindings.json"), "utf8");
  const third = runner(evidence([["P1", "S1"], ["P2", "S2"]]), one);
  expect(await fleet(registry(one), third.run, new Date("2027-01-05T09:00:00.000Z")))
    .toMatchObject({ resumed: false, unchanged: 2, published: 0 });
  expect(readFileSync(join(dashboard, "bindings.json"), "utf8")).toBe(before);
});

it("never assesses or rebinds an owner-bound scope", async () => {
  const one = [projects[0], projects[1]];
  writeFileSync(join(dashboard, "bindings.json"), JSON.stringify([{ business: "b1", project: "P1", site: "S1", owner: "o", version: 1 }]));
  const scope = { business: "b2", project: "P2", site: "S2", owner: null };
  const team = newTeam(scope, 0, []);
  team.planRevision = 1;
  historyStore(history, scope).commit(0, { team, cycles: [], outcomes: [], acceptedPlans: [] });
  const { run, calls } = runner(evidence([["P1", "S1"], ["P2", "S2"]]), one);
  expect(await fleet(registry(one), run)).toMatchObject({ ownerBound: 2, published: 0 });
  expect(calls.filter(c => c.script === "assess")).toHaveLength(0);
  expect(JSON.parse(readFileSync(join(dashboard, "bindings.json"), "utf8"))).toHaveLength(1);
});

it("refuses overlapping runs and unsafe roots", async () => {
  const release = acquireLock(join(state, "fleet.lock"));
  const { run } = runner(evidence([]), []);
  await expect(fleet(registry([]), run)).rejects.toThrow("Another fleet review is running");
  release();
  expect(existsSync(join(state, "fleet.lock"))).toBe(false);
  chmodSync(state, 0o755);
  await expect(fleet(registry([]), run)).rejects.toThrow("Private directory");
  chmodSync(state, 0o700);
  await expect(runFleet({ state, history, dashboard: history, checkout: process.cwd(), db: registry([]), run }))
    .rejects.toThrow("Separate trusted dashboard root");
  await expect(runFleet({ state, history, dashboard: join(process.cwd(), "docs"), checkout: process.cwd(),
    db: registry([]), run })).rejects.toThrow("Separate trusted dashboard root");
});

it("rejects a successful exit that did not record this capture's complete review", async () => {
  const one = [projects[0]];
  const run: Runner = async (script, args) => {
    if (script === "evidence") { evidence([["P1", "S1"]])(args[0]); return 0; }
    const scope = { business: "b1", project: "P1", site: "S1", owner: null };
    if (!historyStore(history, scope).load().version)
      historyStore(history, scope).commit(0, { team: newTeam(scope, 0, []), cycles: [], outcomes: [], acceptedPlans: [] });
    return 0;
  };
  expect(await fleet(registry(one), run)).toMatchObject({ failed: 1, published: 0 });
  expect(readFileSync(join(dashboard, "bindings.json"), "utf8")).toBe("[]");
  vi.stubEnv("MARKETING_DASHBOARD_ROOT", dashboard);
  expect(await dashboardHistory(target, "r1")).toEqual({ scope: target, status: "failed", planRevision: 0, items: [], questions: [], refresh: {
    state: "failed", cutoff: CUTOFF, attemptedAt: CUTOFF, attempt: 1,
  } });
  expect(strategyView(historyStore(history, { business: "b1", project: "P1", site: "S1", owner: null }).load().history!,
    { business: "b1", project: "P1", site: "S1", owner: null }).status).toBe("unreviewed");
});

it("keeps a failure private if the subprocess leaves unreadable history", async () => {
  const run: Runner = async (script, args) => {
    if (script === "evidence") { evidence([["P1", "S1"]])(args[0]); return 0; }
    writeFileSync(historyPath(history, { ...target, owner: null }, 1), "{");
    return 0;
  };
  const db = registry([projects[0]]);
  expect(await fleet(db, run)).toMatchObject({ failed: 1, published: 0 });
  vi.stubEnv("MARKETING_DASHBOARD_ROOT", dashboard);
  expect(await dashboardHistory(target, "r1")).toBeNull();
  expect(existsSync(attemptPath())).toBe(false);
});

it("does not recreate a missing registry over an orphaned attempt", async () => {
  const db = registry([projects[0]]);
  const first = runner(evidence([["P1", "S1"]]), [projects[0]], new Set(["S1"]));
  await fleet(db, first.run);
  expect(existsSync(attemptPath())).toBe(true);
  vi.stubEnv("MARKETING_DASHBOARD_ROOT", dashboard);
  rmSync(join(dashboard, "bindings.json"));
  const retry = vi.fn<Runner>(async (script, args) => {
    expect(script).toBe("evidence");
    evidence([["P1", "S1"]], NEXT)(args[0]);
    return 0;
  });
  expect(await fleet(db, retry, new Date(NEXT))).toMatchObject({ failed: 1, published: 0 });
  expect(retry).toHaveBeenCalledTimes(1);
  await expect(dashboardHistory(target, "r1")).rejects.toThrow("ENOENT");
});

it("refuses an ambiguous or foreign binding before invoking the assessment", async () => {
  const row = { ...target, version: 1, owner: null };
  for (const rows of [[row, row], [{ ...row, business: "other" }]]) {
    writeFileSync(join(dashboard, "bindings.json"), JSON.stringify(rows));
    const { run, calls } = runner(evidence([["P1", "S1"]]), [projects[0]]);
    expect(await fleet(registry([projects[0]]), run)).toMatchObject({ failed: 1, published: 0 });
    expect(calls.map(c => c.script)).toEqual(["evidence"]);
    expect(existsSync(attemptPath())).toBe(false);
  }
});

it("retries only the failed mapping on the original capture and keeps the original report and sibling snapshot", async () => {
  const original = projects.slice(0, 2);
  const first = runner(evidence([["P1", "S1"], ["P2", "S2"], ["P3", "S3"]]), original, new Set(["S2"]));
  const { runId } = await fleet(registry(original), first.run);
  const report = readFileSync(runFile(runId, "report.json"));
  const bindings = join(dashboard, "bindings.json");
  const [sibling] = JSON.parse(readFileSync(bindings, "utf8"));
  vi.stubEnv("MARKETING_DASHBOARD_ROOT", dashboard);
  const failedTarget = { business: "b2", project: "P2", site: "S2" };
  expect(await dashboardHistory(failedTarget, "r2")).toMatchObject({ refresh: { state: "failed", attempt: 3 } });
  const retry = runner(() => { throw Error("must not recapture"); }, projects);
  const result = await fleet(registry(projects.slice(0, 3)), async (...args) => {
    expect(await dashboardHistory(failedTarget, "r2")).toMatchObject({ refresh: {
      state: "started", cutoff: CUTOFF, attemptedAt: retryNow.toISOString(), attempt: 4,
    } });
    return retry.run(...args);
  }, retryNow, runId);
  expect(result).toMatchObject({ runId, retry: true, published: 1, failed: 0, mapped: 1, cutoff: CUTOFF });
  const originalAssessment = first.calls.find(c => c.script === "assess" && c.args[3] === "r2");
  expect(retry.calls).toEqual([originalAssessment]);
  expect(JSON.parse(readFileSync(bindings, "utf8"))[0]).toEqual(sibling);
  expect(readFileSync(runFile(runId, "report.json"))).toEqual(report);
  expect(await dashboardHistory(failedTarget, "r2")).not.toHaveProperty("refresh");
  expect(JSON.parse(readFileSync(runFile(runId, "retry-report.json"), "utf8"))).toMatchObject({ published: 1 });
  expect(await fleet(registry(projects), retry.run, retryNow, runId)).toMatchObject({ mapped: 0 });
  // A crash after switching the binding but before saving the scope status
  // must not launch another assessment, even if the attempt budget remains.
  const path = runFile(runId, "manifest.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  manifest.scopes[scopeKey({ business: "b2", project: "P2", site: "S2", siteRef: "r2" })].state = "failed";
  writeFileSync(path, JSON.stringify(manifest));
  const published = readFileSync(bindings);
  expect(await fleet(registry(projects), retry.run, retryNow, runId)).toMatchObject({ unchanged: 1, published: 0 });
  expect(readFileSync(bindings)).toEqual(published);
  expect(retry.calls).toHaveLength(1);
});

it("leaves a dated start when the process dies during an assessment, then resumes the same capture", async () => {
  const one = [projects[0]];
  const fixture = join(base, "fixture");
  evidence([["P1", "S1"]])(fixture);
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { cpSync } from "node:fs";
    import { runFleet } from "./lib/research/marketing-fleet.ts";
    const [state, history, dashboard, fixture, cutoff, projects] = process.argv.slice(1);
    await runFleet({ state, history, dashboard, checkout: process.cwd(), now: () => new Date(cutoff),
      db: { project: { findMany: async () => JSON.parse(projects) }, crawl: { count: async () => 0 } },
      run: async (script, args) => {
        if (script === "evidence") { cpSync(fixture, args[0], { recursive: true }); return 0; }
        process.kill(process.pid, "SIGKILL");
      },
    });
  `, state, history, dashboard, fixture, CUTOFF, JSON.stringify(one)], { stdio: "inherit" });
  expect(await once(child, "exit")).toEqual([null, "SIGKILL"]);
  vi.stubEnv("MARKETING_DASHBOARD_ROOT", dashboard);
  expect(await dashboardHistory(target, "r1")).toEqual({ scope: target, status: "unreviewed", planRevision: 0, items: [], questions: [], refresh: {
    state: "started", cutoff: CUTOFF, attemptedAt: CUTOFF, attempt: 1,
  } });
  const run = runner(() => { throw Error("must not recapture"); }, one);
  expect(await fleet(registry(one), run.run, retryNow)).toMatchObject({ resumed: true, published: 1 });
  expect(run.calls.map(call => call.script)).toEqual(["assess"]);
  expect(await dashboardHistory(target, "r1")).not.toHaveProperty("refresh");
});

it("records a thrown assessment without exposing its error, and clears it when the scope becomes owner-protected", async () => {
  const one = [projects[0]];
  const run = vi.fn<Runner>(async (script, args) => {
    if (script === "evidence") { evidence([["P1", "S1"]])(args[0]); return 0; }
    throw Error("private subprocess output");
  });
  const { runId } = await fleet(registry(one), run);
  vi.stubEnv("MARKETING_DASHBOARD_ROOT", dashboard);
  expect(readFileSync(attemptPath(), "utf8")).not.toContain("private subprocess output");
  expect(await dashboardHistory(target, "r1")).toMatchObject({ refresh: { state: "failed", attempt: 1 } });
  const scope = { ...target, owner: null };
  const team = newTeam(scope, 0, []);
  team.planRevision = 1;
  historyStore(history, scope).commit(0, { team, cycles: [], outcomes: [] });
  run.mockClear();
  expect(await fleet(registry(one), run, retryNow, runId)).toMatchObject({ ownerBound: 1 });
  expect(run).not.toHaveBeenCalled();
  expect(await dashboardHistory(target, "r1")).toBeNull();
});

it("refuses missing, nonlatest, incomplete, mismatched and expired retry captures before running anything", async () => {
  const one = [projects[0]];
  const db = registry(one);
  const run = vi.fn<Runner>();
  await expect(fleet(db, run, retryNow, "20270104T060000000Z-12345678")).rejects.toThrow("latest fleet run ID");
  const first = await fleet(db, runner(evidence([["P1", "S1"]]), one).run);
  const latestCutoff = "2027-01-05T06:00:00.000Z";
  const fresh = new Date(latestCutoff);
  const latest = await fleet(db, runner(evidence([["P1", "S1"]], latestCutoff), one, new Set(["S1"])).run, fresh);
  await expect(fleet(db, run, fresh, first.runId)).rejects.toThrow("latest fleet run ID");
  await expect(fleet(db, run, new Date(fresh.getTime() + RESUME_WINDOW_MS), latest.runId)).rejects.toThrow("stale");
  const path = runFile(latest.runId, "manifest.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  for (const [change, reason] of [
    [{ complete: false }, "completed fleet capture"],
    [{ runId: first.runId }, "completed fleet capture"],
    [{ cutoff: CUTOFF }, "cutoff does not match"],
    [{ capture: join(state, "captures", first.runId) }, "does not belong"],
  ] as const) {
    writeFileSync(path, JSON.stringify({ ...manifest, ...change }));
    await expect(fleet(db, run, fresh, latest.runId)).rejects.toThrow(reason);
  }
  writeFileSync(path, JSON.stringify(manifest));
  rmSync(runFile(latest.runId, "report.json"));
  await expect(fleet(db, run, fresh, latest.runId)).rejects.toThrow("completed fleet capture");
  expect(run).not.toHaveBeenCalled();
});

it("does not assess a failed scope if its ref changed, its binding gained an owner, or its capture is duplicated", async () => {
  const three = projects.slice(0, 3);
  const first = runner(evidence([["P1", "S1"], ["P2", "S2"], ["P3", "S3"], ["P9", "S9"]]), three,
    new Set(["S1", "S2", "S3"]));
  const { runId } = await fleet(registry(three), first.run);
  chmodSync(join(dashboard, "bindings.json"), 0o600);
  writeFileSync(join(dashboard, "bindings.json"), JSON.stringify([
    { business: "b2", project: "P2", site: "S2", owner: "owner", version: 1 },
  ]));
  const capture = first.calls[0].args[0];
  writeFileSync(join(capture, "004", "context.json"), readFileSync(join(capture, "003", "context.json")));
  const current = [{ ...three[0], sites: [{ id: "S1", siteRef: "changed" }] }, ...three.slice(1)];
  const retry = vi.fn<Runner>();
  expect(await fleet(registry(current), retry, retryNow, runId))
    .toMatchObject({ retrySkipped: 1, ownerBound: 1, duplicateCaptures: 1, published: 0 });
  expect(retry).not.toHaveBeenCalled();
});

it("refuses unpinned legacy failures, changed evidence and conflicting private attempts", async () => {
  const one = [projects[0]];
  const db = registry(one);
  const first = runner(evidence([["P1", "S1"]]), one, new Set(["S1"]));
  const { runId } = await fleet(db, first.run);
  const path = runFile(runId, "manifest.json");
  const scope = { business: "b1", project: "P1", site: "S1", owner: null };
  const key = scopeKey({ ...scope, siteRef: "r1" });
  const original = readFileSync(path, "utf8");
  const legacy = JSON.parse(original);
  legacy.scopes[key] = { state: "failed", attempts: ATTEMPTS_PER_RUN };
  writeFileSync(path, JSON.stringify(legacy));
  const retry = vi.fn<Runner>();
  expect(await fleet(db, retry, retryNow, runId)).toMatchObject({ failed: 1 });
  expect(readFileSync(runFile(runId, `${key.slice(0, 16)}.retry.log`), "utf8")).toContain("Missing exact retry mapping");
  writeFileSync(path, original);
  const file = join(first.calls[0].args[0], "001", "search.json");
  writeFileSync(file, JSON.stringify([{ id: "unexpected" }]));
  expect(await fleet(db, retry, retryNow, runId)).toMatchObject({ failed: 1 });
  writeFileSync(file, "[]");
  const store = historyStore(history, scope);
  const { version, history: head } = store.load();
  store.commit(version, { ...head!, reviewAttempt: { ...head!.reviewAttempt!, inputDigest: "wrong" } });
  expect(await fleet(db, retry, retryNow, runId)).toMatchObject({ failed: 1 });
  const log = readFileSync(runFile(runId, `${key.slice(0, 16)}.retry.log`), "utf8");
  expect(log).toContain("Scope capture changed");
  expect(log).toContain("Retry does not match private attempt");
  expect(retry).not.toHaveBeenCalled();
});

it("charges interrupted retry attempts to the original capture budget", async () => {
  const one = [projects[0]];
  const db = registry(one);
  const first = runner(evidence([["P1", "S1"]]), one, new Set(["S1"]));
  const { runId } = await fleet(db, first.run);
  const report = readFileSync(runFile(runId, "report.json"));
  let calls = 0;
  const interrupted: Runner = async script => {
    expect(script).toBe("assess");
    calls++;
    // Model a process interruption after the first charged launch.
    return 1;
  };
  await expect(runFleet({ state, history, dashboard, checkout: process.cwd(), db, run: interrupted, now: () => retryNow,
    retryFailed: runId, sleep: async () => { throw Error("interrupted"); } })).resolves.toMatchObject({ failed: 1 });
  expect(calls).toBe(1);
  await fleet(db, interrupted, retryNow, runId);
  await fleet(db, interrupted, retryNow, runId);
  expect(calls + ATTEMPTS_PER_RUN).toBe(ATTEMPTS_PER_CAPTURE);
  expect(readFileSync(runFile(runId, "report.json"))).toEqual(report);
});
