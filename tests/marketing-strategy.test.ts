import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { historyPath, historyStore, projectPlan, type History } from "@/lib/research/marketing-cycle";
import { citedSources } from "@/lib/research/marketing-sources";
import { opportunitySession } from "@/lib/research/opportunity-session";
import { opportunityChain } from "@/lib/ai/provider-chain";
import { dashboardHistory } from "@/lib/platform/marketing-history";
import { attemptFile, mappingDigest } from "@/lib/platform/marketing-attempt";
import { GET as strategy } from "@/app/api/internal/platform/projects/[projectId]/strategy/route";
import { GET as scopeRead } from "@/app/api/internal/platform/projects/[projectId]/strategy/scope/route";
import { readMarketingStrategy } from "@/lib/platform/marketing-strategy";
import { newTeam, receiveFact } from "@/lib/research/marketing-team";
import { strategyView } from "@/lib/research/marketing-runtime";

const registry = vi.hoisted(() => ({
  project: { findMany: vi.fn() }, site: { findFirst: vi.fn(), findMany: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ db: registry }));
afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks(); });

it("preserves provisional findings and validates the complete final report", async () => {
  vi.stubEnv("AI_GATEWAY_URL", "https://gateway.invalid");
  vi.stubEnv("AI_GATEWAY_TOKEN", "test");
  const done = { notes: "Checked pages", findings: [] };
  const infer = vi.fn().mockResolvedValueOnce({ collection: "pages" })
    .mockResolvedValueOnce({ ...done, read: { collection: "pages" } })
    .mockResolvedValueOnce({ findings: [{}], read: { collection: "pages" } })
    .mockResolvedValueOnce({ findings: [{}] })
    .mockResolvedValueOnce(done);
  const log = vi.fn();
  await expect(opportunitySession({ context: { pages: 1, search: 0, totals: 0, ga4: 0, work: 0, competition: 0, research: 0 },
    pages: [{ id: "page" }], search: [], totals: [],
    ga4: [], work: [], competition: [], research: [] }, undefined, log, infer, { investigate: "search" }))
    .resolves.toEqual(done);
  expect(log.mock.calls.filter(([event]) => event.read)).toHaveLength(3);
  expect(log.mock.calls.filter(([event]) => event.provisional)).toHaveLength(1);
  expect(log.mock.calls.filter(([event]) => event.correction)).toHaveLength(1);
});

it("pins model identities using the catalog spelling at each Gateway provider", () => {
  vi.stubEnv("AI_GATEWAY_URL", "https://gateway.invalid");
  vi.stubEnv("AI_GATEWAY_TOKEN", "test");
  for (const role of ["investigation", "discovery", "review"] as const) {
    const chain = opportunityChain(role);
    expect(chain.find(c => c.provider === "COMMANDCODE")?.model).toBe(chain[0].model);
    expect(chain.find(c => c.provider === "OPENROUTER")?.model).toBe(`openai/${chain[0].model}`);
  }
});

it("allows a bound assessment before designation but refuses all owner events and plans", async () => {
  const root = mkdtempSync(join(tmpdir(), "assessment-"));
  try {
    vi.stubEnv("MARKETING_DASHBOARD_ROOT", root);
    const target = { business: "B", project: "P", site: "S" };
    const mapping = { ...target, owner: null };
    const history = { team: newTeam(mapping, 0, []), cycles: [], outcomes: [] };
    const store = historyStore(root, mapping);
    store.commit(0, history);
    const bind = (version: number) => writeFileSync(join(root, "bindings.json"), JSON.stringify([{ ...mapping, version }]));
    bind(1);
    expect((await dashboardHistory(target, "s"))?.status).toBe("unreviewed");
    expect(() => receiveFact(history.team, mapping, "K", { kind: "unsolicited", actor: "B",
      at: "2026-01-01T00:00:00Z", fact: "F", baseRevision: 0, value: "yes" })).toThrow("Wrong actor");
    expect(() => projectPlan(history, mapping, {})).toThrow("Wrong plan scope");
    history.team.planRevision = 1;
    store.commit(1, history);
    bind(2);
    expect(await dashboardHistory(target, "s")).toBeNull();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("projects only cited display fields and rejects unsafe external destinations", () => {
  const rows = citedSources({ context: { crawl: { finishedAt: "2026-12-30T00:00:00Z" } },
    pages: [{ id: "1", title: "Page", contentText: "private", url: "https://example.org/path?secret=x#fragment" },
      { id: "2", title: "Not cited" }], search: [], totals: [], ga4: [], work: [], competition: [],
    research: [{ id: "1", title: "Report", url: "javascript:alert(1)" }] }, ["pages:1", "research:1", "context"]);
  expect(rows).toEqual([{ source: "pages:1", label: "Page", date: "2026-12-30T00:00:00Z", url: "https://example.org/path" },
    { source: "research:1", label: "Report" }]);
});

it("reads only the exact live dashboard site and never accepts a caller's owner mapping", async () => {
  vi.stubEnv("PLATFORM_INTERNAL_TOKEN", "dashboard");
  vi.stubEnv("WORKSPACE_GATEWAY_TOKEN", "gateway");
  const scope = { business: "B", project: "P", site: "S", owner: "A" };
  const view = strategyView({ team: newTeam(scope, 0, []), cycles: [], outcomes: [] }, scope);
  const read = vi.fn(async () => view);
  const get = (query = "siteId=platform:B:s", token = "dashboard", method = "GET") =>
    readMarketingStrategy(new Request(`https://example.test/?${query}`, {
      headers: { authorization: `Bearer ${token}` }, method,
    }), "platform:B", read);
  expect((await get(undefined, "gateway")).status).toBe(403);
  expect((await get(undefined, "dashboard", "POST")).status).toBe(405);
  for (const q of ["", "siteId=S", "siteId=platform:B", "siteId=platform:C:s",
    "siteId=platform:B:s&siteId=platform:B:s", "siteId=platform:B:s&owner=A"]) {
    expect((await get(q)).status).toBe(409);
  }
  expect(registry.project.findMany).not.toHaveBeenCalled();
  registry.project.findMany.mockResolvedValueOnce([{ id: "P" }, { id: "Q" }]).mockResolvedValue([{ id: "P" }]);
  expect((await get()).status).toBe(409);
  registry.site.findMany.mockResolvedValueOnce([{ id: "S" }, { id: "T" }]);
  expect((await get()).status).toBe(409);
  registry.site.findMany.mockResolvedValueOnce([]).mockResolvedValue([{ id: "S" }]);
  expect((await get()).status).toBe(404);
  expect(read).not.toHaveBeenCalled();
  read.mockResolvedValueOnce({ ...view, scope: { ...scope, site: "sibling" } });
  expect((await get()).status).toBe(404);
  read.mockRejectedValueOnce(Error("Wrong mapping"));
  expect((await get()).status).toBe(503);
  const result = await get();
  const target = { business: "B", project: "P", site: "S" };
  expect(read).toHaveBeenCalledWith(target, "s");
  expect(result.headers.get("cache-control")).toBe("no-store");
  expect(await result.json()).toEqual({ ...view, scope: target });
});

it("serves only a valid exact first attempt in the dashboard strategy contract", async () => {
  const root = mkdtempSync(join(tmpdir(), "marketing-attempt-"));
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-01-04T06:02:00Z"));
  try {
    vi.stubEnv("PLATFORM_INTERNAL_TOKEN", "dashboard");
    vi.stubEnv("MARKETING_DASHBOARD_ROOT", root);
    registry.project.findMany.mockResolvedValue([{ id: "P" }]);
    registry.site.findMany.mockResolvedValue([{ id: "S" }]);
    const ctx = { params: Promise.resolve({ projectId: "platform:B" }) };
    const get = (ref = "Case-Sensitive") => strategy(new Request(`https://example.test/?siteId=platform:B:${ref}`,
      { headers: { authorization: "Bearer dashboard" } }), ctx);
    const target = { business: "B", project: "P", site: "S" };
    const digest = mappingDigest({ ...target, siteRef: "Case-Sensitive" });
    const refresh = { state: "started", cutoff: "2026-01-04T06:00:00Z", attemptedAt: "2026-01-04T06:01:00Z", attempt: 1 };
    const sidecar = join(root, attemptFile(digest));
    const bindings = join(root, "bindings.json");
    const bind = (...rows: unknown[]) => writeFileSync(bindings, JSON.stringify(rows));
    const write = (payload: unknown, mappingDigest = digest) =>
      writeFileSync(sidecar, JSON.stringify({ mappingDigest, refresh: payload }));
    const entry = { ...target, owner: null, version: 1 };
    write(refresh);
    expect((await get()).status).toBe(503); // Missing binding registry is not an absent row.
    writeFileSync(bindings, "{");
    expect((await get()).status).toBe(503);
    bind();
    for (const [state, status] of [["started", "unreviewed"], ["failed", "failed"]] as const) {
      const current = state === "failed" ? {
        ...refresh, state, attempt: Number.MAX_SAFE_INTEGER, attemptedAt: "2026-01-04T06:02:00.0000Z",
      } : refresh;
      write(current);
      const response = await get();
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ scope: target, planRevision: 0, items: [], questions: [], status, refresh: current });
    }
    for (const invalid of [
      { attempt: 0 }, { attempt: -1 }, { attempt: 1.5 }, { attempt: Number.MAX_SAFE_INTEGER + 1 },
      { attempt: "2" }, { state: "running" }, { detail: "not public" },
      { cutoff: "2025-02-29T06:00:00Z" }, { cutoff: "2026-01-03T24:00:00Z" },
      { cutoff: "2025-02-01T06:00:00Z", attemptedAt: "2025-02-29T06:00:00Z" },
      { cutoff: "2026-01-04T06:00:00+00:00" }, { cutoff: "2026-01-04T06:00Z" },
      { cutoff: "2026-01-04T06:01:01Z" }, { cutoff: "2026-01-04T06:01:00.0001Z" },
      { attemptedAt: "2026-01-04T06:02:01Z" }, { attemptedAt: "2026-01-04T06:02:00.0001Z" },
    ]) {
      write({ ...refresh, ...invalid });
      expect((await get()).status, JSON.stringify(invalid)).toBe(404);
    }
    write(refresh, mappingDigest({ ...target, siteRef: "foreign" }));
    expect((await get()).status).toBe(404); // Correct filename cannot legitimize a foreign payload.
    writeFileSync(sidecar, "{");
    expect((await get()).status).toBe(404);
    write(refresh);
    expect((await get("case-sensitive")).status).toBe(404); // Rebound ref, even with identical native ids.
    registry.site.findMany.mockResolvedValueOnce([{ id: "Sibling" }]);
    expect((await get("sibling")).status).toBe(404);
    registry.site.findMany.mockResolvedValueOnce([{ id: "S" }, { id: "Sibling" }]);
    expect((await get()).status).toBe(409);
    registry.site.findMany.mockResolvedValueOnce([]);
    expect((await get()).status).toBe(404);
    registry.project.findMany.mockRejectedValueOnce(Error("registry unavailable"));
    expect((await get()).status).toBe(503);
    bind(entry, entry);
    expect((await get()).status).toBe(404);
    bind({ ...entry, business: "wrong" });
    expect((await get()).status).toBe(404);
    bind(entry); // This binding has no history and must not fall back to the sidecar.
    expect((await get()).status).toBe(503);
    const owner = { ...target, owner: "owner" };
    const protectedHistory = { team: newTeam(owner, 0, []), cycles: [], outcomes: [] };
    historyStore(root, owner).commit(0, protectedHistory);
    bind({ ...entry, owner: owner.owner });
    expect(await (await get()).json()).toEqual(JSON.parse(JSON.stringify({ ...strategyView(protectedHistory, owner), scope: target })));
    bind();
    rmSync(sidecar);
    expect((await get()).status).toBe(404);
  } finally { clock.mockRestore(); rmSync(root, { recursive: true, force: true }); }
});

it("keeps the last good review and does not use attempts to bypass invalid histories", async () => {
  const root = mkdtempSync(join(tmpdir(), "marketing-last-good-"));
  try {
    vi.stubEnv("PLATFORM_INTERNAL_TOKEN", "dashboard");
    vi.stubEnv("MARKETING_DASHBOARD_ROOT", root);
    registry.project.findMany.mockResolvedValue([{ id: "P" }]);
    registry.site.findMany.mockResolvedValue([{ id: "S" }]);
    const ctx = { params: Promise.resolve({ projectId: "platform:B" }) };
    const get = () => strategy(new Request("https://example.test/?siteId=platform:B:s",
      { headers: { authorization: "Bearer dashboard" } }), ctx);
    const target = { business: "B", project: "P", site: "S" };
    const mapping = { ...target, owner: null };
    const digest = mappingDigest({ ...target, siteRef: "s" });
    const sidecar = join(root, attemptFile(digest));
    const bind = (version: number) =>
      writeFileSync(join(root, "bindings.json"), JSON.stringify([{ ...mapping, version }]));
    const cutoff = "2026-01-04T06:00:00Z";
    const failed = { state: "failed", cutoff, attemptedAt: "2026-01-04T06:01:00Z", attempt: 1 };
    const write = (refresh: object) => writeFileSync(sidecar, JSON.stringify({ mappingDigest: digest, refresh }));
    const history: History = { team: newTeam(mapping, 0, []), cycles: [], outcomes: [] };
    const store = historyStore(root, mapping);
    store.commit(0, history);
    bind(1);
    write(failed);
    const first = await get();
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ scope: target, planRevision: 0, items: [], questions: [], status: "failed", refresh: failed });

    history.cycles.push({ key: "review", cutoff, planRevision: 0, affectedOnly: false, reviewedEvents: [],
      reports: {} as History["cycles"][number]["reports"], output: { opportunities: [] },
      decision: { objective: "Objective", audience: "Audience", offer: "Offer", channels: [], rationale: "Rationale",
        measure: "Measure", window: "Window", continuity: "Continuity", decisions: [] } });
    store.commit(1, history);
    bind(2);
    const good = JSON.parse(JSON.stringify({ ...strategyView(history, mapping), scope: target }));
    expect(good.status).toBe("reviewed");
    expect(await (await get()).json()).toEqual(good); // Equal cutoff is superseded.
    write({ ...failed, cutoff: "2026-01-04T05:59:59Z" });
    expect(await (await get()).json()).toEqual(good);
    const newer = { ...failed, cutoff: "2026-01-04T06:00:00.0001Z" };
    write(newer);
    expect(await (await get()).json()).toEqual({ ...good, refresh: newer });
    writeFileSync(sidecar, "{");
    expect(await (await get()).json()).toEqual(good);
    write(newer);

    history.team.planRevision = 1;
    store.commit(2, history);
    bind(3);
    expect((await get()).status).toBe(404); // Owner-derived state without a designated owner.
    writeFileSync(historyPath(root, mapping, 3), "{");
    expect((await get()).status).toBe(503);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("serves only the current explicitly bound history through both dashboard routes", async () => {
  const root = mkdtempSync(join(tmpdir(), "marketing-dashboard-"));
  try {
    vi.stubEnv("PLATFORM_INTERNAL_TOKEN", "dashboard");
    vi.stubEnv("MARKETING_DASHBOARD_ROOT", "");
    registry.project.findMany.mockResolvedValue([{ id: "P" }]);
    registry.site.findMany.mockResolvedValue([{ id: "S" }]);
    const target = { business: "B", project: "P", site: "S" };
    const mapping = { ...target, owner: "A" };
    const ctx = { params: Promise.resolve({ projectId: "platform:B" }) };
    const req = new Request("https://example.test/?siteId=platform:B:s", { headers: { authorization: "Bearer dashboard" } });
    expect(await (await scopeRead(req, ctx)).json()).toEqual(target);
    expect((await strategy(req, ctx)).status).toBe(404);
    vi.stubEnv("MARKETING_DASHBOARD_ROOT", root);
    const store = historyStore(root, mapping);
    const history = { team: newTeam(mapping, 0, []), cycles: [], outcomes: [] };
    store.commit(0, history);
    const bind = (...rows: unknown[]) => writeFileSync(join(root, "bindings.json"), JSON.stringify(rows));
    const entry = { ...mapping, version: 1 };
    bind(entry, entry);
    expect((await strategy(req, ctx)).status).toBe(404);
    bind({ ...entry, owner: "other" });
    expect((await strategy(req, ctx)).status).toBe(503);
    bind(entry);
    expect(await (await strategy(req, ctx)).json()).toMatchObject({ scope: target, status: "unreviewed" });
    store.commit(1, history);
    expect((await strategy(req, ctx)).status).toBe(404);
    bind({ ...entry, version: 2 });
    expect((await strategy(req, ctx)).status).toBe(200);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
