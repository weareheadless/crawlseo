/* eslint-disable @typescript-eslint/no-explicit-any -- a fake db and bridge keep this order test focused. */
import { describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const state: any = {
    events: [] as string[],
    config: { enabled: true, bridgeAlias: "example", repoPath: "/tmp/repo" },
    site: { domain: "example.com", siteProfile: { language: "fr" } },
    publishStatus: "verified" as "verified" | "pending" | "failed",
  };
  return { state };
});

vi.mock("@/lib/db", () => ({
  db: {
    site: { findUnique: vi.fn(async () => h.state.site) },
    agentTaskArtifact: {
      findFirst: vi.fn(async () => ({
        content: "<h1>Agenda</h1><p>Un texte de page assez long pour être décrit correctement.</p>",
      })),
    },
  },
}));
vi.mock("@/lib/site-delivery/config", () => ({
  getSiteDeliveryConfig: vi.fn(async () => h.state.config),
}));
vi.mock("@/lib/delivery/page-seo", () => ({
  preparePageSeo: vi.fn(async () => {
    h.state.events.push("seo-tags:start");
    await new Promise((resolve) => setTimeout(resolve, 0));
    h.state.events.push("seo-tags:end");
    return {
      result: {
        status: "updated",
        route: "/agenda",
        pageId: "page-1",
        title: "New title",
        description: "New description",
        source: "model",
      },
      wrote: true,
      liveMatched: false,
    };
  }),
  verifyPageSeo: vi.fn(async () => {
    h.state.events.push("live-check:seo:start");
    await new Promise((resolve) => setTimeout(resolve, 0));
    h.state.events.push("live-check:seo:end");
    return {
      status: "updated",
      route: "/agenda",
      pageId: "page-1",
      title: "New title",
      description: "New description",
      source: "model",
    };
  }),
  ensurePageSeo: vi.fn(),
}));
vi.mock("@/lib/delivery/wix-early-packet", () => ({
  publishDeliveredPages: vi.fn(async () => {
    h.state.events.push("publish:start");
    await new Promise((resolve) => setTimeout(resolve, 0));
    h.state.events.push("publish:end");
    h.state.events.push("live-check:packet:start");
    await new Promise((resolve) => setTimeout(resolve, 0));
    h.state.events.push("live-check:packet:end");
    return { status: h.state.publishStatus, attempts: 1, publishes: 1, packetKey: "key1", seo: null, pages: [] };
  }),
  deliverWixPageComponent: vi.fn(),
  checkComponentPlacement: vi.fn(),
}));

import { finalizeDeliveredPage } from "@/lib/agent-tasks/wix-page";

const input = {
  alias: "example", route: "/agenda", url: "https://example.com/agenda",
  siteName: "example.com", html: "<h1>Agenda</h1>", beforeWrite: vi.fn(async () => {}),
};
const pages = [{ url: input.url, packetKey: "key1" }];

describe("finalizeDeliveredPage", () => {
  it("runs packet writes, seo-tags, publish and live check in order", async () => {
    // Packet writes happen in deliver(), before finalizeDeliveredPage starts.
    h.state.events = ["writes"];
    const result = await finalizeDeliveredPage(input, pages);

    expect(result.error).toBeNull();
    expect(result.publish?.status).toBe("verified");
    expect(result.seo?.status).toBe("updated");
    expect(h.state.events).toEqual([
      "writes",
      "seo-tags:start",
      "seo-tags:end",
      "publish:start",
      "publish:end",
      "live-check:packet:start",
      "live-check:packet:end",
      "live-check:seo:start",
      "live-check:seo:end",
    ]);
    // Nothing writes tags after the publish.
    expect(h.state.events.slice(h.state.events.indexOf("publish:start"))).not.toContain("seo-tags:start");
  });

  it("reports a non-verified publish instead of treating delivery as complete", async () => {
    h.state.publishStatus = "pending";
    const result = await finalizeDeliveredPage(input, pages);

    expect(result.publish?.status).toBe("pending");
    expect(result.error).toMatch(/Publication non confirmée/);
  });
});
