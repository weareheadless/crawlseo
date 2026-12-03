import { describe, expect, it } from "vitest";

import { bestPassage } from "@/lib/social/bundle-for-prompt";

describe("bestPassage", () => {
  it("picks the paragraph that reads like prose, not the navigation", () => {
    const html = `
      <nav><a>Playa del Carmen</a><a>Tulum</a><a>Puerto Morelos</a><a>Cozumel</a></nav>
      <div>Home / Mexico / Quintana Roo / Playa del Carmen / Condos / For sale</div>
      <p>The coastal property is held in trust by a Mexican bank, which acts on behalf of the foreign buyer and takes title to the real property. The buyer keeps every right of ownership and may sell or lease it.</p>
      <footer>All rights reserved. Privacy. Terms.</footer>`;
    const passage = bestPassage(html);
    expect(passage).toContain("held in trust by a Mexican bank");
    expect(passage).not.toContain("All rights reserved");
  });

  it("keeps the stored excerpt when the page has nothing better", () => {
    expect(bestPassage("<nav>menu menu menu</nav>", "A short stored line.")).toBe(
      "A short stored line.",
    );
  });

  it("ignores a long block with no sentences", () => {
    const nav = "<div>" + "Item ".repeat(200) + "</div>";
    expect(bestPassage(nav, "fallback text")).toBe("fallback text");
  });
});
