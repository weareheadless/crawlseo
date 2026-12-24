/* eslint-disable @typescript-eslint/no-explicit-any -- a fake bridge keeps this contract test focused. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const state: any = {
    site: { id: "site-1", domain: "example.com", retiredAt: null },
    config: { enabled: true, bridgeAlias: "example", repoPath: null },
    snippets: [] as Array<{ id: string; name: string }>,
    created: [] as any[],
    written: [] as any[],
    disabled: [] as string[],
  };
  const db: any = {
    site: { findUnique: vi.fn(async () => state.site) },
    deliveryTarget: { findUnique: vi.fn(async () => null) },
  };
  return { state, db };
});

vi.mock("@/lib/db", () => ({ db: h.db }));
vi.mock("@/lib/site-delivery/config", () => ({
  getSiteDeliveryConfig: vi.fn(async () => h.state.config),
}));
vi.mock("@/lib/delivery/wix-render", () => ({
  renderPageDom: vi.fn(async () => null),
  probeWixRoute: vi.fn(async () => 200),
}));
vi.mock("@/lib/bridge/client", () => ({
  assertNegotiatedWixBridgeOperations: vi.fn(async () => undefined),
  listBridgeSnippets: vi.fn(async () => ({ snippets: h.state.snippets })),
  createBridgeSnippet: vi.fn(async (_alias: string, input: any) => {
    h.state.created.push(input);
    const id = `embed-${h.state.created.length}`;
    h.state.snippets.push({ id, name: input.name });
    return { customEmbedId: id };
  }),
  writeBridgePacket: vi.fn(async (_alias: string, id: string, file: string, _apply: boolean, loadOnce?: boolean) => {
    h.state.written.push({ id, file, loadOnce });
    return { status: "updated" };
  }),
  readBridgeEmbed: vi.fn(async () => ({ embed: { htmlSha256: null } })),
  disableBridgeEmbed: vi.fn(async (_alias: string, id: string) => {
    h.state.disabled.push(id);
    return { status: "disabled" };
  }),
}));

import { deliverWixPageComponent } from "@/lib/delivery/wix-early-packet";

const html = "<section><style>h1{color:red}</style><h1>Condos</h1></section>";

beforeEach(() => {
  h.state.site = { id: "site-1", domain: "example.com", retiredAt: null };
  h.state.config = { enabled: true, bridgeAlias: "example", repoPath: null };
  h.state.snippets = [];
  h.state.created = [];
  h.state.written = [];
  h.state.disabled = [];
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("Wix component delivery", () => {
  it("writes only a HEAD packet entry and never a BODY_END entry", async () => {
    const result = await deliverWixPageComponent({ siteId: "site-1", route: "/condos", html, taskId: "task-1" });

    expect(h.state.created.map((embed: any) => [embed.name, embed.position])).toEqual([
      [`CrawlSEO early packet — ${result.tag} — 1`, "HEAD"],
    ]);
    expect(h.state.created.every((embed: any) => embed.position !== "BODY_END")).toBe(true);
    expect(h.state.created[0].htmlFile).toBeTruthy();
    // The packet must run when its page renders, not only at first load.
    expect(h.state.created.map((embed: any) => embed.loadOnce)).toEqual([false]);
    expect(result.packets).toHaveLength(1);
    expect(result).not.toHaveProperty("mount");
  });

  it("rewrites existing entries to reload on every page and disables a stale chunk", async () => {
    h.state.snippets = [{ id: "stale", name: "CrawlSEO early packet — crawlseo-condos-v1 — 2" }];
    // First delivery creates the packet, with the stale chunk still listed.
    const first = await deliverWixPageComponent({ siteId: "site-1", route: "/condos", html, taskId: "task-1" });
    expect(first.disabled).toEqual([{ id: "stale", name: "CrawlSEO early packet — crawlseo-condos-v1 — 2" }]);
    expect(h.state.disabled).toContain("stale");
    expect(h.state.created.every((embed: any) => embed.loadOnce === false)).toBe(true);

    // A retry rewrites the existing packet in place with the same setting.
    h.state.written = [];
    await deliverWixPageComponent({ siteId: "site-1", route: "/condos", html, taskId: "task-1" });
    expect(h.state.written.map((entry: any) => entry.loadOnce)).toEqual([false]);
  });

  it("reuses the existing packet entry on a retry instead of creating a duplicate", async () => {
    const first = await deliverWixPageComponent({ siteId: "site-1", route: "/condos", html, taskId: "task-1" });
    h.state.created = [];

    const second = await deliverWixPageComponent({ siteId: "site-1", route: "/condos", html, taskId: "task-1" });

    expect(h.state.created).toHaveLength(0);
    expect(second.packets[0].id).toBe(first.packets[0].id);
    expect(second.packets[0].created).toBe(false);
    expect(h.state.written.length).toBe(1);
  });

  it("gives each locale its own tag and packet", async () => {
    const fr = await deliverWixPageComponent({ siteId: "site-1", route: "/condos", html, taskId: "task-1" });
    const en = await deliverWixPageComponent({
      siteId: "site-1",
      route: "/en/condos",
      html,
      taskId: "task-1",
      localeCode: "en",
    });

    expect(en.tag).not.toBe(fr.tag);
    expect(en.packets[0].name).not.toBe(fr.packets[0].name);
    expect(en.packets[0].id).not.toBe(fr.packets[0].id);
  });
});
