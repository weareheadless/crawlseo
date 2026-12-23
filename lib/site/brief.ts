import type { PrismaClient } from "@prisma/client";

import { knowledgeFactMeta, knowledgeFactValue } from "@/lib/projects/business-knowledge-facts";
import { readBusinessKnowledgeSplit, resolveSiteContext, type ContextDb } from "@/lib/site/context";

/**
 * The business context one analysis run is allowed to reason from.
 *
 * This exists because the research synthesizer was given topics, goals, audience
 * and market but not the business facts, so a priced run could only produce
 * findings that fit any site in the market. Callers now hand the prompt one
 * object instead of assembling a subset each time.
 *
 * `facts` are trusted: accepted facts and the owner's own input. Working-revision
 * AI observations and research proposals are kept in `unconfirmedFacts` so the
 * prompt sees them labelled, never as a business fact. Only facts whose
 * publication policy allows internal use are included; a fact the owner
 * prohibited is counted in `withheldFields`, never silently dropped.
 */

export type SiteBriefFact = {
  field: string;
  value: string;
  /** Provenance status: owner_confirmed, assumed, advised, … */
  status: string;
  /** Provenance kind: owner_input, ai_observation, research_observation, … */
  kind: string;
  sourceUrl: string | null;
};

export type SiteBrief = {
  siteId: string;
  projectId: string | null;
  domain: string;
  language: string;
  country: string | null;
  market: string | null;
  audienceMarket: string | null;
  audienceCountry: string | null;
  audience: string | null;
  topics: string[];
  goals: string[];
  /** Trusted facts: accepted revision or the owner's own input. */
  facts: SiteBriefFact[];
  /** AI observations and research proposals: do not state as fact. */
  unconfirmedFacts: SiteBriefFact[];
  /** Fields present on the document but excluded by publication policy. */
  withheldFields: string[];
};

type BriefDb = ContextDb & Pick<PrismaClient, "researchPolicy" | "businessKnowledgeRevision">;

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim())) : [];
}

function factFromEntry(field: string, value: unknown): SiteBriefFact | null {
  const values = knowledgeFactValue(value);
  if (values.length === 0) return null;
  const meta = knowledgeFactMeta(value);
  return {
    field,
    value: values.join("; "),
    status: meta.provenanceStatus,
    kind: meta.provenanceKind,
    sourceUrl: meta.sourceUrl,
  };
}

function collectFacts(
  fields: Record<string, unknown>,
  into: SiteBriefFact[],
  withheldFields: Set<string>
): void {
  for (const [field, value] of Object.entries(fields)) {
    if (knowledgeFactMeta(value).publicationUse === "prohibited") {
      withheldFields.add(field);
      continue;
    }
    const fact = factFromEntry(field, value);
    if (fact) into.push(fact);
  }
}

export async function buildSiteBrief(db: BriefDb, siteId: string): Promise<SiteBrief> {
  const context = await resolveSiteContext(db, siteId);
  const [profile, policy, knowledge] = await Promise.all([
    db.siteProfile.findUnique({ where: { siteId }, select: { audience: true, topics: true } }),
    db.researchPolicy.findUnique({ where: { siteId }, select: { goals: true } }),
    readBusinessKnowledgeSplit(db, context.projectId),
  ]);

  const facts: SiteBriefFact[] = [];
  const unconfirmedFacts: SiteBriefFact[] = [];
  const withheldFields = new Set<string>();
  if (knowledge) {
    collectFacts(knowledge.trustedFields, facts, withheldFields);
    collectFacts(knowledge.unconfirmedFields, unconfirmedFacts, withheldFields);
  }

  return {
    siteId: context.siteId,
    projectId: context.projectId,
    domain: context.domain,
    language: context.language,
    country: context.country,
    market: context.market,
    audienceMarket: context.audienceMarket,
    audienceCountry: context.audienceCountry,
    audience: typeof profile?.audience === "string" && profile.audience.trim() ? profile.audience : null,
    topics: strings(profile?.topics),
    goals: strings(policy?.goals),
    facts,
    unconfirmedFacts,
    withheldFields: [...withheldFields],
  };
}
