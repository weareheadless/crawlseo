import { describe, expect, it, vi } from "vitest";

import { providerCountry, readBusinessKnowledgeSplit, resolveSiteContext, type SiteContext } from "@/lib/site/context";

describe("context ownership", () => {
  const fields = { services: { value: ["observed"] } };
  it.each([
    { revision: 1, acceptedRevision: 1, revisions: [{ fields }] },
    { revision: 2, acceptedRevision: 1, revisions: [{ revision: 1, fields }] },
    { revision: 2, acceptedRevision: 1, revisions: [{ revision: 2, fields }] },
    { revision: 1, acceptedRevision: 2, revisions: [{ revision: 1, fields }, { revision: 2, fields }] },
    { revision: 1, acceptedRevision: null, revisions: [{ revision: 1, fields: [] }] },
    { revision: 2, acceptedRevision: 1, revisions: [{ revision: 2, fields }, { revision: 1, fields: null }] },
  ])("refuses an unavailable knowledge snapshot %#", async (document) => {
    const db = { businessKnowledgeDocument: { findUnique: vi.fn().mockResolvedValue(document) } };
    await expect(readBusinessKnowledgeSplit(db as never, "p")).rejects.toThrow(/revision/);
  });

  it("accepts site-bound legacy profiles and excludes a different project's profile", async () => {
    const db = {
      site: { findUnique: vi.fn().mockResolvedValue({ id: "s", projectId: "p", domain: "fixture.example" }) },
      siteProfile: { findUnique: vi.fn().mockResolvedValue({ projectId: null, language: "en" }) },
      businessKnowledgeDocument: { findUnique: vi.fn().mockResolvedValue(null) },
    };
    expect(await resolveSiteContext(db as never, "s")).toMatchObject({ language: "en", projectId: "p" });
    expect(db.siteProfile.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ siteId: "s", OR: [{ projectId: null }, { projectId: "p" }] }),
    }));
    db.siteProfile.findUnique.mockResolvedValue({ projectId: "other", language: "fr" });
    await expect(resolveSiteContext(db as never, "s")).rejects.toThrow(/different project/);
  });
});

function context(overrides: Partial<SiteContext>): SiteContext {
  return {
    siteId: "site-1",
    projectId: "project-1",
    domain: "www.example.com",
    language: "en",
    country: null,
    market: null,
    location: null,
    audienceMarket: null,
    audienceCountry: null,
    audienceCountries: [],
    audienceLanguages: [],
    topics: [],
    audience: null,
    source: {
      language: "site_profile",
      country: "unknown",
      location: "unknown",
      audienceCountry: "unknown",
    },
    ...overrides,
  };
}

describe("provider country", () => {
  it("measures where the audience searches, not where the business sits", () => {
    const site = context({ country: "MX", audienceCountry: "US", audienceCountries: ["US", "CA"] });
    expect(providerCountry(site)).toBe("US");
  });

  it("falls back to the business country when no audience market is known", () => {
    expect(providerCountry(context({ country: "FR" }))).toBe("FR");
  });

  it("returns null rather than inventing a market", () => {
    expect(providerCountry(context({}))).toBeNull();
  });
});
