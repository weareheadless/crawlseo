import { z } from "zod";

const text = z.string().refine(value => value.trim().length > 0);
const proposal = z.object({
  title: text, case: text, change: text, measure: text, uncertainty: text,
  sources: z.array(text).min(1),
}).strict();
const submission = z.object({ opportunities: z.array(z.unknown()), notes: text }).strict();
const review = z.object({
  priorities: z.array(z.number().int().nonnegative()), assessment: text,
}).strict();

/** Validate site-local references only. A reviewer still has to inspect the
 * original records to judge support. Keep invalid entries at their indexes. */
export function checkSubmission(raw: unknown, references: ReadonlySet<string>) {
  const { opportunities, notes } = submission.parse(raw);
  return {
    notes,
    entries: opportunities.map((value, index) => {
      const parsed = proposal.safeParse(value);
      if (!parsed.success) return { index, errors: parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`) };
      const errors = parsed.data.sources.filter(id => !references.has(id)).map(id => `Unknown reference: ${id}`);
      if (!parsed.data.sources.some(id => id !== "context")) errors.push("Missing original observation");
      return errors.length ? { index, errors } : { index, opportunity: parsed.data };
    }),
  };
}

export function checkReview(raw: unknown, checked: ReturnType<typeof checkSubmission>) {
  const result = review.parse(raw);
  if (new Set(result.priorities).size !== result.priorities.length) throw new Error("Duplicate priority");
  const priorities = result.priorities.map(index => {
    const entry = checked.entries[index];
    if (!entry?.opportunity) throw new Error(`Invalid priority: ${index}`);
    return entry;
  });
  return { assessment: result.assessment, priorities };
}
