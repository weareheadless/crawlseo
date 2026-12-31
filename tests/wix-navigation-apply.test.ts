import { beforeEach, describe, expect, it, vi } from "vitest";
import { realpath } from "node:fs/promises";

const h = vi.hoisted(() => ({
  files: new Map<string, string>(),
  writes: vi.fn(),
  rebuild: vi.fn(),
  bridgeRoot: process.env.WIX_BRIDGE_ROOT = "/fixture/bridge",
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: vi.fn(async (file: string | URL) => {
      const value = h.files.get(String(file));
      if (value === undefined) throw new Error("ENOENT");
      return value;
    }),
    writeFile: h.writes,
    realpath: vi.fn(async (file: string | URL) => String(file)),
  };
});
vi.mock("@/lib/site-delivery/config", () => ({
  getSiteDeliveryConfig: vi.fn(async () => ({
    enabled: true,
    bridgeAlias: "fixture",
    repoPath: "/fixture/repo",
  })),
}));
vi.mock("@/lib/delivery/wix-early-packet", () => ({
  rebuildComponentPacket: h.rebuild,
}));

import { applyNavigationEdit, prepareNavigationEdit } from "@/lib/delivery/wix-navigation";

const target = "src/public/custom-elements/fixture-nav.js";
const source = `const nav = '<a href="/old">Old</a>';`;
const plan = (component = "navbar", targetPath = target) => JSON.stringify({
  target: targetPath,
  component,
  summary: "Add a reviewed link",
  edits: [{ find: '<a href="/old">Old</a>', replace: '<a href="/old">Old</a><a href="/new">New</a>' }],
});

describe("applyNavigationEdit manifest and path fences", () => {
  beforeEach(() => {
    vi.mocked(realpath).mockImplementation(async (file) => String(file));
    h.files.clear();
    h.files.set("/fixture/bridge/sites/fixture/site.manifest.json", JSON.stringify({
      site: { components: [{ name: "navbar", source: "sites/fixture/production/custom-elements/fixture-nav.js" }] },
    }));
    h.files.set(`/fixture/repo/${target}`, source);
    h.writes.mockReset();
    h.rebuild.mockReset().mockResolvedValue({
      packets: [{ id: "packet-1", name: "fixture-nav.js", characters: 41, readback: "match", htmlSha256: "sha256-fixture" }],
    });
  });

  it("requires the requested component to match the target's manifest entry", async () => {
    const result = await applyNavigationEdit("site-1", plan("footer"), async () => undefined);
    expect(result).toMatchObject({ status: "skipped", reason: expect.stringContaining("manifest") });
    expect(h.writes).not.toHaveBeenCalled();
    expect(h.rebuild).not.toHaveBeenCalled();
  });

  it("rejects ambiguous manifest entries sharing the target basename", async () => {
    h.files.set("/fixture/bridge/sites/fixture/site.manifest.json", JSON.stringify({
      site: { components: [
        { name: "navbar", source: "sites/fixture/production/custom-elements/fixture-nav.js" },
        { name: "other", source: "sites/fixture/legacy/fixture-nav.js" },
      ] },
    }));
    const result = await applyNavigationEdit("site-1", plan(), async () => undefined);
    expect(result).toMatchObject({ status: "skipped", reason: expect.stringContaining("manifest") });
    expect(h.writes).not.toHaveBeenCalled();
  });

  it.each([
    "../outside.js",
    "/tmp/outside.js",
    "src/public/custom-elements/../other.js",
    "src/public/custom-elements/nested/fixture-nav.js",
    "src/server/fixture-nav.js",
  ])("rejects unsafe or non-component target %s", async (targetPath) => {
    const result = await applyNavigationEdit("site-1", plan("navbar", targetPath), async () => undefined);
    expect(result.status).toBe("skipped");
    expect(h.writes).not.toHaveBeenCalled();
  });

  it("returns the rebuilt packet digest for a valid manifest-matched component", async () => {
    const reviewed = await prepareNavigationEdit("site-1", plan());
    const result = await applyNavigationEdit("site-1", reviewed, async () => undefined);
    expect(result).toMatchObject({
      status: "applied",
      component: "navbar",
      packets: [{ htmlSha256: "sha256-fixture" }],
    });
    expect(h.writes).toHaveBeenCalledOnce();
    expect(h.rebuild).toHaveBeenCalledWith(expect.objectContaining({ componentName: "navbar" }));
  });

  it("accepts a retry only for the complete reviewed output and does not rewrite it", async () => {
    const reviewed = await prepareNavigationEdit("site-1", plan());
    const updated = source.replace("</a>", '</a><a href="/new">New</a>');
    h.files.set(`/fixture/repo/${target}`, updated);
    expect(await applyNavigationEdit("site-1", reviewed, async () => undefined))
      .toMatchObject({ status: "applied", reason: "already applied" });
    expect(h.writes).not.toHaveBeenCalled();
    expect(h.rebuild).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ source: updated }));
  });

  it.each(["before", "during", "unversioned"])("refuses source drift or missing review hashes (%s)", async (when) => {
    const reviewed = when === "unversioned" ? plan() : await prepareNavigationEdit("site-1", plan());
    const change = () => h.files.set(`/fixture/repo/${target}`, `/* unrelated edit */ ${source}`);
    if (when === "before") change();
    const result = await applyNavigationEdit("site-1", reviewed, async () => { if (when === "during") change(); });
    expect(result.status).toBe("skipped");
    expect(h.writes).not.toHaveBeenCalled();
    expect(h.rebuild).not.toHaveBeenCalled();
  });

  it("rejects a source symlink resolving outside the repository", async () => {
    vi.mocked(realpath).mockImplementation(async (file) =>
      String(file) === `/fixture/repo/${target}` ? "/outside/fixture-nav.js" : String(file),
    );
    const result = await applyNavigationEdit("site-1", plan(), async () => undefined);
    expect(result).toMatchObject({ status: "skipped", reason: expect.stringContaining("outside") });
    expect(h.writes).not.toHaveBeenCalled();
  });

  it("rejects a canonical redirect to a different file inside the repository", async () => {
    vi.mocked(realpath).mockImplementation(async (file) =>
      String(file) === `/fixture/repo/${target}` ? "/fixture/repo/src/public/custom-elements/other.js" : String(file),
    );
    const result = await applyNavigationEdit("site-1", plan(), async () => undefined);
    expect(result).toMatchObject({ status: "skipped", reason: expect.stringContaining("different") });
    expect(h.writes).not.toHaveBeenCalled();
  });
});
