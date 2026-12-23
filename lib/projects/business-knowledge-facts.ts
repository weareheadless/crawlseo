/**
 * Pure projections over a stored business-knowledge fact.
 *
 * A fact is `{ value, provenance, publicationUse, locale? }`. Three readers need
 * different parts of it (the evidence packet needs provenance for citation, the
 * site brief needs status, the tenant report needs "is this usable at all"), so
 * the shape is read in one place instead of being re-parsed per caller.
 */

type BrandscriptRecord = Record<string, unknown>;

function brandscriptRecord(value: unknown): BrandscriptRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as BrandscriptRecord) : null;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function textListOf(value: unknown): string[] {
  return Array.isArray(value) ? value.map(textOf).filter(Boolean) : [];
}

/**
 * The brandscript, rendered by the one formatter every reader shares.
 *
 * `multiline` is for a dashboard panel; the compact form is for a brief or a
 * prompt row, where one fact is one line.
 */
export function formatBrandscript(value: unknown, options: { multiline?: boolean } = {}): string | null {
  const script = brandscriptRecord(value);
  if (!script || (!("oneLiner" in script) && !Array.isArray(script.segments))) return null;
  const oneLiner = textOf(script.oneLiner);
  const segments = Array.isArray(script.segments)
    ? script.segments.map(brandscriptRecord).filter((segment): segment is BrandscriptRecord => Boolean(segment))
    : [];
  const renderSegment = (segment: BrandscriptRecord, index: number): string => {
    const problem = brandscriptRecord(segment.problem) ?? {};
    const proof = textListOf(segment.proof);
    const plan = textListOf(segment.plan);
    const searchStages = textListOf(segment.searchStages);
    const title = [textOf(segment.name), textOf(segment.key) ? `(${textOf(segment.key)})` : ""].filter(Boolean).join(" ");
    const fields: Array<[string, string]> = [
      ["desire", textOf(segment.desire)],
      ["problem", [textOf(problem.external), textOf(problem.internal), textOf(problem.philosophical)].filter(Boolean).join(" | ")],
      ["villain", textOf(segment.villain)],
      ["empathy", textOf(segment.empathy)],
      ["proof", proof.join("; ")],
      ["plan", plan.join(" -> ")],
      ["direct CTA", textOf(segment.directCta)],
      ["transitional CTA", textOf(segment.transitionalCta)],
      ["stakes", textOf(segment.stakes)],
      ["success", textOf(segment.success)],
      ["search stages", searchStages.join("; ")],
    ].filter(([, value]) => Boolean(value)) as Array<[string, string]>;
    if (options.multiline) {
      return [
        `Segment ${index + 1}${title ? `: ${title}` : ""}`,
        ...fields.map(([label, value]) => `  ${label}: ${value}`),
      ].join("\n");
    }
    return `segment ${index + 1}${title ? ` ${title}` : ""}: ${fields.map(([label, value]) => `${label}: ${value}`).join("; ")}`;
  };
  const body = segments.map(renderSegment);
  if (options.multiline) {
    return [oneLiner ? `One-liner: ${oneLiner}` : null, ...body].filter(Boolean).join("\n");
  }
  return [oneLiner ? `one-liner: ${oneLiner}` : null, ...body].filter(Boolean).join(" | ");
}

export function knowledgeFactValue(value: unknown): string[] {
  if (!value || typeof value !== "object") return [];
  const row = value as { value?: unknown };
  if (typeof row.value === "string") return row.value.trim() ? [row.value] : [];
  if (Array.isArray(row.value)) {
    return row.value.filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim()));
  }
  const brandscript = formatBrandscript(row.value);
  if (brandscript) return [brandscript];
  return [];
}

export function knowledgeFactMeta(value: unknown): {
  sourceUrl: string | null;
  provenanceKind: string;
  provenanceStatus: string;
  originSystem: string;
  actorType: string;
  publicationUse: string;
} {
  if (!value || typeof value !== "object") {
    return { sourceUrl: null, provenanceKind: "unknown", provenanceStatus: "unknown", originSystem: "unknown", actorType: "unknown", publicationUse: "unknown" };
  }
  const row = value as {
    provenance?: { evidenceUri?: unknown; kind?: unknown; status?: unknown; originSystem?: unknown; actor?: { type?: unknown } };
    publicationUse?: unknown;
  };
  return {
    sourceUrl: typeof row.provenance?.evidenceUri === "string" ? row.provenance.evidenceUri : null,
    provenanceKind: typeof row.provenance?.kind === "string" ? row.provenance.kind : "unknown",
    provenanceStatus: typeof row.provenance?.status === "string" ? row.provenance.status : "unknown",
    originSystem: typeof row.provenance?.originSystem === "string" ? row.provenance.originSystem : "unknown",
    actorType: typeof row.provenance?.actor?.type === "string" ? row.provenance.actor.type : "unknown",
    publicationUse: typeof row.publicationUse === "string" ? row.publicationUse : "unknown",
  };
}

/**
 * Whether a fact can be stated as a business fact without the owner accepting
 * the revision it appears in.
 *
 * The owner's own words are trusted wherever they sit: an owner write or
 * correction (`owner_input` / `owner_confirmed`), or a declaration published by
 * the platform. Everything a model or research run wrote stays an observation
 * until the owner accepts a revision that contains it.
 */
export function isTrustedKnowledgeFact(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const meta = knowledgeFactMeta(value);
  if (meta.provenanceKind === "owner_input" || meta.provenanceStatus === "owner_confirmed") return true;
  return meta.originSystem === "weareheadless"
    && (meta.actorType === "owner" || meta.provenanceStatus === "verified");
}

/**
 * Whether a stored revision carries a business fact the why-leg can cite.
 *
 * A language tag alone is not a business fact. Accepts both the stored shape and
 * the extractor's raw values, because both are asked the same question.
 */
export function hasUsableKnowledgeFields(fields: unknown): boolean {
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) return false;
  for (const [key, entry] of Object.entries(fields as Record<string, unknown>)) {
    if (key === "contentLanguage") continue;
    const values = knowledgeFactValue(entry);
    if (values.length > 0) return true;
    const value = entry && typeof entry === "object" ? (entry as { value?: unknown }).value : entry;
    if (value != null && typeof value !== "string" && typeof value !== "object") return true;
  }
  return false;
}

/** The first value of a stored or raw field, as text. */
export function knowledgeFieldText(fields: Record<string, unknown> | null | undefined, key: string): string | null {
  const value = fields?.[key];
  const values = knowledgeFactValue(value);
  if (values.length > 0) return values[0];
  const raw = value && typeof value === "object" ? (value as { value?: unknown }).value : value;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

/** Every value of a stored or raw field. */
export function knowledgeFieldList(fields: Record<string, unknown> | null | undefined, key: string): string[] {
  const value = fields?.[key];
  const values = knowledgeFactValue(value);
  if (values.length > 0) return values;
  const raw = value && typeof value === "object" ? (value as { value?: unknown }).value : value;
  return typeof raw === "string" ? raw.split(/[;,]/).map((entry) => entry.trim()).filter(Boolean) : [];
}
