import { describe, expect, it } from "vitest";

import {
  compareStoredCopy,
  fullestStoredCopy,
  fullestStoredCopyBy,
  pickStoredCopy,
  type StoredPageCopy,
} from "@/lib/crawler/stored-copy";

type Copy = StoredPageCopy & { id: string };

const full: Copy = {
  id: "cmy4a11ol1cw3oy774ky0bf38",
  url: "https://susi.example/apartments-for-rent-in-playa-del-carmen",
  wordCount: 1_044,
  contentText: "x".repeat(5_952),
};
const stub: Copy = {
  id: "cmy42t0ca0003oyy55orns0wm",
  url: "https://susi.example/apartments-for-rent-in-playa-del-carmen",
  wordCount: 342,
  contentText: "x".repeat(2_009),
};

describe("stored page copies", () => {
  it("keeps the fuller copy when a retried crawl stored the page twice", () => {
    // The row order a database happened to return must not decide this.
    expect(fullestStoredCopy([stub, full])).toBe(full);
    expect(fullestStoredCopy([full, stub])).toBe(full);
    expect(compareStoredCopy(full, stub)).toBeLessThan(0);
  });

  it("breaks a text tie on word count", () => {
    const shorter = { ...full, wordCount: 800 };
    expect(fullestStoredCopy([shorter, full])).toBe(full);
  });

  it("breaks an identical-copy tie on the later row, then the URL", () => {
    const earlier: Copy = { ...full, id: "cmy42t0ca0003oyy55orns0wm" };
    const later: Copy = { ...full, id: "cmy4a11ol1cw3oy774ky0bf38" };
    expect(fullestStoredCopy([earlier, later])).toBe(later);
    expect(fullestStoredCopy([later, earlier])).toBe(later);
    const sameRowA: Copy = { ...full, url: "https://susi.example/a" };
    const sameRowB: Copy = { ...full, url: "https://susi.example/b" };
    expect(fullestStoredCopy([sameRowB, sameRowA])).toBe(sameRowA);
  });

  it("groups by page identity, so path variants share one chosen copy", () => {
    const byKey = fullestStoredCopyBy(
      [stub, full, { ...full, url: "https://susi.example/apartments-for-rent-in-playa-del-carmen/" }, { ...full, url: "https://susi.example/other" }],
      (page) => new URL(page.url).pathname.replace(/\/+$/, "")
    );
    // The trailing-slash variant is the same page: one copy is kept for it.
    expect(byKey.size).toBe(2);
    expect(byKey.get("/apartments-for-rent-in-playa-del-carmen")).toBe(full);
    expect([...byKey.values()]).toHaveLength(2);
  });

  it("takes the next copy only when it is fuller", () => {
    expect(pickStoredCopy(undefined, stub)).toBe(stub);
    expect(pickStoredCopy(stub, full)).toBe(full);
    expect(pickStoredCopy(full, stub)).toBe(full);
  });
});
