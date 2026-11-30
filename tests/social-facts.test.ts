import { describe, expect, it } from "vitest";
import { canCarry, extractFacts, extractProcedure } from "@/lib/social/facts";

const page = "In 2023 studios started from $99,000. Playa sales fell 48% that year. The building has 120 condos and a fee of $350 a month.";

describe("facts a post can state", () => {
  it("keeps the number, the unit, the date and the source", () => {
    const facts = extractFacts(page, "https://x.com/a");
    const money = facts.find((f) => f.value.includes("99,000"));
    expect(money?.unit).toBe("money");
    expect(money?.asOf).toBe("2023-01-01");
    expect(money?.sourceUrl).toBe("https://x.com/a");
    expect(facts.some((f) => f.unit === "percent")).toBe(true);
  });

  it("says a figure post cannot stand on undated prose", () => {
    const undated = extractFacts("Prices have risen and fees vary by building.", "https://x.com/b");
    const verdict = canCarry("figure", undated);
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain("dated fact");
  });

  it("lets a shape be made when the numbers are there", () => {
    expect(canCarry("figure", extractFacts(page, "https://x.com/a")).ok).toBe(true);
  });
});

describe("a technique is material for a video", () => {
  const dive = "First, relax your diaphragm before you descend. Then equalise gently every metre. Never force the pressure. Finally, always dive with a buddy.";

  it("reads steps and rules out of prose, with no numbers in it", () => {
    const facts = extractProcedure(dive, "https://x.com/dive");
    expect(facts.filter((f) => f.kind === "step").length).toBeGreaterThan(1);
    expect(facts.some((f) => f.kind === "rule")).toBe(true);
  });

  it("lets a reel stand on a sequence, not only on dated numbers", () => {
    expect(canCarry("reel", extractProcedure(dive, "https://x.com/dive")).ok).toBe(true);
  });

  it("still refuses a reel from a page with no sequence and no dates", () => {
    const prose = "Our studio is in the old town and we love meeting new clients there.";
    expect(canCarry("reel", extractProcedure(prose, "https://x.com/a")).ok).toBe(false);
  });
});

describe("a tenant that does not publish in English", () => {
  const french = "D'abord, mesurez le gabarit de la lampe. Ensuite, tendez le tissu sur le polyphane. Enfin, vérifiez que la douille est bien centrée. Ne jamais forcer le tissu.";
  const spanish = "Primero, mide la altura de la ceremonia. Luego, prepara la prueba de maquillaje. Antes de la boda, confirma la hora. Nunca apliques el color sin probar.";

  it("reads French steps", () => {
    const facts = extractProcedure(french, "https://x.com/fr");
    expect(facts.filter((f) => f.kind === "step").length).toBeGreaterThan(1);
  });

  it("reads Spanish steps", () => {
    const facts = extractProcedure(spanish, "https://x.com/es");
    expect(facts.filter((f) => f.kind === "step").length).toBeGreaterThan(1);
  });

  it("lets a French atelier carry a reel", () => {
    expect(canCarry("reel", extractProcedure(french, "https://x.com/fr")).ok).toBe(true);
  });
});
