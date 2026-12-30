import { afterEach, expect, it, vi } from "vitest";
import { readMarketingStrategy } from "@/lib/platform/marketing-strategy";
import { newTeam } from "@/lib/research/marketing-team";
import { strategyView } from "@/lib/research/marketing-runtime";

const registry = vi.hoisted(() => ({
  project: { findMany: vi.fn() }, site: { findFirst: vi.fn(), findMany: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ db: registry }));
afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks(); });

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
  registry.site.findFirst.mockResolvedValue({ id: "S" });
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
