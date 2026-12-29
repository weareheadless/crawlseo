import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  chatJson: vi.fn(),
  contentWriterConfig: vi.fn(() => ({ model: "fixture-model" })),
}));

vi.mock("@/lib/ai/chat", () => ({ chatJson: mocks.chatJson }));
vi.mock("@/lib/ai-seo/writer", () => ({ contentWriterConfig: mocks.contentWriterConfig }));

import { proposeDiscoverySeeds } from "@/lib/research/discovery-seeds";

const input = {
  domain: "example.test",
  language: "en",
  businessName: "Example",
  services: ["Service"],
  location: null,
  serviceArea: [],
  audience: null,
  pageTitles: [],
  knownQueries: [],
  market: { country: "Exampleland", locationCode: 123 },
  offers: [{ offer: "Service", visibility: "zero" }],
  limit: 2,
};

beforeEach(() => {
  mocks.chatJson.mockReset();
  mocks.contentWriterConfig.mockReset();
  mocks.contentWriterConfig.mockReturnValue({ model: "fixture-model" });
});

describe("discovery seed proposal", () => {
  it("sends all page titles and known queries, including entries after 40", async () => {
    const pageTitles = Array.from({ length: 41 }, (_, index) => `Page ${index + 1}`);
    const knownQueries = Array.from({ length: 41 }, (_, index) => `query ${index + 1}`);
    mocks.chatJson.mockResolvedValue({ seeds: ["new seed"] });

    await proposeDiscoverySeeds({ ...input, pageTitles, knownQueries });

    const payload = JSON.parse(mocks.chatJson.mock.calls[0]![0].user);
    expect(payload.pageTitles).toEqual(pageTitles);
    expect(payload.alreadyMeasured).toEqual(knownQueries);
    expect(payload.pageTitles.at(-1)).toBe("Page 41");
    expect(payload.alreadyMeasured.at(-1)).toBe("query 41");
    expect(payload.business.market).toEqual(input.market);
    expect(payload.business.offers).toEqual(input.offers);
  });

  it("uses canonical keyword identity, preserving meaningful marks, script, and punctuation", async () => {
    mocks.chatJson.mockResolvedValue({
      seeds: [
        " 東京・カフェ ",
        "東京 カフェ",
        "École   d'été!",
        "ecole d'ete!",
        "A+B",
        "a b",
        "क",
        "क़",
      ],
    });

    const result = await proposeDiscoverySeeds({
      ...input,
      knownQueries: ["東京・カフェ"],
      limit: 10,
    });

    expect(result.seeds).toEqual(["東京 カフェ", "École d'été!", "A+B", "a b", "क", "क़"]);
    expect(result.excluded).toBe(2);
  });

  it("returns every usable model seed even when the model exceeds the requested limit", async () => {
    mocks.chatJson.mockResolvedValue({ seeds: ["first seed", "second seed", "third seed"] });

    const result = await proposeDiscoverySeeds({ ...input, limit: 2 });

    expect(result.seeds).toEqual(["first seed", "second seed", "third seed"]);
    expect(JSON.parse(mocks.chatJson.mock.calls[0]![0].user).limit).toBe(2);
  });

  it("treats a valid empty array as a model decision, not a refusal", async () => {
    mocks.chatJson.mockResolvedValue({ seeds: [] });

    await expect(proposeDiscoverySeeds(input)).resolves.toMatchObject({
      seeds: [], source: "model", model: "fixture-model", error: null,
    });
  });

  it("distinguishes an invalid response shape from a valid empty result", async () => {
    mocks.chatJson.mockResolvedValue({ seeds: "none" });

    await expect(proposeDiscoverySeeds(input)).resolves.toMatchObject({
      seeds: [], source: "none", model: "fixture-model", error: "the model returned an invalid seed response",
    });
  });

  it("counts unusable, measured, and duplicate returned entries", async () => {
    mocks.chatJson.mockResolvedValue({ seeds: [" useful phrase ", "USEFUL PHRASE", "already measured", "", null] });

    const result = await proposeDiscoverySeeds({ ...input, knownQueries: ["already measured"] });

    expect(result.seeds).toEqual(["useful phrase"]);
    expect(result.excluded).toBe(4);
  });

  it("reports model refusal separately from a valid empty result", async () => {
    mocks.chatJson.mockRejectedValue(new Error("model refused"));

    await expect(proposeDiscoverySeeds(input)).resolves.toMatchObject({
      seeds: [], source: "none", model: "fixture-model", error: "model refused",
    });
  });
});
