import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";

import { chatJson, type ChatConfig, type ChatUsage } from "@/lib/ai/chat";
import { analystLlmChainConfigs } from "@/lib/ai/provider-chain";
import {
  businessKnowledgeFieldsSchema,
  writeBusinessKnowledge,
  type BusinessKnowledgeFields,
} from "@/lib/projects/business-knowledge";
import { knowledgeFactMeta } from "@/lib/projects/business-knowledge-facts";
import { loadTopicTaxonomy, type TopicDefinition } from "@/lib/research/topic-taxonomy";
import { readBusinessKnowledgeSplit } from "@/lib/site/context";

/**
 * Draft a StoryBrand brandscript from the owner's trusted facts and measured
 * evidence: money pages in the latest crawl and the GSC queries that bring
 * clicks to them.
 *
 * The draft is a proposal, not an owner declaration: it is written to the
 * working revision with `ai_observation` / `assumed` / `internal_only`
 * provenance and never replaces an owner or accepted brandscript. An earlier
 * AI draft is only replaced when the caller explicitly passes `force`.
 *
 * One model call per site over the same analyst provider chain (opencode
 * deepseek-v4.1-flash first, then the shared fallbacks). The prompt labels
 * unconfirmed knowledge as such; validation in code drops proof lines without
 * a real trusted-fact citation, requires a direct CTA to match a conversion
 * goal when one exists, and runs the strict business-knowledge schema before
 * any write.
 */

export type BrandscriptValue = NonNullable<BusinessKnowledgeFields["brandscript"]>["value"];
export type BrandscriptSegment = BrandscriptValue["segments"][number];

export type BrandscriptDraftFact = {
  field: string;
  values: string[];
  status: string;
  kind: string;
  /** False for facts a proof line may not cite (prohibited claims). */
  citable: boolean;
};

export type BrandscriptDraftPage = {
  url: string;
  path: string;
  title: string | null;
  h1: string | null;
  meta: string | null;
  /** The crawl does not store button labels today; null unless a row supplies one. */
  primaryCta: string | null;
  queries: Array<{ query: string; clicks: number }>;
};

export type BrandscriptDraftInputs = {
  siteId: string;
  domain: string;
  language: string | null;
  businessName: string | null;
  audience: string | null;
  trustedFacts: BrandscriptDraftFact[];
  unconfirmedFacts: BrandscriptDraftFact[];
  ownerStatements: string[];
  verifiedTrustEvidence: string[];
  conversionGoals: string[];
  conversionGoalsSource: "trusted" | "unconfirmed" | "none";
  moneyPages: BrandscriptDraftPage[];
  notes: string[];
};

export type BrandscriptDraftTruncation = {
  what: string;
  kept: number;
  dropped: number;
};

export type BrandscriptDraftDroppedProof = {
  segment: string;
  line: string;
  reason: string;
};

export type BrandscriptDraftResult = {
  status: "drafted" | "dry_run" | "skipped" | "invalid" | "failed";
  reason: string | null;
  documentId: string | null;
  revision: number | null;
  written: boolean;
  brandscript: BrandscriptValue | null;
  provenanceNote: string | null;
  directCtaOwnerDeclared: boolean;
  droppedProofLines: BrandscriptDraftDroppedProof[];
  issues: string[];
  model: string | null;
  provider: string | null;
  usage: { promptTokens: number; completionTokens: number; costMicros: number | null };
  truncations: BrandscriptDraftTruncation[];
  inputsSummary: {
    trustedFields: number;
    unconfirmedFields: number;
    moneyPages: number;
    moneyPageQueries: number;
    conversionGoals: number;
    conversionGoalsSource: "trusted" | "unconfirmed" | "none";
  } | null;
};

export type BrandscriptDraftDb = Pick<
  PrismaClient,
  | "site"
  | "siteProfile"
  | "project"
  | "businessKnowledgeDocument"
  | "crawl"
  | "auditPage"
  | "keyword"
>;

/** Bounds on the measured-page evidence sent to the one model call. */
export const BRANDSCRIPT_DRAFT_BOUNDS = {
  moneyPages: 24,
  queriesPerPage: 10,
  callTimeoutMs: 5 * 60_000,
} as const;

const CITATION_PATTERN = /\[([A-Za-z][A-Za-z0-9_]*):(\d+)\]/g;
const PROOF_LINE_MAX = 500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function factValues(value: unknown): string[] {
  if (!isRecord(value)) return [];
  const raw = value.value;
  if (typeof raw === "string") return raw.trim() ? [raw.trim()] : [];
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim()))
    .map((entry) => entry.trim());
}

function listedFacts(fields: Record<string, unknown>): BrandscriptDraftFact[] {
  const out: BrandscriptDraftFact[] = [];
  for (const [field, entry] of Object.entries(fields)) {
    if (field === "brandscript" || field === "contentLanguage") continue;
    const meta = knowledgeFactMeta(entry);
    if (meta.publicationUse === "prohibited") continue;
    const values = factValues(entry);
    if (values.length === 0) continue;
    out.push({
      field,
      values,
      status: meta.provenanceStatus,
      kind: meta.provenanceKind,
      citable: field !== "prohibitedClaims",
    });
  }
  return out;
}

function pagePath(value: string): string {
  try {
    const path = new URL(value).pathname || "/";
    return path.length > 1 ? path.replace(/\/+$/, "") : path;
  } catch {
    const path = value.split(/[?#]/)[0] || "/";
    return path.length > 1 ? path.replace(/\/+$/, "") : path;
  }
}

function normalisePath(value: string): string {
  const path = value.trim().startsWith("/") ? value.trim() : `/${value.trim()}`;
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

/**
 * Compare URL paths without depending on percent-escape case or path case.
 * The stored taxonomy lowercases preferred paths, while a crawled URL keeps
 * its encoded form (`%C3%A9` vs `%c3%a9`).
 */
function pathKey(value: string): string {
  const path = normalisePath(pagePath(value));
  try {
    return decodeURIComponent(path).toLowerCase();
  } catch {
    return path.toLowerCase();
  }
}

function isMoneyTopic(topic: TopicDefinition): boolean {
  if (["commercial", "transactional", "local", "mixed"].includes(topic.intent)) return true;
  return ["service", "product", "business", "brand"].includes(topic.coverageKind);
}

function normaliseCta(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** Load the exact evidence packet one brandscript draft call may read. */
export async function loadBrandscriptDraftInputs(
  db: BrandscriptDraftDb,
  siteId: string
): Promise<{ inputs: BrandscriptDraftInputs; truncations: BrandscriptDraftTruncation[] }> {
  const site = await db.site.findUnique({
    where: { id: siteId },
    select: { id: true, domain: true, projectId: true },
  });
  if (!site) throw new Error(`Site ${siteId} not found`);

  const [profile, split, taxonomy, crawl] = await Promise.all([
    db.siteProfile.findUnique({ where: { siteId }, select: { language: true, audience: true } }),
    readBusinessKnowledgeSplit(db as never, site.projectId),
    loadTopicTaxonomy(db as never, siteId),
    db.crawl.findFirst({
      where: { siteId, status: "COMPLETED" },
      orderBy: { finishedAt: "desc" },
      select: { id: true, finishedAt: true },
    }),
  ]);

  const trustedFields = split?.trustedFields ?? {};
  const unconfirmedFields = split?.unconfirmedFields ?? {};
  const trustedFacts = listedFacts(trustedFields);
  const unconfirmedFacts = listedFacts(unconfirmedFields);

  const conversionGoalsTrusted = trustedFacts.find((fact) => fact.field === "conversionGoals")?.values ?? [];
  const conversionGoalsUnconfirmed = unconfirmedFacts.find((fact) => fact.field === "conversionGoals")?.values ?? [];
  const conversionGoals = conversionGoalsTrusted.length > 0 ? conversionGoalsTrusted : conversionGoalsUnconfirmed;
  const conversionGoalsSource: BrandscriptDraftInputs["conversionGoalsSource"] =
    conversionGoalsTrusted.length > 0 ? "trusted" : conversionGoalsUnconfirmed.length > 0 ? "unconfirmed" : "none";

  const truncations: BrandscriptDraftTruncation[] = [];
  const notes: string[] = [];

  const topicPaths: Array<{ path: string; key: string }> = [];
  if (taxonomy) {
    for (const topic of taxonomy.topics) {
      if (!isMoneyTopic(topic)) continue;
      for (const path of topic.preferredPages ?? []) {
        const normalised = normalisePath(path);
        const key = pathKey(normalised);
        if (!topicPaths.some((entry) => entry.key === key)) topicPaths.push({ path: normalised, key });
      }
    }
  } else {
    notes.push("no stored topic taxonomy; money pages could not be selected");
  }

  const crawlPages = crawl
    ? await db.auditPage.findMany({
        where: { crawlId: crawl.id, statusCode: { gte: 200, lt: 300 } },
        select: { url: true, title: true, h1s: true, description: true },
      })
    : [];
  const crawlByPath = new Map<string, (typeof crawlPages)[number]>();
  for (const row of crawlPages) {
    const key = pathKey(row.url);
    if (!crawlByPath.has(key)) crawlByPath.set(key, row);
  }

  const keywordRows = await db.keyword.groupBy({
    by: ["page", "query"],
    where: { siteId, clicks: { gt: 0 } },
    _sum: { clicks: true },
    orderBy: { _sum: { clicks: "desc" } },
  });
  const queriesByPath = new Map<string, Array<{ query: string; clicks: number }>>();
  for (const row of keywordRows as Array<{ page?: unknown; query?: unknown; _sum?: { clicks?: unknown } }>) {
    if (typeof row.page !== "string" || typeof row.query !== "string" || !row.query.trim()) continue;
    const key = pathKey(row.page);
    const clicks = typeof row._sum?.clicks === "number" ? row._sum.clicks : 0;
    if (clicks <= 0) continue;
    const bucket = queriesByPath.get(key) ?? [];
    bucket.push({ query: row.query.trim(), clicks });
    queriesByPath.set(key, bucket);
  }

  const moneyPageCandidates: Array<{ page: BrandscriptDraftPage; order: number; totalClicks: number }> = [];
  let missingFromCrawl = 0;
  for (const [order, entry] of topicPaths.entries()) {
    const { path, key } = entry;
    const row = crawlByPath.get(key);
    if (!row) {
      missingFromCrawl += 1;
      continue;
    }
    const allQueries = queriesByPath.get(key) ?? [];
    const keptQueries = allQueries.slice(0, BRANDSCRIPT_DRAFT_BOUNDS.queriesPerPage);
    if (allQueries.length > keptQueries.length) {
      truncations.push({
        what: `money_page_queries:${path}`,
        kept: keptQueries.length,
        dropped: allQueries.length - keptQueries.length,
      });
    }
    const record = row as unknown as Record<string, unknown>;
    const h1s = Array.isArray(row.h1s)
      ? row.h1s.filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim()))
      : [];
    const primaryCta =
      text(record.primaryCta) ?? text(record.primary_cta) ?? text(record.ctaText) ?? null;
    const totalClicks = allQueries.reduce((sum, entry) => sum + entry.clicks, 0);
    moneyPageCandidates.push({
      order,
      totalClicks,
      page: {
        url: row.url,
        path: pagePath(row.url),
        title: row.title ?? null,
        h1: h1s.length > 0 ? h1s.join(" | ") : null,
        meta: row.description ?? null,
        primaryCta,
        queries: keptQueries,
      },
    });
  }
  if (missingFromCrawl > 0) {
    truncations.push({ what: "money_pages.not_in_latest_crawl", kept: moneyPageCandidates.length, dropped: missingFromCrawl });
  }
  // Selection by relevance: pages that already earn clicks first, then the
  // taxonomy's own order. The bound and every drop are reported.
  moneyPageCandidates.sort(
    (left, right) => right.totalClicks - left.totalClicks || left.order - right.order
  );
  const keptMoneyPages = moneyPageCandidates.slice(0, BRANDSCRIPT_DRAFT_BOUNDS.moneyPages);
  if (moneyPageCandidates.length > keptMoneyPages.length) {
    truncations.push({
      what: "money_pages",
      kept: keptMoneyPages.length,
      dropped: moneyPageCandidates.length - keptMoneyPages.length,
    });
  }
  const moneyPages = keptMoneyPages.map((entry) => entry.page);

  const factValue = (facts: BrandscriptDraftFact[], field: string): string[] =>
    facts.find((fact) => fact.field === field)?.values ?? [];

  return {
    inputs: {
      siteId: site.id,
      domain: site.domain,
      language: profile?.language ?? null,
      businessName: factValue(trustedFacts, "businessName")[0] ?? null,
      audience: typeof profile?.audience === "string" && profile.audience.trim() ? profile.audience.trim() : null,
      trustedFacts,
      unconfirmedFacts,
      ownerStatements: factValue(trustedFacts, "ownerStatements"),
      verifiedTrustEvidence: factValue(trustedFacts, "verifiedTrustEvidence"),
      conversionGoals,
      conversionGoalsSource,
      moneyPages,
      notes,
    },
    truncations,
  };
}

type CleanResult =
  | {
      ok: true;
      brandscript: BrandscriptValue;
      provenanceNote: string | null;
      directCtaOwnerDeclared: boolean;
      dropped: BrandscriptDraftDroppedProof[];
    }
  | { ok: false; issues: string[]; dropped: BrandscriptDraftDroppedProof[] };

function cleanBrandscript(
  raw: BrandscriptValue | Record<string, unknown>,
  inputs: BrandscriptDraftInputs
): CleanResult {
  const dropped: BrandscriptDraftDroppedProof[] = [];
  const issues: string[] = [];
  const record = isRecord(raw) ? raw : {};
  const oneLiner = text(record.oneLiner);
  if (!oneLiner) issues.push("oneLiner is required");
  const rawSegments = Array.isArray(record.segments) ? record.segments : [];
  if (rawSegments.length < 1 || rawSegments.length > 3) {
    issues.push(`segments must contain 1 to 3 entries (got ${rawSegments.length})`);
  }

  const citable = new Map<string, string[]>();
  for (const fact of inputs.trustedFacts) {
    if (fact.citable) citable.set(fact.field, fact.values);
  }
  // Verified trust evidence is always citable when present, even if another
  // mapping named it differently in a caller.
  if (inputs.verifiedTrustEvidence.length > 0 && !citable.has("verifiedTrustEvidence")) {
    citable.set("verifiedTrustEvidence", inputs.verifiedTrustEvidence);
  }

  const conversionGoals = inputs.conversionGoals;

  const segments: BrandscriptSegment[] = [];
  for (const [index, rawSegment] of rawSegments.entries()) {
    if (!isRecord(rawSegment)) {
      issues.push(`segment ${index + 1} must be an object`);
      continue;
    }
    const segmentLabel = text(rawSegment.key) ?? `segment ${index + 1}`;
    const proofRaw = Array.isArray(rawSegment.proof) ? rawSegment.proof : [];
    const proof: string[] = [];
    for (const entry of proofRaw) {
      if (typeof entry !== "string") {
        dropped.push({ segment: segmentLabel, line: String(entry), reason: "proof line is not text" });
        continue;
      }
      const line = entry.trim();
      if (!line) continue;
      const citations = [...line.matchAll(CITATION_PATTERN)];
      if (citations.length === 0) {
        dropped.push({ segment: segmentLabel, line, reason: "missing trusted-fact citation" });
        continue;
      }
      let invalid: string | null = null;
      for (const match of citations) {
        const field = match[1]!;
        const valueIndex = Number(match[2]);
        const values = citable.get(field);
        if (!values) {
          invalid = `field "${field}" is not a trusted, citable fact`;
          break;
        }
        if (!Number.isInteger(valueIndex) || valueIndex < 0 || valueIndex >= values.length) {
          invalid = `value index ${match[2]} is out of range for ${field}`;
          break;
        }
      }
      if (invalid) {
        dropped.push({ segment: segmentLabel, line, reason: invalid });
        continue;
      }
      if (line.length > PROOF_LINE_MAX) {
        dropped.push({ segment: segmentLabel, line, reason: `proof line exceeds ${PROOF_LINE_MAX} characters` });
        continue;
      }
      proof.push(line);
    }

    let directCta = text(rawSegment.directCta);
    if (!directCta) {
      issues.push(`segment ${segmentLabel}: directCta is required`);
    } else if (conversionGoals.length > 0) {
      const matched = conversionGoals.find((goal) => normaliseCta(goal) === normaliseCta(directCta!));
      if (!matched) {
        issues.push(
          `segment ${segmentLabel}: directCta "${directCta}" does not match a conversionGoal (${conversionGoals.join(", ")})`
        );
      } else {
        directCta = matched;
      }
    }

    const problemRaw = isRecord(rawSegment.problem) ? rawSegment.problem : {};
    const problem = {
      external: text(problemRaw.external) ?? "",
      internal: text(problemRaw.internal) ?? "",
      philosophical: text(problemRaw.philosophical) ?? "",
    };
    const planRaw = Array.isArray(rawSegment.plan) ? rawSegment.plan : [];
    const plan = planRaw.map((entry) => (typeof entry === "string" ? entry.trim() : ""));
    const villain = text(rawSegment.villain);
    const transitionalCta = text(rawSegment.transitionalCta);
    const searchStagesRaw = Array.isArray(rawSegment.searchStages) ? rawSegment.searchStages : null;
    const segment: BrandscriptSegment = {
      key: text(rawSegment.key) ?? "",
      name: text(rawSegment.name) ?? "",
      desire: text(rawSegment.desire) ?? "",
      problem,
      ...(villain ? { villain } : {}),
      empathy: text(rawSegment.empathy) ?? "",
      proof,
      plan: plan as BrandscriptSegment["plan"],
      directCta: directCta ?? "",
      ...(transitionalCta ? { transitionalCta } : {}),
      stakes: text(rawSegment.stakes) ?? "",
      success: text(rawSegment.success) ?? "",
      ...(searchStagesRaw
        ? {
            searchStages: searchStagesRaw
              .filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim()))
              .map((entry) => entry.trim()),
          }
        : {}),
    };
    segments.push(segment);
  }

  if (issues.length > 0) return { ok: false, issues, dropped };

  const brandscript = { oneLiner: oneLiner!, segments };
  const provenanceNote =
    inputs.conversionGoalsSource === "none"
      ? "directCta is not owner-declared: the site has no conversionGoals fact"
      : inputs.conversionGoalsSource === "unconfirmed"
        ? "directCta matches an unconfirmed conversionGoals value; no owner-confirmed conversionGoals are declared"
        : null;
  const directCtaOwnerDeclared = inputs.conversionGoalsSource === "trusted";
  return { ok: true, brandscript, provenanceNote, directCtaOwnerDeclared, dropped };
}

function buildPrompt(inputs: BrandscriptDraftInputs): { system: string; user: string } {
  const goalsInstruction =
    inputs.conversionGoals.length > 0
      ? `directCta MUST be exactly one of these CONVERSION GOALS, copied character for character: ${inputs.conversionGoals.map((goal) => JSON.stringify(goal)).join(", ")}.`
      : "No conversionGoals fact is declared. Write a clear directCta; code will mark it as not owner-declared.";
  const system = [
    "You draft a StoryBrand (SB7) brandscript for one business from its own trusted facts and measured search evidence.",
    "Use the language of the audience/site. Keep the owner's words where they are given. Never invent a number, price, award, guarantee or proof.",
    "Return ONLY one JSON object with this exact shape:",
    '{"oneLiner":"problem + solution + result","segments":[{"key":"stable-id","name":"segment name","desire":"the ONE thing they want","problem":{"external":"...","internal":"...","philosophical":"..."},"villain":"optional","empathy":"we understand ...","proof":["statement [field:index]"],"plan":["step 1","step 2","step 3"],"directCta":"...","transitionalCta":"optional","stakes":"...","success":"...","searchStages":["optional buyer search phrases"]}]}',
    "Rules:",
    "- Return 1 to 3 segments. key must match ^[A-Za-z0-9][A-Za-z0-9._:-]*$ and be a short stable id. plan must be exactly 3 steps.",
    "- proof is an array of short proof lines. EVERY proof line MUST carry a citation token at the end in the form [field:index], where field is a field name from trustedFacts and index is the 0-based index into that field's values array. Example: \"Every shade is hand-sewn in the studio [ownerStatements:0]\".",
    "- Only values listed under trustedFacts may be cited. Never cite unconfirmedFacts. If no trusted fact supports a proof line, omit that line; an empty proof array is correct when nothing is supported.",
    `- ${goalsInstruction}`,
    "- Treat unconfirmedFacts as unconfirmed leads only. Never state them as facts and never cite them.",
    "- moneyPages and their queries are measured crawl/search evidence: use them to choose segments, their searchStages and how the story speaks to buyers, but do not treat page snippets as verified business facts.",
    "- Never state a prohibited claim. Use only the fields provided; do not add extra fields.",
    "- Output JSON only, no markdown or commentary.",
  ].join("\n");

  const payload = {
    site: {
      domain: inputs.domain,
      language: inputs.language,
      businessName: inputs.businessName,
      audienceFreeText: inputs.audience,
    },
    trustedFacts: inputs.trustedFacts.map((fact) => ({
      field: fact.field,
      values: fact.values,
      status: fact.status,
      kind: fact.kind,
      citable: fact.citable,
    })),
    ownerStatements: inputs.ownerStatements,
    verifiedTrustEvidence: inputs.verifiedTrustEvidence,
    conversionGoals: {
      values: inputs.conversionGoals,
      source: inputs.conversionGoalsSource,
    },
    unconfirmedFacts: {
      label: "UNCONFIRMED — do not state as fact and do not cite",
      fields: inputs.unconfirmedFacts.map((fact) => ({
        field: fact.field,
        values: fact.values,
        status: fact.status,
        kind: fact.kind,
      })),
    },
    moneyPages: inputs.moneyPages.map((page) => ({
      url: page.url,
      path: page.path,
      title: page.title,
      h1: page.h1,
      meta: page.meta,
      primaryCta: page.primaryCta,
      gscQueriesBringingClicks: page.queries,
    })),
    notes: inputs.notes,
  };
  return { system, user: JSON.stringify(payload, null, 2) };
}

export async function draftBrandscriptForSite(input: {
  db: BrandscriptDraftDb;
  siteId: string;
  dryRun?: boolean;
  force?: boolean;
  /** Injectable chain for tests; production uses the analyst provider chain. */
  chain?: ChatConfig[];
}): Promise<BrandscriptDraftResult> {
  const baseResult = (): BrandscriptDraftResult => ({
    status: "failed",
    reason: null,
    documentId: null,
    revision: null,
    written: false,
    brandscript: null,
    provenanceNote: null,
    directCtaOwnerDeclared: false,
    droppedProofLines: [],
    issues: [],
    model: null,
    provider: null,
    usage: { promptTokens: 0, completionTokens: 0, costMicros: null },
    truncations: [],
    inputsSummary: null,
  });

  const result = baseResult();
  const site = await input.db.site.findUnique({
    where: { id: input.siteId },
    select: { id: true, domain: true, projectId: true },
  });
  if (!site) {
    return { ...result, status: "failed", reason: `Site ${input.siteId} not found` };
  }
  if (!site.projectId) {
    return { ...result, status: "skipped", reason: "Site has no project; business knowledge cannot be read or written" };
  }

  const project = await input.db.project.findUnique({
    where: { id: site.projectId },
    select: { workspaceId: true },
  });
  if (!project) {
    return { ...result, status: "skipped", reason: "Site project not found" };
  }

  const split = await readBusinessKnowledgeSplit(input.db as never, site.projectId);
  const documentId = split?.documentId ?? `business-${site.projectId}`;
  const currentRevision = split?.revision ?? 0;
  result.documentId = documentId;
  result.revision = split?.revision ?? null;

  const hasOwnerBrandscript = Boolean(split?.trustedFields?.brandscript);
  const hasUnconfirmedBrandscript = Boolean(split?.unconfirmedFields?.brandscript);
  if (hasOwnerBrandscript) {
    return {
      ...result,
      status: "skipped",
      reason: "an owner or accepted brandscript already exists and is never overwritten",
    };
  }
  if (hasUnconfirmedBrandscript && input.force !== true) {
    return {
      ...result,
      status: "skipped",
      reason: "an AI brandscript draft already exists; re-run with force to replace it",
    };
  }

  const loaded = await loadBrandscriptDraftInputs(input.db, input.siteId);
  const { inputs, truncations } = loaded;
  result.truncations = truncations;
  result.inputsSummary = {
    trustedFields: inputs.trustedFacts.length,
    unconfirmedFields: inputs.unconfirmedFacts.length,
    moneyPages: inputs.moneyPages.length,
    moneyPageQueries: inputs.moneyPages.reduce((sum, page) => sum + page.queries.length, 0),
    conversionGoals: inputs.conversionGoals.length,
    conversionGoalsSource: inputs.conversionGoalsSource,
  };

  const chain = input.chain ?? analystLlmChainConfigs();
  if (chain.length === 0) {
    return {
      ...result,
      status: "failed",
      reason: "No model account is configured for the analyst chain",
      model: null,
      provider: null,
    };
  }
  result.model = chain[0]?.model ?? null;
  result.provider = chain[0]?.provider ?? null;

  const prompt = buildPrompt(inputs);
  let decoded: unknown;
  try {
    decoded = await chatJson({
      chain,
      system: prompt.system,
      user: prompt.user,
      temperature: 0.2,
      timeoutMs: BRANDSCRIPT_DRAFT_BOUNDS.callTimeoutMs,
      onUsage: (reported: ChatUsage) => {
        result.usage.promptTokens += reported.promptTokens;
        result.usage.completionTokens += reported.completionTokens;
        if (reported.costMicros !== undefined) {
          result.usage.costMicros = (result.usage.costMicros ?? 0) + reported.costMicros;
        }
        result.model = reported.model;
        result.provider = reported.provider ?? result.provider;
      },
      onAttempt: (record) => {
        if (record.status === "ok") {
          result.model = record.model ?? result.model;
          result.provider = record.provider ?? result.provider;
        }
      },
    });
  } catch (error) {
    return {
      ...result,
      status: "failed",
      reason: error instanceof Error ? error.message.slice(0, 400) : "the model call failed",
    };
  }

  const raw = isRecord(decoded) && isRecord(decoded.brandscript) ? decoded.brandscript : decoded;
  const cleaned = cleanBrandscript(raw as Record<string, unknown>, inputs);
  result.droppedProofLines = cleaned.dropped;
  if (!cleaned.ok) {
    return { ...result, status: "invalid", issues: cleaned.issues, reason: "the drafted brandscript failed validation" };
  }

  result.brandscript = cleaned.brandscript;
  result.provenanceNote = cleaned.provenanceNote;
  result.directCtaOwnerDeclared = cleaned.directCtaOwnerDeclared;

  const now = new Date().toISOString();
  const brandscriptFact = {
    value: cleaned.brandscript,
    provenance: {
      kind: "ai_observation" as const,
      sourceId: "brandscript-drafter",
      originSystem: "crawlseo",
      originRecordId: `brandscript-${site.id}`.slice(0, 120),
      originRevision: null as null,
      actor: { type: "model" as const, id: "brandscript-drafter" },
      status: "assumed" as const,
      recordedAt: now,
      observedAt: now,
      evidenceUri: null as null,
      ...(cleaned.provenanceNote ? { quote: cleaned.provenanceNote.slice(0, 2000) } : {}),
    },
    publicationUse: "internal_only" as const,
  };

  const parsed = businessKnowledgeFieldsSchema.safeParse({ brandscript: brandscriptFact });
  if (!parsed.success) {
    return {
      ...result,
      status: "invalid",
      issues: parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
      reason: "the drafted brandscript failed the strict business-knowledge schema",
    };
  }

  if (input.dryRun) {
    return { ...result, status: "dry_run", reason: "dry run; nothing was written" };
  }

  try {
    const written = await writeBusinessKnowledge(
      {
        workspaceId: project.workspaceId,
        projectId: site.projectId,
        documentId,
        expectedRevision: currentRevision,
        idempotencyKey: `brandscript-draft:${site.id}:${randomUUID()}`.slice(0, 240),
        reason: "Drafted brandscript from trusted business facts, crawl money pages and converting GSC queries; unverified AI proposal",
        changes: { brandscript: brandscriptFact } satisfies BusinessKnowledgeFields,
      },
      {
        credentialId: "internal-brandscript-drafter",
        servicePrincipalId: "brandscript-drafter",
        workspaceId: project.workspaceId,
        projectId: site.projectId,
        scopes: ["document:write"],
      }
    );
    return { ...result, status: "drafted", written: true, revision: written.revision };
  } catch (error) {
    return {
      ...result,
      status: "failed",
      reason: error instanceof Error ? error.message.slice(0, 400) : "the knowledge write failed",
    };
  }
}
