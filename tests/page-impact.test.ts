import { expect, it, vi } from "vitest";
import { pagePeriod, pageWindows, readPageImpact } from "@/lib/platform/page-impact";

const page = vi.hoisted(() => ({ findMany: vi.fn().mockResolvedValue([]) }));
vi.mock("@/lib/db", () => ({ db: { page, project: { findMany: async () => [{ id: "P" }] },
  site: { findMany: async () => [{ id: "S" }] } } }));

it("excludes the Pacific readback day and requires a full 28 days on either side", () => {
  const windows = (now: string) => pageWindows("2026-03-09T03:00:00Z", new Date(now));
  const w = windows("2026-04-06T06:59:59Z");
  expect(w).toEqual({ before: { start: "2026-02-08", end: "2026-03-07" },
    after: { start: "2026-03-09", end: "2026-04-05" }, mature: false });
  expect(windows("2026-04-06T07:00:00Z").mature).toBe(true);
  const rows = Array.from({ length: 28 }, (_, i) => ({
    date: new Date(Date.parse(w.before.start) + i * 86400000), clicks: 0, impressions: 2,
  }));
  expect(pagePeriod(w.before, rows)).toMatchObject({ clicks: 0, impressions: 56 });
  expect(pagePeriod(w.before, rows.slice(1)).clicks).toBeNull();
  expect(pagePeriod(w.before, [...rows.slice(1), rows[1]]).clicks).toBeNull();
});

it("uses the authenticated exact site and URL", async () => {
  vi.stubEnv("PLATFORM_INTERNAL_TOKEN", "dashboard");
  const request = (site: string, token: string) => readPageImpact(new Request(
    `https://example.test/?siteId=${site}&url=https://example.org/p&verified=2026-01-01T00:00:00Z`,
    { headers: { authorization: `Bearer ${token}` } }), "platform:B");
  expect((await request("platform:B:s", "wrong")).ok).toBe(false);
  expect((await request("platform:C:s", "dashboard")).status).toBe(409);
  expect(page.findMany).not.toHaveBeenCalled();
  expect((await request("platform:B:s", "dashboard")).status).toBe(200);
  expect(page.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ siteId: "S", url: "https://example.org/p" }),
  }));
  vi.unstubAllEnvs();
});
