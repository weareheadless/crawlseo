import { describe, expect, it } from "vitest";

import { imageHasAlt } from "@/lib/crawler/engine";

describe("image alt detection", () => {
  it("accepts the bare attribute Astro writes for a decorative image", () => {
    expect(imageHasAlt('<img src="a.jpg" alt width="900" height="640">')).toBe(true);
  });

  it("accepts an empty quoted value and a descriptive one", () => {
    expect(imageHasAlt('<img src="a.jpg" alt="">')).toBe(true);
    expect(imageHasAlt('<img src="a.jpg" alt="Living room">')).toBe(true);
  });

  it("flags an image with no alt attribute at all", () => {
    expect(imageHasAlt('<img src="a.jpg" width="900">')).toBe(false);
    expect(imageHasAlt('<img data-alt-src="a.jpg" src="b.jpg">')).toBe(false);
  });
});
