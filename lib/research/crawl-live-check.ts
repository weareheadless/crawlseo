/**
 * The shape a live check needs. It used to live in the legacy crawl action
 * factory; the factory is retired (Wave 6) so the type lives with its consumer.
 */
export type CrawlActionDraft = {
  dedupeKey: string;
  title: string;
  targetUrl: string;
  recommendation: string;
  priority: number;
  issueType: string;
  kind: "fix_technical_issue" | "fix_broken_link" | "fix_business_identity_jsonld";
  fixMode: "site_code" | "blog_content";
  severity: string;
  groupKey: string;
  groupLabel: string;
  affectedPages: number;
  evidence: Record<string, unknown>;
};
import type { BusinessKnowledgeDocument, BusinessKnowledgeFields } from "@/lib/projects/business-knowledge";

export type SchemaSemanticsFinding = { code: string; field: string; status: "match" | "mismatch" | "unknown"; expected?: string; observed?: string; evidence: string; key: string; location?: string };
export type SchemaAuditProjection = { visibleText: string; jsonLdBlocks: string[] };

/** Keep only bounded evidence needed by the audit; never retain a crawled document. */
export function schemaAuditProjection(html: string | null | undefined): SchemaAuditProjection | null {
  if (!html) return null;
  const jsonLdBlocks: string[] = [];
  const re = /<script\b(?=[^>]*type=["']application\/ld\+json["'])[^>]*>([\s\S]*?)<\/script>/gi;
  let block: RegExpExecArray | null;
  let remaining = 20_000;
  while ((block = re.exec(html)) && remaining > 0 && jsonLdBlocks.length < 8) {
    const text = block[1].slice(0, remaining);
    jsonLdBlocks.push(text);
    remaining -= text.length;
  }
  const visibleText = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ").replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;|&#160;/gi, " ").replace(/&amp;/gi, "&").replace(/\s+/g, " ").trim().slice(0, 4000);
  return { visibleText, jsonLdBlocks };
}

/** Detect-only comparison of approved business facts with page-visible text and JSON-LD. */
export function auditSchemaSemantics(input: string | SchemaAuditProjection | null | undefined, knowledge: Pick<BusinessKnowledgeDocument, "fields"> | null | undefined): SchemaSemanticsFinding[] {
  const projection = typeof input === "string" ? schemaAuditProjection(input) : input;
  if (!projection || !knowledge) return [{ code: "AUDIT_INPUT_UNAVAILABLE", field: "page/businessKnowledge", status: "unknown", evidence: !projection ? "Published page HTML is unavailable" : "Canonical business knowledge is unavailable", key: "AUDIT_INPUT_UNAVAILABLE:page/businessKnowledge", location: !projection ? "page HTML" : "business knowledge API" }];
  const visible = projection.visibleText;
  const blocks: unknown[] = [];
  for (const block of projection.jsonLdBlocks) { try { const parsed: unknown = JSON.parse(block); blocks.push(...(Array.isArray(parsed) ? parsed : [parsed])); } catch { return [{ code: "INVALID_JSONLD", field: "structuredData", status: "unknown", evidence: "A JSON-LD block could not be parsed", key: "INVALID_JSONLD:structuredData" }]; } }
  if (!blocks.length) return [{ code: "STRUCTURED_DATA_MISSING", field: "structuredData", status: "unknown", evidence: "No JSON-LD structured data was present to compare", key: "STRUCTURED_DATA_MISSING:structuredData" }];
  const flatten = (item: unknown): Record<string, unknown>[] => {
    if (!item || typeof item !== "object") return [];
    const obj = item as Record<string, unknown>;
    return [...(Array.isArray(obj["@graph"]) ? obj["@graph"].flatMap(flatten) : []), obj];
  };
  const nodes = blocks.flatMap(flatten);
  const mappings: Array<["businessName" | "location", string, string]> = [["businessName", "name", "name"], ["location", "address", "address"]];
  const findings: SchemaSemanticsFinding[] = [];
  const valueText = (v: unknown): string => typeof v === "string" ? v : v && typeof v === "object" ? JSON.stringify(v) : "";
  for (const [field, schemaKey, label] of mappings) {
    const fact = knowledge.fields[field];
    if (!fact) continue;
    if (fact.publicationUse !== "approved" || !["owner_confirmed", "admin_confirmed", "verified"].includes(fact.provenance.status)) {
      findings.push({ code: "BUSINESS_FACT_NOT_PUBLISHABLE", field, status: "unknown", evidence: `Canonical ${field} is not approved for publication`, key: `BUSINESS_FACT_NOT_PUBLISHABLE:${field}`, location: "canonical business knowledge" }); continue;
    }
    const expected = Array.isArray(fact.value) ? fact.value.join(", ") : typeof fact.value === "string" ? fact.value : JSON.stringify(fact.value);
    if (!expected.trim()) {
      findings.push({ code: "CANONICAL_VALUE_UNAVAILABLE", field, status: "unknown", evidence: `Canonical ${field} is empty`, key: `CANONICAL_VALUE_UNAVAILABLE:${field}`, location: "canonical business knowledge" });
      continue;
    }
    for (const [representation, observed] of [["visible", visible], ["structuredData", nodes.map(n => valueText(n[schemaKey])).join(" ")]] as const) {
      if (!observed) { findings.push({ code: "REPRESENTATION_UNREADABLE", field, status: "unknown", evidence: `${representation} value for ${label} is unavailable`, key: `REPRESENTATION_UNREADABLE:${field}:${representation}`, location: representation }); continue; }
      const matched = observed.toLocaleLowerCase().includes(expected.toLocaleLowerCase());
      findings.push({
        code: matched ? "BUSINESS_CONTENT_MATCH" : "BUSINESS_CONTENT_MISMATCH",
        field,
        status: matched ? "match" : "mismatch",
        expected,
        observed: observed.slice(0, 240),
        evidence: matched
          ? `${representation} contained the canonical approved ${label} (${expected})`
          : `${representation} did not contain the canonical approved ${label} (${expected})`,
        // Keep the comparison identity stable across positive and negative outcomes.
        key: `BUSINESS_CONTENT_MISMATCH:${field}:${representation}`,
        location: representation,
      });
    }
  }
  return findings;
}

/** Verify identity JSON-LD against accepted owner facts without inferring values. */
export function identityJsonLdMatchesAcceptedRevision(input: string | SchemaAuditProjection | null | undefined, knowledge: Pick<BusinessKnowledgeDocument, "fields"> | null | undefined): { passed: boolean; mismatchedFields: string[]; requiredFields: string[] } {
  const projection = typeof input === "string" ? schemaAuditProjection(input) : input;
  const requiredFields = ["businessName"];
  if (!projection || !knowledge) return { passed: false, mismatchedFields: requiredFields, requiredFields };
  const parsed = projection.jsonLdBlocks.flatMap((block) => {
    try { const value: unknown = JSON.parse(block); return Array.isArray(value) ? value : [value]; } catch { return []; }
  });
  const flatten = (item: unknown): Record<string, unknown>[] => {
    if (!item || typeof item !== "object") return [];
    const obj = item as Record<string, unknown>;
    return [...(Array.isArray(obj["@graph"]) ? obj["@graph"].flatMap(flatten) : []), obj];
  };
  const nodes = parsed.flatMap(flatten).filter((node) => {
    const type = node["@type"];
    return (Array.isArray(type) ? type : [type]).some((value) => typeof value === "string" && /organization|localbusiness|corporation/i.test(value));
  });
  const mismatchedFields: string[] = [];
  const compare = (field: "businessName" | "location", key: string) => {
    const fact = knowledge.fields[field];
    if (!fact || fact.publicationUse !== "approved" || !["owner_confirmed", "admin_confirmed", "verified"].includes(fact.provenance.status)) return;
    const expected = Array.isArray(fact.value) ? fact.value.join(", ") : typeof fact.value === "string" ? fact.value : JSON.stringify(fact.value);
    if (!nodes.some((node) => {
      const observed = node[key];
      const text = typeof observed === "string" ? observed : observed && typeof observed === "object" ? JSON.stringify(observed) : "";
      return text.toLocaleLowerCase().includes(expected.toLocaleLowerCase());
    })) mismatchedFields.push(field);
  };
  compare("businessName", "name");
  compare("location", "address");
  return { passed: nodes.length > 0 && mismatchedFields.length === 0, mismatchedFields, requiredFields };
}

export type CrawlLiveCheck = {
  checked_at: string;
  status: number | null;
  issue_type: string;
  issue_reproduced: boolean | null;
  h1_count?: number | null;
  title_present?: boolean;
  description_present?: boolean;
  canonical_present?: boolean;
  schema_present?: boolean;
  images_missing_alt?: number;
  image_count?: number;
  reproduced_url?: string | null;
  checked_urls?: string[];
  reason?: string;
};

function extractTag(html: string, pattern: RegExp): string | null {
  return html.match(pattern)?.[1]?.trim() || null;
}

export function liveCheckFromHtml(issueType: string, html: string): Omit<CrawlLiveCheck, "checked_at" | "status" | "issue_type"> {
  const h1Count = [...html.matchAll(/<h1\b[^>]*>[\s\S]*?<\/h1>/gi)].length;
  const title = extractTag(html, /<title[^>]*>([\s\S]*?)<\/title>/i);
  const description = extractTag(
    html,
    /<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i,
  ) || extractTag(
    html,
    /<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["']/i,
  );
  const canonical = extractTag(
    html,
    /<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i,
  ) || extractTag(
    html,
    /<link[^>]+href=["']([^"']+)["'][^>]+rel=["']canonical["']/i,
  );
  const hasSchema = /application\/ld\+json/i.test(html)
    || /\bitemscope\b/i.test(html)
    || /\bitemtype\b/i.test(html);
  const imgTags = [...html.matchAll(/<img\b[^>]*>/gi)].map((match) => match[0]);
  const imagesMissingAlt = imgTags.filter((tag) => !/\balt\s*=\s*["'][^"']+["']/i.test(tag)).length;

  let issueReproduced: boolean | null = null;
  if (issueType === "MISSING_H1") issueReproduced = h1Count === 0;
  else if (issueType === "MULTIPLE_H1") issueReproduced = h1Count > 1;
  else if (issueType === "MISSING_TITLE") issueReproduced = !title;
  else if (issueType === "MISSING_DESCRIPTION") issueReproduced = !description;
  else if (issueType === "MISSING_CANONICAL") issueReproduced = !canonical;
  else if (issueType === "MISSING_SCHEMA") issueReproduced = !hasSchema;
  else if (issueType === "MISSING_ALT") issueReproduced = imagesMissingAlt > 0;

  return {
    h1_count: h1Count,
    title_present: Boolean(title),
    description_present: Boolean(description),
    canonical_present: Boolean(canonical),
    schema_present: hasSchema,
    images_missing_alt: imagesMissingAlt,
    image_count: imgTags.length,
    issue_reproduced: issueReproduced,
  };
}
