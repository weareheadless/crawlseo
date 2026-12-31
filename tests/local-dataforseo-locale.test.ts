import { describe, expect, it } from "vitest";

import { localDataForSeoLocale } from "@/scripts/local-dataforseo-locale";

describe("localDataForSeoLocale", () => {
  it("uses the monthly bundle's local country mapping for preview", () => {
    expect(localDataForSeoLocale("en-US", "us")).toEqual({ languageCode: "en", locationCode: 2840 });
  });

  it("refuses an unmapped market instead of resolving it through a provider", () => {
    expect(() => localDataForSeoLocale("en", "XX")).toThrow(/preview locale is unresolved/);
  });
});
