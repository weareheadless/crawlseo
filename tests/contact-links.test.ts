import { describe, expect, it } from "vitest";

import { parseHtml } from "@/lib/crawler/engine";
import { isContactLinkTarget, normalizeContactHref } from "@/lib/contact-links";

describe("contact links", () => {
  it("recognizes phone, mail, SMS and messaging destinations", () => {
    expect(isContactLinkTarget("tel:+525512345678")).toBe(true);
    expect(isContactLinkTarget("mailto:hello@example.test")).toBe(true);
    expect(isContactLinkTarget("sms:+525512345678")).toBe(true);
    expect(isContactLinkTarget("https://wa.me/529841674506")).toBe(true);
    expect(isContactLinkTarget("https://t.me/example")).toBe(true);
    expect(isContactLinkTarget("https://api.whatsapp.com/send?phone=123")).toBe(true);
    expect(isContactLinkTarget("https://example.test/contact")).toBe(false);
    expect(isContactLinkTarget("tel:")).toBe(false);
    expect(normalizeContactHref("tel:+525512345678", "https://example.test/")).toBe("tel:+525512345678");
    expect(normalizeContactHref("https://example.test/about", "https://example.test/")).toBeNull();
  });

  it("stores a non-http contact href as a link without counting it as an outlink", () => {
    const page = parseHtml(
      "https://example.test/offer",
      '<html><body><a href="tel:+525512345678">Call us</a><a href="mailto:sales@example.test">Email</a><a href="https://example.test/contact">Contact</a></body></html>',
      200,
      10,
      500,
      null,
      "https://example.test/"
    );
    const targets = page.links.map((link) => link.targetUrl);
    expect(targets).toEqual(
      expect.arrayContaining(["tel:+525512345678", "mailto:sales@example.test"])
    );
    expect(page.externalOutlinks).not.toContain("tel:+525512345678");
    expect(page.internalOutlinks).toContain("https://example.test/contact");
  });
});
