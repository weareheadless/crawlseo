import { describe, expect, it } from "vitest";

import { hasInsecureSubresource } from "@/lib/crawler/engine";

describe("mixed content detection", () => {
  it("flags a script, stylesheet, image or CSS URL loaded over HTTP", () => {
    expect(hasInsecureSubresource('<script src="http://cdn.example/x.js"></script>')).toBe(true);
    expect(hasInsecureSubresource('<link rel="stylesheet" href="http://cdn.example/x.css">')).toBe(true);
    expect(hasInsecureSubresource('<img src="http://cdn.example/x.jpg">')).toBe(true);
    expect(hasInsecureSubresource('<div style="background:url(http://cdn.example/x.png)">')).toBe(true);
  });

  it("does not flag an outbound link or a URL written in the copy", () => {
    expect(hasInsecureSubresource('<a href="http://susimacdonald.com">the site</a>')).toBe(false);
    expect(hasInsecureSubresource("<p>Read more at http://simca.mx today.</p>")).toBe(false);
  });
});
