import { describe, expect, it } from "vitest";
import { managerBrief, parseDecision, type ManagerInput } from "@/lib/social/manager";

const input: ManagerInput = {
  today: "2026-11-30",
  feed: [{ subject: "Tulum", shape: "reel", pageUrl: "https://x.com/a", publishedAt: "2026-11-29" }],
  queued: [{ subject: "Playa", shape: "carousel", scheduledFor: "2026-12-01T09:00:00-05:00" }],
  facts: [],
  material: {
    brand: "A brokerage",
    audience: "Buyers",
    findings: [{ theme: "Prices", summary: "Down 48%", confidence: 0.8 }],
    pages: [{ url: "https://x.com/a", title: "A" }],
    photographs: [{ url: "https://x.com/p.jpg", shows: "the building", pageUrl: "https://x.com/a" }],
  },
};

describe("the feed's decision", () => {
  it("puts the feed, the queue and the material in front of the model", () => {
    const brief = managerBrief(input);
    expect(brief).toContain("reel: Tulum");
    expect(brief).toContain("carousel: Playa");
    expect(brief).toContain("Prices: Down 48%");
    expect(brief).toContain("Propose 3 posts");
  });

  it("keeps a decision whose page exists and drops one whose page does not", () => {
    const { result, dropped } = parseDecision(
      {
        hold: false,
        decisions: [
          { subject: "Fees", reason: "nobody covered fees", shape: "photo_led", link: "page", page_url: "https://x.com/a", when: "2026-12-01", from: "A" },
          { subject: "Ghost", reason: "x", shape: "reel", link: "page", page_url: "https://x.com/missing", when: "2026-12-02", from: "A" },
          { subject: "News", reason: "fresh", shape: "carousel", link: "source", page_url: "", when: "after Fees", from: "Prices" },
          { subject: "Free", reason: "nice", shape: "figure", link: "none", page_url: "", when: "2026-12-03", from: "Prices" },
        ],
      },
      input,
    );
    expect(result.hold).toBe(false);
    if (result.hold) throw new Error("unreachable");
    expect(result.decisions.map((d) => d.subject)).toEqual(["Fees", "News"]);
    expect(result.decisions[1].link).toBe("source");
    expect(dropped[0]).toContain("no such page");
    expect(dropped.some((line) => line.includes("no link and no reason"))).toBe(true);
    // The carousel has no points behind it, so it takes the best shape that exists.
    expect(dropped.some((line) => line.includes("three to five distinct points"))).toBe(true);
    expect(result.decisions.find((d) => d.subject === "News")?.shape).toBe("photo_led");
  });

  it("downgrades a shape the material cannot carry, and says why", () => {
    const { result, dropped } = parseDecision(
      { hold: false, decisions: [
        { subject: "Zones", reason: "six markets", shape: "figure", link: "page", page_url: "https://x.com/a", when: "2026-12-04", from: "A" },
      ] },
      input,
    );
    if (result.hold) throw new Error("unreachable");
    expect(result.decisions[0].shape).toBe("photo_led");
    expect(dropped[0]).toContain("figure needs one number with a unit and a date");
  });

  it("accepts a hold, because a thin week is a decision", () => {
    const { result } = parseDecision({ hold: true, reason: "nothing new until the data lands" }, input);
    expect(result).toEqual({ hold: true, reason: "nothing new until the data lands" });
  });
});
