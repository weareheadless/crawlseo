import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { historyStore, projectPlan } from "@/lib/research/marketing-cycle";
import { citedSources } from "@/lib/research/marketing-sources";
import { opportunitySession } from "@/lib/research/opportunity-session";
import { opportunityChain } from "@/lib/ai/provider-chain";
import { dashboardHistory } from "@/lib/platform/marketing-history";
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
    expect((await dashboardHistory(target))?.status).toBe("unreviewed");
    expect(() => receiveFact(history.team, mapping, "K", { kind: "unsolicited", actor: "B",
      at: "2026-01-01T00:00:00Z", fact: "F", baseRevision: 0, value: "yes" })).toThrow("Wrong actor");
    expect(() => projectPlan(history, mapping, {})).toThrow("Wrong plan scope");
    history.team.planRevision = 1;
    store.commit(1, history);
    bind(2);
    expect(await dashboardHistory(target)).toBeNull();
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
  expect(read).toHaveBeenCalledWith(target);
  expect(result.headers.get("cache-control")).toBe("no-store");
  expect(await result.json()).toEqual({ ...view, scope: target });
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
