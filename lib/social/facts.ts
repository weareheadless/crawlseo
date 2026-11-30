/**
 * The numbers a post can state, with where each came from.
 *
 * A finding says what is worth talking about; a fact says what can be printed. They
 * are not the same object, and collapsing them is why a "figure" post could be
 * chosen from material that contained no figure. This extracts facts from crawled
 * pages deterministically — no model, no cost — so a shape can check whether it has
 * anything to stand on before anyone designs a page.
 *
 * A fact is only a fact if it can be dated and sourced. A number with no unit or no
 * source is context, not a claim.
 */

export type Fact = {
  /** The number as printed, with its currency symbol if it had one. */
  value: string;
  unit: string;
  /** The sentence it was found in, so a reader can check it. */
  text: string;
  sourceUrl: string;
  /** YYYY-MM-DD when the sentence dates itself (2026, "since 2023"), else null. */
  asOf: string | null;
};

const MONEY = /(?:\$|USD\s?|MXN\s?)\s?\d[\d,.]*(?:\s?(?:k|m|million|thousand))?/gi;
const PERCENT = /\d[\d.]*\s?%/g;
const COUNT = /\b\d[\d,.]*\s?(?:condos?|homes?|units?|bedrooms?|br|m2|m²|square meters|square feet|sq\.? ?ft)\b/gi;

/** Extract candidate facts from one page's text, each tied to its source. */
export function extractFacts(text: string, sourceUrl: string): Fact[] {
  const facts: Fact[] = [];
  const sentences = text.split(/(?<=[.!?])\s+|\n+/).map((line) => line.trim()).filter(Boolean);
  for (const sentence of sentences) {
    if (sentence.length < 20 || sentence.length > 400) continue;
    const year = /\b(19|20)\d{2}\b/.exec(sentence);
    const asOf = year ? `${year[0]}-01-01` : null;
    for (const pattern of [MONEY, PERCENT, COUNT]) {
      for (const match of sentence.match(pattern) ?? []) {
        facts.push({
          value: match.trim(),
          unit: pattern === MONEY ? "money" : pattern === PERCENT ? "percent" : "count",
          text: sentence,
          sourceUrl,
          asOf,
        });
      }
    }
  }
  return facts;
}

/**
 * What a shape needs before it is worth making. The manager asks this rather than
 * discovering it after a design call: choosing "figure" over prose is the whole
 * point, and prose cannot fill it.
 */
export const SHAPE_NEEDS: Record<string, { facts: number; note: string }> = {
  figure: { facts: 1, note: "at least one number, with a unit and a date" },
  carousel: { facts: 3, note: "three to five distinct points that can each stand alone" },
  reel: { facts: 2, note: "two facts that move: a cost that accumulates, two that diverge" },
  photo_led: { facts: 0, note: "a photograph of the subject, and something to say over it" },
};

/** Whether the material can carry this shape, and by how much it falls short. */
export function canCarry(shape: string, facts: Fact[]): { ok: boolean; reason: string } {
  const need = SHAPE_NEEDS[shape];
  if (!need) return { ok: false, reason: `unknown shape ${shape}` };
  const comparable = facts.filter((fact) => fact.asOf);
  const ok = comparable.length >= need.facts;
  return {
    ok,
    reason: ok ? need.note : `${shape} needs ${need.note}; the material has ${comparable.length} dated fact(s)`,
  };
}
