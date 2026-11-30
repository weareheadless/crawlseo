/**
 * The numbers a post can state, with where each came from.
 *
 * A finding says what is worth talking about; a fact says what can be printed. They
 * are not the same object, and collapsing them is why a "figure" post could be
 * chosen from material that contained no figure. This extracts facts from crawled
 * pages deterministically — no model, no cost — so a shape can check whether it has
 * anything to stand on before anyone designs a page.
 *
 * A fact is only a fact if it can be sourced. A number usually dates itself and is
 * comparable over time, which is what a figure or a video about change needs; a rule,
 * a step or a technique is equally true and equally postable, and a freediving school
 * or an atelier has nothing but those. So a fact carries its kind, and a shape asks
 * for the kind it can use rather than for a number it does not need.
 */

export type Fact = {
  /** The number as printed, with its currency symbol if it had one. */
  value: string;
  unit: string;
  /**
   * measure: a number that can be compared over time.
   * rule: what must or must not be done.
   * step: one stage of a process, in order.
   */
  kind: "measure" | "rule" | "step";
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
          kind: "measure",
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
/**
 * What each shape actually needs. Only two of them need dates: a figure is a number
 * with a "when", and a reel is two facts that move, which is a comparison over time.
 * A carousel is a list of points and a photo post is a picture — demanding years of
 * those was rejecting posts the material could carry perfectly well.
 */
export const SHAPE_NEEDS: Record<
  string,
  { points: number; dated: number; photos: number; sequence: number; note: string }
> = {
  figure: { points: 1, dated: 1, photos: 0, sequence: 0, note: "one number with a unit and a date" },
  carousel: { points: 3, dated: 0, photos: 0, sequence: 0, note: "three to five distinct points that can each stand alone" },
  // A video is motion, not arithmetic. Two facts that move — a cost accumulating, two
  // diverging — is one way to film an argument; a technique or a process is another,
  // and it is the only one a dive school or an atelier has.
  reel: { points: 2, dated: 0, photos: 0, sequence: 2, note: "either two dated facts that move, or a sequence of steps and rules" },
  photo_led: { points: 0, dated: 0, photos: 1, sequence: 0, note: "a photograph of the subject, and something to say over it" },
};

/** Whether the material can carry this shape, and what it is short of. */
/**
 * Whether the material can carry this shape.
 *
 * `points` are things the post can say one at a time — a service, a step, a rule, a
 * number. A carousel needs three of those, and they are not necessarily numbers: an
 * atelier's three services are three frames, and demanding prices of it was making
 * every service business a photo post.
 */
export function canCarry(
  shape: string,
  facts: Fact[],
  photos = 0,
  points: string[] = [],
): { ok: boolean; reason: string } {
  const need = SHAPE_NEEDS[shape];
  if (!need) return { ok: false, reason: `unknown shape ${shape}` };
  // Distinct points, not repetitions: one sentence quoting three prices is one
  // point, and a carousel of it would show the same thing three times.
  const said = new Set([...facts.map((fact) => fact.text), ...points.map((point) => point.trim().toLowerCase())].filter(Boolean));
  const points_ = said.size;
  const dated = new Set(facts.filter((fact) => fact.asOf).map((fact) => fact.text)).size;
  const short: string[] = [];
  if (points_ < need.points) short.push(`${need.points} point(s), has ${points_}`);
  if (dated < need.dated) short.push(`${need.dated} dated fact(s), has ${dated}`);
  // A sequence is steps or rules in an order the video can follow. They are read
  // from a page's prose by a model, not matched against a word list, because which
  // words mean "first" is a property of the language and not of the shape.
  if (need.sequence) {
    const sequence = facts.filter((fact) => fact.kind === "step" || fact.kind === "rule").length;
    if (sequence < need.sequence && dated < need.sequence) {
      short.push(`${need.sequence} step(s) or dated fact(s), has ${sequence} step(s) and ${dated} dated`);
    }
  }
  // A picture-led post needs a picture of the subject; the material said so or it
  // did not, and a page's own images are the only ones anyone has checked.
  if (photos < need.photos) short.push(`${need.photos} photograph(s) of the subject, has ${photos}`);
  return {
    ok: short.length === 0,
    reason: short.length === 0 ? need.note : `${shape} needs ${need.note} — short of ${short.join(" and ")}`,
  };
}
