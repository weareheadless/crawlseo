import { createHash } from "node:crypto";

import { chatJson } from "@/lib/ai/chat";
import { contentWriterConfig } from "@/lib/ai-seo/writer";
import type { MarketScopeConfig } from "@/lib/site/market-scope";
import type { UnfiledCompetitorQuery } from "@/lib/research/opportunity-evidence";
import type { TopicCluster, TopicMap } from "@/lib/research/topic-map";
import type {
  Proposal,
  ProposalConfidence,
  ProposalEffort,
  ProposalKind,
  ProposalLane,
} from "@/lib/research/opportunity-generation";

/**
 * Phase 3 drafting.
 *
 * The board's proposals are drafted from the reviewed topic map and the
 * evidence the map cites. Code supplies facts and validates the answer; it does
 * not carry a playbook of pages, copy, offers or geography for a tenant. That is
 * what makes the same path work for a different business: the model reads the
 * cluster, its market scope and its evidence, and decides whether there is a
 * proposal, what it targets and how confident it is.
 */

export type DraftEvidence = {
  id: string;
  kind: string;
  /** Crawl defect label, when the row is a crawl observation. */
  issue?: string | null;
  /** How many pages share the defect; one delivery closes them together. */
  pages?: number | null;
  /** Readable text for a business fact. */
  text?: string | null;
  query: string | null;
  position: number | null;
  impressions: number | null;
  volume: number | null;
  url: string | null;
  /**
   * The domain that holds a sampled SERP position, when the row is a
   * `competitor_rank`. Null on every other kind.
   */
  domain?: string | null;
  /**
   * The position *the domain above* holds, for a `competitor_rank` row.
   *
   * Distinct from `position`, which is our own Search Console position. Keeping the
   * two apart is what stops a competitor's #3 being read as our own rank.
   */
  rank?: number | null;
};

export type DraftAeoQuestion = {
  id: string;
  question: string;
  cited: number;
  competitors: number;
};

export type DraftNews = {
  id: string;
  title: string;
  url: string;
  publishedAt: string | null;
  excerpt: string | null;
};

/**
 * A model-written statement from the weekly market research, kept apart from
 * the literal title/excerpt of each source. Its cited source ids are already
 * bound to supplied sources; `sources` resolves them for the timely draft.
 */
export type DraftMarketFinding = {
  findingId: string;
  statement: string;
  sourceIds: string[];
  sources: Array<{
    sourceId: string;
    url: string;
    title: string | null;
    publishedAt: string | null;
  }>;
};

export type DraftInput = {
  map: TopicMap;
  marketScope: MarketScopeConfig;
  evidenceByCluster: Map<string, DraftEvidence[]>;
  aeoQuestions: DraftAeoQuestion[];
  news: DraftNews[];
  /** Weekly market-research findings, separate from literal source quotes. */
  marketFindings?: DraftMarketFinding[];
  /** Evidence that describes the business itself, used as the "why" leg. */
  knowledgeEvidenceIds: string[];
  /** Every indexable path the site already has, so the model never proposes
   *  creating a page that exists. */
  existingPaths?: string[];
  /** Business facts the model may cite as the proposal's "why". */
  knowledgeFacts?: DraftEvidence[];
  /** Site-level crawl defects the model can turn into technical proposals. */
  technicalEvidence?: DraftEvidence[];
  /**
   * Queries a paid SERP sampled that no topic could claim, with who holds them.
   *
   * These are the queries the site has no page *and* no topic for, so nothing else in the
   * payload can carry them. Measured 2026-11-24 on atelier-harmonie: `tapisserie de siège`
   * had 12 competitor rows naming `bucherie.com` at #1, no cluster, and no keyword-universe
   * row at all — real demand with a named incumbent that the model never saw.
   */
  unfiledCompetitors?: UnfiledCompetitorQuery[];
  now: Date;
};

export type DraftResult = {
  proposals: Proposal[];
  errors: string[];
  /** Proposals the model returned that could not be stored, and why. */
  rejected: Array<{ title: string; reason: string }>;
  /** Input the payload bound omitted, named so it is never invisible. */
  truncations: string[];
  /** The model's own note on the batch, including why it proposed nothing. */
  summary: string | null;
  model: string | null;
  /** Which page owns each multi-page cluster, and what the other pages are for. */
  pageDecisions: PageDecision[];
  /** Clusters whose candidate set never produced a valid decision. */
  undecided: string[];
};

export type PageIntent = "same" | "adjacent" | "different";
export type PageIntervention = "none" | "retitle" | "rewrite" | "merge" | "redirect" | "link";

export type PageDisposition = {
  url: string;
  /** What this page is for, in the model's words. */
  job: string;
  /** Its intent relative to the owner's query set. */
  intent: PageIntent;
  /** What should happen to it; `none` is valid only for a different job. */
  intervention: PageIntervention;
};

export type PageDecision = {
  topicSlug: string;
  owner: string;
  pages: PageDisposition[];
};

const PAGE_INTENTS: PageIntent[] = ["same", "adjacent", "different"];
const PAGE_INTERVENTIONS: PageIntervention[] = ["none", "retitle", "rewrite", "merge", "redirect", "link"];

function pathKey(value: string): string {
  try {
    return new URL(value, "https://example.invalid").pathname.replace(/\/+$/, "") || "/";
  } catch {
    return value.replace(/\/+$/, "") || "/";
  }
}

/** Product rule: a story older than this is not timely. */
export const TIMELY_WINDOW_DAYS = 21;
// Smaller batches and a larger completion budget: the drafting model is a
// reasoning model, and a long batch spent its budget before emitting JSON.
const CLUSTER_BATCH = 4;
/** A per-call output bound. Exceeding it is reported, never silent. */
const MAX_PROPOSALS_PER_BATCH = 6;

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

/**
 * Identity is the asset, not the wording. A proposal that updates /lampes and a
 * proposal that rewrites it are the same board row; the model may change the
 * title and action on every run without growing the board.
 */
export function proposalIdentity(
  proposal: Pick<Proposal, "lane" | "target" | "topicSlug" | "kind"> & { title?: string | null }
): string {
  // A page that already exists is identified by its URL. A page that does not
  // exist yet is identified by the topic and the kind of asset, because the
  // model invents its URL: the same article on two runs must not become two
  // rows just because the slug moved.
  const asset =
    proposal.target.newAsset && proposal.topicSlug
      ? `new:${proposal.topicSlug}:${proposal.kind}`
      : proposal.target.url
        ? proposal.target.url.replace(/\/+$/, "").toLowerCase()
        : proposal.topicSlug
          ? `topic:${proposal.topicSlug}`
          // A proposal with neither a page nor a topic is an unfiled-query proposal, and
          // two of those are not one row. Falling back to the constant "site" made every
          // one of them collide on a single dedup key, so the second replaced the first.
          // The title is what distinguishes them, and it is stable enough to identify the
          // same job across two runs.
          : `unfiled:${proposal.kind}:${hash(String(proposal.title ?? "").trim().toLowerCase())}`;
  return `phase3:${proposal.lane}:${hash(asset)}`;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Accept the words a model actually uses for the same ordinal. Rejecting a
 * proposal because it said "moyen" instead of "medium" is a vocabulary test,
 * not an editorial one.
 */
const EFFORT_WORDS: Record<string, ProposalEffort> = {
  small: "small", s: "small", low: "small", petit: "small", petite: "small", faible: "small", quick: "small", light: "small",
  medium: "medium", m: "medium", moderate: "medium", moyen: "medium", moyenne: "medium", normal: "medium",
  large: "large", l: "large", big: "large", grand: "large", grande: "large", eleve: "large", "élevé": "large", heavy: "large",
  unknown: "unknown", "?": "unknown",
};

const CONFIDENCE_WORDS: Record<string, ProposalConfidence> = {
  high: "high", haute: "high", fort: "high", forte: "high", strong: "high",
  medium: "medium", moyenne: "medium", moyen: "medium", moderate: "medium",
  low: "low", basse: "low", faible: "low", weak: "low",
};

function normalizeEffort(value: string | null): ProposalEffort | null {
  if (!value) return null;
  return EFFORT_WORDS[value.trim().toLowerCase()] ?? null;
}

function normalizeConfidence(value: string | null): ProposalConfidence | null {
  if (!value) return null;
  return CONFIDENCE_WORDS[value.trim().toLowerCase()] ?? null;
}

function bool(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return null;
}

const LANES: ProposalLane[] = ["timely", "content_business", "aeo_geo", "technical"];
const KINDS: ProposalKind[] = ["article", "update", "cluster_hub", "business", "aeo", "technical"];
const EFFORTS: ProposalEffort[] = ["small", "medium", "large", "unknown"];

function clusterPayload(cluster: TopicCluster, evidence: DraftEvidence[]) {
  return {
    slug: cluster.slug,
    name: cluster.name,
    intent: cluster.intent,
    relevance: cluster.relevance,
    // Coverage is a page match; visibility is whether the site earns anything.
    // A "strong" page with no impressions is unproven, not finished.
    coverage: cluster.coverage,
    visibility: cluster.visibility,
    marketScope: cluster.marketScope,
    demand: cluster.metrics,
    contextOnly: cluster.contextOnly,
    reviewFlags: cluster.reviewFlags,
    gaps: cluster.gaps,
    outOfMarket: cluster.excludedQueries,
    /**
     * CMP-003: who actually holds each query in this cluster, from sampled SERPs.
     *
     * Without this the model can only describe our own position ("we sit at 27") and
     * calls that a competitive gap. Measured 2026-11-24: 0 of 45 live content-gap rows
     * named a competitor domain, because the payload carried no competitor field at all.
     *
     * `aboveUs` is the sampled domains placed better than our own recorded position for
     * that query, lowest first, each with the evidence id that proves it. When we have
     * no recorded position the best-placed sampled domains are listed instead — "we do
     * not rank" is a different claim from "we rank below these".
     */
    competitors: competitorSummary(cluster, evidence),
    queries: cluster.queries.map((query) => ({
      query: query.query,
      impressions: query.impressions,
      position: query.position == null ? null : Number(query.position.toFixed(1)),
      volume: query.volume,
      // Whether this site has ever been measured for the query. `impressions: 0`
      // alone cannot say that, and a proposal that reads it as "we rank and earn
      // nothing" is describing a site state that was never observed.
      measured: query.measured !== false,
    })),
    pages: cluster.pages.map((page) => ({
      url: page.url,
      type: page.type,
      crawlWords: page.wordCount,
      title: page.title,
    })),
    candidatePages: (cluster.candidatePages ?? []).map((page) => ({
      url: page.url,
      isOwner: page.isOwner,
      type: page.type,
      crawlWords: page.wordCount,
      wordsMeasured: page.contentMeasured,
      title: page.title,
      h1: page.h1,
      matchedBy: page.reason,
      // First-party rows for this cluster's queries, per URL. Two pages with
      // rows here are the two pages Google is choosing between.
      queries: page.queries,
      impressions: page.impressions,
      position: page.position == null ? null : Number(page.position.toFixed(1)),
      examples: page.topQueries.map((row) => ({
        query: row.query,
        impressions: row.impressions,
        position: row.position == null ? null : Number(row.position.toFixed(1)),
      })),
    })),
    candidatePagesDropped: cluster.candidatePagesDropped,
    evidence,
  };
}

function businessPayload(input: DraftInput) {
  return {
    domain: input.map.domain,
    business: input.map.business,
    locale: input.map.locale,
    marketScope: input.marketScope,
    today: input.now.toISOString().slice(0, 10),
  };
}

const SYSTEM = [
  "You are an SEO strategist drafting a proposal board for one business.",
  "Write in the business's language, given in locale.language. Do not mix languages in one board.",
  "You receive the business, its market scope, its topic clusters with measured Search Console demand, the pages that cover each topic, who holds each query in sampled search results, and the evidence rows the map cites.",
  "Decide for each cluster whether there is work worth proposing. It is correct to propose nothing for a cluster: say why in the batch summary.",
  "Coverage is a page match, not visibility. A cluster with strong coverage but no impressions is unproven: the page exists but earns nothing, so it can still be worth proposing. Use the visibility field, not coverage alone, to decide a topic is finished.",
  "Each cluster lists candidatePages: every page that names the same market and need, not only the assigned owner. A candidate with zero impressions is still a candidate, and a page can be listed because it earned rows for one of the cluster's queries.",
  "crawlWords is the text the crawl could extract. A page rendered by a script can read a few hundred words while showing far more to a visitor, so treat crawlWords as a floor and do not describe a page as thin from that number alone.",
  "wordsMeasured false means the crawl could not read this page's rendered body at all: its crawlWords is a floor, not a length. Do not call such a page thin, and do not size the work from its word count.",
  "When a cluster has more than one candidate page, decide the page question before drafting. Return one pageDecisions entry for that cluster: topicSlug, owner (one candidate URL), and one disposition per candidate: url, job (what that page is for), intent (same, adjacent or different relative to the owner's query set) and intervention (none, retitle, rewrite, merge, redirect or link).",
  "A page with intent same and intervention none is not a decision: two pages cannot both own one query set and both stay as they are. Mark a page different only when its job genuinely differs from the owner's.",
  "The owner must be one of the cluster's candidatePages, and every candidate URL must appear exactly once in the decision. Pages marked different may be left alone with intervention none.",
  "Draft from the decision. A proposal to rewrite, retitle or consolidate a page must follow that page's disposition, and no proposal may restate another candidate's job on a second URL. When a cluster has a single candidate, omit its decision.",
  "A cluster's competitors field states who holds its queries. Each query gives ourPosition, nearestAbove (the domain one or a few places above us, with how many places) and leader (the domain at the top). Act on nearestAbove, not the leader: taking one place from the domain just above us is a rewrite, while beating a leader 40 places up is a different project. Say which domain the work is aimed at and cite that competitor's evidence id. When competitors is empty but gives a reason, the SERP was not sampled: do not claim a competitor's absence, and do not invent one.",
  "When ourPosition is null we do not rank for the query at all. That is the largest gap there is: say so plainly and name the sampled domains that hold it, rather than treating a missing position as position zero.",
  "Every query carries measured. measured: false means this site has never had a Search Console row for it, so its demand is provider volume only: zero impressions is the absence of a measurement, not evidence that the site ranks and earns nothing. Do not write 'zero impressions' or 'null position' as a finding for those queries. Write what the volume says and that the site is unmeasured, and if the site is new or unranked say the work is to establish the page rather than to recover it. When demand.measuredQueries is 0 for a cluster, the whole cluster is unmeasured.",
  "unfiledCompetitors lists queries a sampled SERP found and no topic could claim, with who holds each one. They are demand the site has no page and no cluster for. Treat them as real opportunities: propose against them when the market scope fits the business, name the sampled domain holding the query and cite its evidenceId, and set topicSlug to null because they belong to no topic. Do not invent a topic for them and do not fold them into an unrelated cluster. If the business genuinely does not serve the query, say nothing about it rather than proposing it.",
  "Our own position and a competitor's position are different numbers. Never present a competitor's rank as ours, and never describe a query as a gap without saying who is ahead of us or that nobody was sampled.",
  "The owner is one person. Propose at most two items for a cluster, and only when they are genuinely different jobs (for example a page fix and a new asset). Do not split one job across several rows.",
  "Use only the supplied facts, page URLs and evidence ids. Never invent a metric, a page, a query or an evidence id.",
  "Respect the market scope. A local offer is limited to the business location and service area; a national or international offer is not. Queries listed under outOfMarket are already excluded: never build a proposal on them.",
  "Do not assume a product range exists or does not exist. If demand names a format or service the supplied pages do not cover, the proposal is a decision for the owner, not an assumption.",
  "A low-demand cluster can still deserve a small test when it is business-relevant. Say so and set confidence accordingly.",
  "Do not drop the business's core offer because measured demand is zero. If the cluster is a service the business sells, propose a small page or section and set confidence low; say that the case rests on the offer, not on volume.",
  "A cluster's contextOnly count is demand that names its place or brand but not its need. Do not build a proposal on it; it is evidence of a missing need term or a separate audience.",
  "Set confidence from the strength of the cited evidence: high only when first-party search data supports the action directly, medium when the data is directional, low for a test or an owner decision. Give a confidenceReason that describes the evidence in plain words for the owner; do not paste evidence ids into it.",
  "Target an existing page URL from the supplied pages when the work updates a page. Use newAsset true and a path only when a new page is genuinely required.",
  "The site's existing paths are listed in existingPaths. Never propose creating a page whose path already exists: propose an update to that page instead.",
  "Return exactly one JSON object: { summary: string, pageDecisions: [{ topicSlug, owner, pages: [{ url, job, intent, intervention }] }], proposals: [{ lane, kind, title, summary, whyNow, topicSlug, target: { url, newAsset, section }, action, expectedOutcome, effort, confidence, confidenceReason, evidenceIds: string[], expiresAt, valuedOffer: { perConversion, currency, conversionRate, basisNote, confidence, limitations } | null }] }.",
  "Value: when the target page or the business facts state what this business charges, estimate what ONE CONVERTED VISITOR to this target is worth and return it as valuedOffer: { perConversion, currency (ISO 4217), conversionRate (share of visitors who convert, above 0 and at most 1), basisNote (the exact evidence you reasoned from), confidence (medium or low, never high), limitations (what the estimate leaves out) }. Reason only from arithmetic the packet supports: a published price or fee plus a stated, or plainly inferable, conversion rate. A price with no rate is not an estimate — omit valuedOffer instead. Never assume every visitor buys: a rate of 1 is not a rate. Never state a commission, margin or close rate the packet does not give. Omit valuedOffer entirely when nothing in the packet prices a visitor; that is the correct answer for most pages and costs nothing.",
  "lane is one of timely, content_business, aeo_geo. kind is article, update, cluster_hub, business or aeo. effort is small, medium, large or unknown. confidence is high, medium or low.",
  "kind business is an owner decision about the offer with no page to build. When the work creates a page, use article for a new content page and cluster_hub for a hub or category page.",
  "Use lane aeo_geo when the proposal rests on measured AI Overview observations and the work is answer blocks on a page that already exists.",
  "A technical finding is a crawl defect with its evidence id, a sample URL and how many pages share it. A defect on many pages is one delivery, not many. If it is worth proposing, use lane technical, kind technical, target the affected URL, cite its evidence id, and describe the fix; do not invent a defect that is not in the findings.",
  "Cite a business fact from businessFacts as evidence when the proposal rests on what the business actually offers; do not cite one that does not apply. Every proposal needs at least one evidenceId from the supplied evidence for its cluster. Keep titles under 120 characters, summaries under 300, actions under 600, confidenceReason under 200.",
].join("\n");

function parsePageDecisions(
  parsed: unknown,
  batchClusters: TopicCluster[]
): {
  decisions: PageDecision[];
  errors: string[];
  decided: Set<string>;
} {
  const record = asRecord(parsed);
  const rawRows = Array.isArray(record.pageDecisions)
    ? record.pageDecisions
    : Array.isArray(record.pageDecision)
      ? record.pageDecision
      : [];
  const bySlug = new Map<string, Record<string, unknown>>();
  for (const raw of rawRows) {
    const row = asRecord(raw);
    const slug = text(row.topicSlug);
    if (slug) bySlug.set(slug, row);
  }
  const decisions: PageDecision[] = [];
  const errors: string[] = [];
  const decided = new Set<string>();
  for (const cluster of batchClusters) {
    const candidates = cluster.candidatePages ?? [];
    if (candidates.length < 2) continue;
    const row = bySlug.get(cluster.slug);
    if (!row) {
      errors.push(`"${cluster.slug}": no page decision for ${candidates.length} candidate pages`);
      continue;
    }
    const candidatesByPath = new Map(candidates.map((page) => [pathKey(page.url), page]));
    // A model copying a long URL can truncate its tail. Resolving to the single
    // candidate the given path is a prefix of is transport, not judgement;
    // an ambiguous or unrelated URL is still rejected.
    const resolveCandidate = (value: string) => {
      const key = pathKey(value);
      const exact = candidatesByPath.get(key);
      if (exact) return exact;
      const prefixed = candidates.filter((page) => {
        const candidate = pathKey(page.url);
        return candidate.startsWith(key) || key.startsWith(candidate);
      });
      return prefixed.length === 1 ? prefixed[0] : null;
    };
    const ownerUrl = text(row.owner);
    if (!ownerUrl || !resolveCandidate(ownerUrl)) {
      errors.push(`"${cluster.slug}": owner is not one of the candidate pages`);
      continue;
    }
    const rawPages = Array.isArray(row.pages) ? row.pages : [];
    const dispositions: PageDisposition[] = [];
    const seen = new Set<string>();
    let invalid: string | null = null;
    for (const rawPage of rawPages) {
      const page = asRecord(rawPage);
      const url = text(page.url);
      if (!url) {
        invalid = "a disposition has no URL";
        break;
      }
      const candidate = resolveCandidate(url);
      if (!candidate) {
        // An unrelated URL is dropped rather than failing the whole decision;
        // coverage below still rejects a set that skipped a candidate.
        continue;
      }
      const key = pathKey(candidate.url);
      if (seen.has(key)) {
        invalid = `${candidate.url} appears twice`;
        break;
      }
      seen.add(key);
      const job = text(page.job);
      const intent = text(page.intent) as PageIntent | null;
      const intervention = text(page.intervention) as PageIntervention | null;
      if (!job) {
        invalid = `${url} has no stated job`;
        break;
      }
      if (!intent || !PAGE_INTENTS.includes(intent)) {
        invalid = `${url} has an invalid intent`;
        break;
      }
      if (!intervention || !PAGE_INTERVENTIONS.includes(intervention)) {
        invalid = `${url} has an invalid intervention`;
        break;
      }
      // Two pages cannot both own the same query set and both stay as they
      // are. The owner itself may need no change: that is a finished page, not
      // an unresolved decision.
      const isOwner = key === pathKey(resolveCandidate(ownerUrl)!.url);
      if (!isOwner && intent === "same" && intervention === "none") {
        invalid = `${url} is the same intent as the owner but has no intervention`;
        break;
      }
      dispositions.push({ url: candidate.url, job: job.slice(0, 200), intent, intervention });
    }
    if (invalid) {
      errors.push(`"${cluster.slug}": ${invalid}`);
      continue;
    }
    const missing = candidates.filter((page) => !seen.has(pathKey(page.url)));
    if (missing.length > 0) {
      errors.push(
        `"${cluster.slug}": no disposition for ${missing.map((page) => page.url).join(", ")}`
      );
      continue;
    }
    decisions.push({ topicSlug: cluster.slug, owner: resolveCandidate(ownerUrl)!.url, pages: dispositions });
    decided.add(cluster.slug);
  }
  return { decisions, errors, decided };
}
/**
 * The prompt for the call that carries only the queries no topic could claim.
 *
 * A separate prompt, not the cluster one: the cluster prompt asks "is there work in this
 * topic", and here there is no topic — there is a list of queries the site has no page
 * for and somebody else holds. Reusing the cluster prompt made the model answer the
 * question it was asked for the clusters and skip these entirely, which is exactly what
 * happened when they rode along in the batch.
 */
const UNFILED_SYSTEM = [
  "You are an SEO strategist deciding whether a small set of measured queries deserves a proposal.",
  "Write in the business's language, given in locale.language.",
  "There are NO topic clusters in this payload. clusters is empty by design. Every query you are being asked about is in unfiledCompetitors.",
  "unfiledCompetitors are queries a paid SERP sample found, where the site has no page and the topic map could not place them. Each one gives ourPosition and the sampled domains holding it, with their positions and evidence ids.",
  "Decide for each query whether it is a real opportunity for THIS business. Propose for the ones that are, and say nothing about the ones that are not. Returning nothing is a correct answer when none of them fits.",
  "When ourPosition is null the site does not rank for that query at all. That is the largest kind of gap: say so plainly and name the domain holding it. Never present a competitor's position as ours.",
  "Aim at the domain just above us when we rank, and at the best-placed sampled domain when we do not. Cite the evidence id of the domain you name.",
  "Set topicSlug to null for every proposal: these queries belong to no topic and inventing a cluster id for one is not allowed.",
  "Propose at most one item per query. Prefer an existing page when existingPaths shows one that could answer the query; otherwise newAsset true.",
  "Respect the market scope. A query outside the business location and service area is not proposed, and neither is one whose product or service the business does not offer.",
  "Cite at least one evidenceId from that query's competitors. Never invent a metric, a page, a query or an evidence id.",
  "Return exactly one JSON object: { summary: string, proposals: [{ lane, kind, title, summary, whyNow, topicSlug, target: { url, newAsset, section }, action, expectedOutcome, effort, confidence, confidenceReason, evidenceIds: string[], expiresAt, valuedOffer: { perConversion, currency, conversionRate, basisNote, confidence, limitations } | null }] }.",
  "Value: when the target page or the business facts state what this business charges, estimate what ONE CONVERTED VISITOR to this target is worth and return it as valuedOffer: { perConversion, currency (ISO 4217), conversionRate (share of visitors who convert, above 0 and at most 1), basisNote (the exact evidence you reasoned from), confidence (medium or low, never high), limitations (what the estimate leaves out) }. Reason only from arithmetic the packet supports: a published price or fee plus a stated, or plainly inferable, conversion rate. A price with no rate is not an estimate — omit valuedOffer instead. Never assume every visitor buys: a rate of 1 is not a rate. Never state a commission, margin or close rate the packet does not give. Omit valuedOffer entirely when nothing in the packet prices a visitor; that is the correct answer for most pages and costs nothing.",
  "lane is one of timely, content_business, aeo_geo. kind is article, update, cluster_hub, business or aeo. effort is small, medium, large or unknown. confidence is high, medium or low.",
].join("\n");

function competitorSummary(cluster: TopicCluster, evidence: DraftEvidence[]) {
  const byQuery = new Map<string, Map<string, { domain: string; position: number; evidenceId: string }>>();
  for (const row of evidence) {
    if (row.kind !== "competitor_rank") continue;
    if (!row.query || !row.domain || row.rank == null) continue;
    // One line per domain per query: a monthly sample writes the same domain again, and
    // three copies of one competitor is not three competitors.
    const held = byQuery.get(row.query) ?? new Map();
    const existing = held.get(row.domain);
    if (!existing || row.rank < existing.position) {
      held.set(row.domain, { domain: row.domain, position: row.rank, evidenceId: row.id });
    }
    byQuery.set(row.query, held);
  }

  const ourPosition = new Map(cluster.queries.map((query) => [query.query, query.position ?? null]));
  const entries = [...byQuery.entries()].map(([query, rows]) => {
    const ours = ourPosition.get(query) ?? null;
    const sorted = [...rows.values()].sort((a, b) => a.position - b.position);
    // "Above us" means a better (lower) number than our own recorded position. With no
    // recorded position, "we do not rank" and every sampled domain is ahead by definition.
    const aboveUs = ours == null ? sorted : sorted.filter((row) => row.position < ours);
    const nearestAbove = aboveUs.length > 0 ? aboveUs[aboveUs.length - 1] : null;
    return {
      query,
      ourPosition: ours == null ? null : Number(ours.toFixed(1)),
      // How far the nearest competitor above us is, which is what decides whether this
      // is a rewrite or a different project.
      nearestAbove: nearestAbove
        ? { domain: nearestAbove.domain, position: nearestAbove.position, places: ours == null ? null : Number((ours - nearestAbove.position).toFixed(1)) }
        : null,
      leader: sorted[0] ?? null,
      aboveUs: (ours == null ? sorted.slice(0, 3) : aboveUs.slice(-3).reverse()).map((row) => ({
        domain: row.domain,
        position: row.position,
        evidenceId: row.evidenceId,
      })),
    };
  });

  /**
   * Ordered the same way the evidence selector orders them: a query we do not rank for
   * first, then the nearest fight. Sorting by impressions here would reintroduce the bug
   * the selector just fixed, because a gap earns no impressions.
   */
  const ordered = entries.sort((a, b) => {
    const bucket = (row: typeof a) =>
      row.ourPosition == null ? 0 : row.nearestAbove?.places != null ? 1 : 2;
    const ba = bucket(a);
    const bb = bucket(b);
    if (ba !== bb) return ba - bb;
    if (ba === 1) return (a.nearestAbove?.places ?? 0) - (b.nearestAbove?.places ?? 0);
    return a.query.localeCompare(b.query);
  });

  const total = ordered.reduce((sum, entry) => sum + entry.aboveUs.length, 0);
  return {
    /** Queries in this cluster where a sampled domain placed above us. */
    aboveUsCount: total,
    queries: ordered.filter((entry) => entry.aboveUs.length > 0).slice(0, 6),
    /** Stated when sampled SERPs exist but none placed a domain above us. */
    ...(total === 0
      ? {
          reason:
            byQuery.size === 0
              ? "No competitor SERP has been sampled for this cluster, so who holds these queries is unknown — not empty."
              : "Every sampled query has us at or above the best sampled competitor.",
        }
      : {}),
  };
}

/**
 * Exposed for the test that pins the payload shape. Not part of the public contract of the
 * drafting call; `clusterPayload` is the only production caller.
 */
export const competitorSummaryForTest = competitorSummary;

function parseProposals(
  parsed: unknown,
  input: DraftInput,
  allowedEvidence: Map<string, DraftEvidence>,
  batchClusters: TopicCluster[],
  /**
   * Both halves of this merge added an argument and the function needs both:
   * rcl's page decision (which page owns a cluster, mandatory unless relaxed) and
   * main's unfiled-evidence set (which cited ids came from no cluster's packet).
   */
  unfiledEvidenceIds: Set<string> = new Set(),
  options: { requireDecisions?: boolean } = {}
): {
  proposals: Proposal[];
  rejected: Array<{ title: string; reason: string }>;
  truncations: string[];
  payloadError: string | null;
  proposalSources: Array<{ proposal: Proposal; sourceUrl: string | null }>;
  decisions: PageDecision[];
  decisionErrors: string[];
  undecided: string[];
} {
  const requireDecisions = options.requireDecisions ?? true;
  const decisionParse = parsePageDecisions(parsed, requireDecisions ? batchClusters : []);
  const decisionBySlug = new Map(decisionParse.decisions.map((decision) => [decision.topicSlug, decision]));
  const undecided = requireDecisions
    ? batchClusters
        .filter((cluster) => (cluster.candidatePages ?? []).length > 1 && !decisionParse.decided.has(cluster.slug))
        .map((cluster) => cluster.slug)
    : [];
  const record = asRecord(parsed);
  // Accept a list or a single object: a model that returns one proposal often
  // uses the singular key, and losing the proposal over a key name is not a
  // judgement the owner should pay for.
  const hasProposalPayload = Array.isArray(record.proposals) ||
    Array.isArray(record.proposal) ||
    (record.proposal !== null && typeof record.proposal === "object");
  const rawRows = Array.isArray(record.proposals)
    ? record.proposals
    : Array.isArray(record.proposal)
      ? record.proposal
      : record.proposal && typeof record.proposal === "object"
        ? [record.proposal]
        : [];
  const rows = rawRows.slice(0, MAX_PROPOSALS_PER_BATCH);
  const payloadError = hasProposalPayload ? null : "model response is missing a valid proposals payload";
  const truncations: string[] = [];
  if (rawRows.length > MAX_PROPOSALS_PER_BATCH) {
    truncations.push(`${rawRows.length - MAX_PROPOSALS_PER_BATCH} proposals from one batch were not stored`);
  }
  const slugs = new Set(batchClusters.map((cluster) => cluster.slug));
  const proposals: Proposal[] = [];
  const proposalSources: Array<{ proposal: Proposal; sourceUrl: string | null }> = [];
  const rejected: Array<{ title: string; reason: string }> = [];
  const reject = (title: string | null, reason: string) => {
    rejected.push({ title: title?.slice(0, 120) ?? "untitled", reason });
  };
  const currentNewsUrls = new Set(input.news.filter((item) => {
    if (!item.publishedAt) return false;
    const publishedAt = Date.parse(item.publishedAt);
    const age = input.now.getTime() - publishedAt;
    return Number.isFinite(publishedAt) && age >= 0 && age <= TIMELY_WINDOW_DAYS * 86_400_000;
  }).map((item) => item.url));
  for (const raw of rows) {
    const row = asRecord(raw);
    const lane = text(row.lane) as ProposalLane | null;
    const kind = text(row.kind) as ProposalKind | null;
    const effort = normalizeEffort(text(row.effort)) ?? "unknown";
    const confidence = normalizeConfidence(text(row.confidence));
    const title = text(row.title);
    const summary = text(row.summary);
    const action = text(row.action);
    const expectedOutcome = text(row.expectedOutcome);
    const topicSlug = text(row.topicSlug);
    const target = asRecord(row.target);
    // Evidence ids identify stored evidence records. A URL is a source, not an
    // evidence id; it is kept in `sources` and never used as a reference.
    const rawEvidenceIds = row.evidenceIds;
    const evidenceIds = Array.isArray(rawEvidenceIds)
      ? rawEvidenceIds.filter((id): id is string => typeof id === "string")
      : [];
    if (!lane || !LANES.includes(lane)) { reject(title, "invalid lane"); continue; }
    if (!kind || !KINDS.includes(kind)) { reject(title, "invalid kind"); continue; }
    if (!EFFORTS.includes(effort)) { reject(title, "invalid effort"); continue; }
    if (!title || !summary || !action || !expectedOutcome) { reject(title, "missing required field"); continue; }
    if (!Array.isArray(rawEvidenceIds) || evidenceIds.length !== rawEvidenceIds.length ||
        evidenceIds.some((id) => id.includes("://") || !allowedEvidence.has(id))) {
      reject(title, "one or more evidence ids are invalid or were not supplied in this batch");
      continue;
    }
    const technical = lane === "technical";
    const fromUnfiledQuery =
      topicSlug == null &&
      evidenceIds.some((id) => unfiledEvidenceIds.has(id) && allowedEvidence.has(id));
    if (technical && topicSlug && !slugs.has(topicSlug)) { reject(title, "unknown topic"); continue; }
    if (!technical && !fromUnfiledQuery && (!topicSlug || !slugs.has(topicSlug))) { reject(title, "unknown topic"); continue; }
    const decision = topicSlug ? decisionBySlug.get(topicSlug) ?? null : null;
    /**
     * The value the model put on a converted visitor to this target.
     *
     * Read, not invented here: the drafting call sees the target page's text and the
     * business facts, so a price on the page is evidence it can reason from. Anything
     * that does not look like a usable estimate is dropped rather than defaulted — a bad
     * figure silently becoming `unknown` is correct, and a bad figure with a default rate
     * is a number nobody can defend.
     */
    const valuedOffer = (() => {
      const raw = asRecord(row.valuedOffer);
      const perConversion = Number(raw.perConversion);
      const conversionRate = Number(raw.conversionRate);
      const currency = text(raw.currency);
      const basisNote = text(raw.basisNote);
      const confidence = text(raw.confidence);
      if (!(perConversion > 0) || !(conversionRate > 0) || conversionRate > 1) return null;
      if (!currency || !/^[A-Z]{3}$/.test(currency) || !basisNote) return null;
      if (confidence !== "medium" && confidence !== "low") return null;
      const limitations = Array.isArray(raw.limitations)
        ? raw.limitations.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "").slice(0, 6)
        : [];
      if (limitations.length === 0) return null;
      return { perConversion, currency, conversionRate, basisNote: basisNote.slice(0, 600), confidence: confidence as "medium" | "low", limitations };
    })();
    if (topicSlug && undecided.includes(topicSlug)) {
      reject(title, "no valid page decision for this cluster; name the page that owns the query set first");
      continue;
    }
    /**
     * A content proposal normally belongs to a topic, and an unknown slug is how a model
     * invents one. But a proposal about an unfiled query has **no** topic by design, so a
     * null slug is correct here — and only here: it must still cite an unfiled query's
     * competitor row, or it is a proposal with nothing behind it.
     */
    const requestedUrl = text(target.url);
    const normalizedPath = requestedUrl
      ? (() => {
          try {
            return new URL(requestedUrl, "https://example.invalid").pathname.replace(/\/+$/, "") || "/";
          } catch {
            return requestedUrl;
          }
        })()
      : null;
    if (bool(target.newAsset) === true && normalizedPath) {
      const exists = (input.existingPaths ?? []).some((path) => path.replace(/\/+$/, "") === normalizedPath);
      if (exists) {
        reject(title, `target ${normalizedPath} already exists; this is an update, not a new page`);
        continue;
      }
    }
    const known = evidenceIds.filter((id) => allowedEvidence.has(id));
    if (known.length === 0) {
      reject(title, evidenceIds.length === 0 ? "no evidence ids" : "evidence ids not in the supplied catalogue");
      continue;
    }
    if (lane === "timely" && !currentNewsUrls.has(text(row.sourceUrl) ?? "")) {
      reject(title, "timely lane requires a supplied current news source");
      continue;
    }
    const url = text(target.url);
    const newAsset = bool(target.newAsset) ?? false;
    const confidenceReason = text(row.confidenceReason);
    // A page the decision marks as "leave it" cannot also be the proposal's
    // target: that is the rewrite-with-no-decision failure, caught by fact.
    if (!technical && !newAsset && url && decision) {
      const disposition = decision.pages.find((page) => pathKey(page.url) === pathKey(url));
      if (disposition && disposition.intervention === "none") {
        reject(title, `${url} is marked as no change in the page decision`);
        continue;
      }
    }
    // Expiry is a timely concept. A content proposal is not "expired" because
    // a date passed, so a stray date from the model is dropped.
    const expiresAt = lane === "timely" ? text(row.expiresAt) : null;
    const proposal: Proposal = {
      dedupKey: "",
      lane,
      kind,
      title: title.slice(0, 160),
      summary: summary.slice(0, 400),
      whyNow: text(row.whyNow)?.slice(0, 400) ?? null,
      // Only the evidence the model actually cited. A blanket business fact on
      // every proposal made the "why" leg identical everywhere.
      evidenceRefs: [...new Set(known)],
      target: { url, newAsset, section: text(target.section)?.slice(0, 120) ?? null },
      action: action.slice(0, 900),
      expectedOutcome: expectedOutcome.slice(0, 400),
      effort,
      confidence,
      confidenceReason: confidenceReason?.slice(0, 300) ?? null,
      expiresAt,
      topicSlug,
      sources: [],
      critique: null,
      pageDecision: decision,
      valuedOffer,
    };
    proposal.dedupKey = proposalIdentity(proposal);
    proposals.push(proposal);
    proposalSources.push({ proposal, sourceUrl: text(row.sourceUrl) });
  }
  return {
    proposals,
    rejected,
    truncations,
    payloadError,
    proposalSources,
    decisions: decisionParse.decisions,
    decisionErrors: decisionParse.errors,
    undecided,
  };
}

export async function draftClusterProposals(input: DraftInput): Promise<DraftResult> {
  const config = contentWriterConfig();
  if (!config) {
    return {
      proposals: [], errors: ["No model account is configured (host LLM chain or CONTENT_LLM_API_KEY)"], rejected: [],
      truncations: [], summary: null, model: null, pageDecisions: [], undecided: [],
    };
  }

  // A topic with no need word is a taxonomy defect, not an opportunity: the board lists
  // it under Taxonomy review instead.
  const eligible = input.map.clusters.filter(
    (cluster) =>
      !cluster.reviewFlags.includes("no-need-word") &&
      (cluster.queries.length > 0 || cluster.coverage !== "none")
  );
  // Eligibility is fixed by the topic-map review contract. Transport batching
  // preserves that order and never preselects a smaller monthly tranche.
  const clusters = eligible;
  /**
   * The competitor rows that belong to no topic. A proposal may legitimately have no
   * topicSlug only when it cites one of these, so the validator needs the set.
   */
  const unfiledEvidenceIds = new Set(
    (input.unfiledCompetitors ?? []).flatMap((row) => row.competitors.map((competitor) => competitor.evidenceId))
  );

  const proposals: Proposal[] = [];
  const errors: string[] = [];
  const rejected: Array<{ title: string; reason: string }> = [];
  const summaries: string[] = [];
  const truncations: string[] = [];
  const pageDecisions: PageDecision[] = [];
  const undecided: string[] = [];
  for (let index = 0; index < clusters.length; index += CLUSTER_BATCH) {
    const batch = clusters.slice(index, index + CLUSTER_BATCH);
    const batchEvidence = new Map<string, DraftEvidence>();
    for (const cluster of batch) {
      for (const row of input.evidenceByCluster.get(cluster.slug) ?? []) batchEvidence.set(row.id, row);
    }
    for (const question of input.aeoQuestions) {
      batchEvidence.set(question.id, {
        id: question.id, kind: "ai_visibility_observation", query: question.question,
        position: null, impressions: null, volume: null, url: null,
      });
    }
    for (const row of input.technicalEvidence ?? []) batchEvidence.set(row.id, row);
    for (const row of input.knowledgeFacts ?? []) batchEvidence.set(row.id, row);
    const payload = {
      ...businessPayload(input),
      aeoQuestions: input.aeoQuestions,
      businessFacts: (input.knowledgeFacts ?? []).map((row) => ({
        evidenceId: row.id,
        fact: row.text,
      })),
      existingPaths: input.existingPaths ?? [],
      technicalFindings: (input.technicalEvidence ?? []).map((row) => ({
        evidenceId: row.id,
        issue: row.issue ?? row.kind,
        url: row.url,
        pages: row.pages ?? 1,
      })),
      clusters: batch.map((cluster) =>
        clusterPayload(cluster, input.evidenceByCluster.get(cluster.slug) ?? [])
      ),
    };
    const runBatch = async (correction?: Record<string, unknown>) => {
      const parsed = await chatJson({
        config,
        system: SYSTEM,
        user: JSON.stringify(correction ? { ...payload, correction } : payload),
        temperature: 0.2,
        attempts: 2,
        timeoutMs: 240_000,
        jsonMode: false,
      });
      return { parsed, batch: parseProposals(parsed, input, batchEvidence, batch, unfiledEvidenceIds) };
    };
    try {
      let result = await runBatch();
      if (result.batch.payloadError) {
        errors.push(`clusters ${batch.map((cluster) => cluster.slug).join(", ")}: ${result.batch.payloadError}`);
        continue;
      }
      if (result.batch.undecided.length > 0 || result.batch.decisionErrors.length > 0) {
        const corrected = await runBatch({
          reason: "The page decision was incomplete or contradicted itself.",
          errors: result.batch.decisionErrors,
          instruction:
            "Return a valid page decision for every cluster with more than one candidate page: one owner that is a candidate URL, and one disposition per candidate. A page with the same intent as the owner needs a real intervention.",
        });
        if (corrected.batch.payloadError) {
          errors.push(`clusters ${batch.map((cluster) => cluster.slug).join(", ")}: corrected response ${corrected.batch.payloadError}`);
          continue;
        }
        result = corrected;
        if (result.batch.undecided.length > 0 || result.batch.decisionErrors.length > 0) {
          errors.push(`clusters ${batch.map((cluster) => cluster.slug).join(", ")}: corrected page decision remains invalid`);
        }
      }
      proposals.push(...result.batch.proposals);
      rejected.push(...result.batch.rejected);
      truncations.push(...result.batch.truncations);
      pageDecisions.push(...result.batch.decisions);
      undecided.push(...result.batch.undecided);
      for (const error of result.batch.decisionErrors) {
        rejected.push({ title: `${error}`, reason: "invalid page decision" });
      }
      const note = text(asRecord(result.parsed).summary);
      if (note) summaries.push(note.slice(0, 300));
    } catch (error) {
      errors.push(
        `clusters ${batch.map((cluster) => cluster.slug).join(", ")}: ${
          error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300)
        }`
      );
    }
  }
  /**
   * Queries no topic could claim get their own call.
   *
   * Riding along inside a four-cluster batch was not enough: measured 2026-11-24, the
   * model returned 14-18 proposals and none of them was for an unfiled query, because a
   * cluster payload is a large prompt about a *different* topic. Asked on their own, with
   * nothing else in the payload, the four queries are the whole question.
   *
   * This is one extra call only when there is something unfiled to ask about, and it can
   * legitimately return nothing: a query the business does not serve is not an
   * opportunity, and the prompt says so.
   */
  const unfiled = input.unfiledCompetitors ?? [];
  if (unfiled.length > 0) {
    const payload = {
      ...businessPayload(input),
      businessFacts: (input.knowledgeFacts ?? []).map((row) => ({ evidenceId: row.id, fact: row.text })),
      existingPaths: input.existingPaths ?? [],
      clusters: [],
      unfiledCompetitors: unfiled.map((row) => ({
        query: row.query,
        ourPosition: row.ourPosition == null ? null : Number(row.ourPosition.toFixed(1)),
        competitors: row.competitors.map((competitor) => ({
          domain: competitor.domain,
          position: competitor.position,
          evidenceId: competitor.evidenceId,
        })),
      })),
    };
    try {
      const parsed = await chatJson({
        config,
        system: UNFILED_SYSTEM,
        user: JSON.stringify(payload),
        temperature: 0.2,
        attempts: 2,
        timeoutMs: 180_000,
        jsonMode: false,
      });
      const unfiledEvidence = new Map<string, DraftEvidence>();
      for (const row of unfiled) {
        for (const competitor of row.competitors) unfiledEvidence.set(competitor.evidenceId, {
          id: competitor.evidenceId, kind: "competitor_rank", query: row.query,
          position: null, impressions: null, volume: null, url: null,
          domain: competitor.domain, rank: competitor.position,
        });
      }
      for (const row of input.knowledgeFacts ?? []) unfiledEvidence.set(row.id, row);
      const parsedBatch = parseProposals(parsed, input, unfiledEvidence, [], unfiledEvidenceIds);
      if (parsedBatch.payloadError) {
        errors.push(`unfiled queries: ${parsedBatch.payloadError}`);
        return {
          proposals, errors, rejected, truncations, summary: summaries.join(" ") || null,
          model: config.model, pageDecisions, undecided,
        };
      }
      proposals.push(...parsedBatch.proposals);
      rejected.push(...parsedBatch.rejected);
      truncations.push(...parsedBatch.truncations);
      const note = text(asRecord(parsed).summary);
      if (note) summaries.push(note.slice(0, 300));
    } catch (error) {
      errors.push(
        `unfiled queries (${unfiled.map((row) => row.query).join(", ")}): ${
          error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300)
        }`
      );
    }
  }

  return {
    proposals,
    errors,
    rejected,
    // The tranche's deferral is a truncation like any other: it must be readable, not
    // inferred from a shorter board.
      truncations,
    summary: summaries.length > 0 ? summaries.join(" ") : null,
    model: config.model,
    pageDecisions,
    undecided,
  };
}

export async function draftTimelyProposals(input: DraftInput): Promise<DraftResult> {
  const config = contentWriterConfig();
  if (!config) {
    return {
      proposals: [], errors: ["No model account is configured (host LLM chain or CONTENT_LLM_API_KEY)"], rejected: [],
      truncations: [], summary: null, model: null, pageDecisions: [], undecided: [],
    };
  }
  const current = input.news.filter((item) => {
    if (!item.publishedAt) return false;
    const publishedAt = Date.parse(item.publishedAt);
    const age = input.now.getTime() - publishedAt;
    return Number.isFinite(publishedAt) && age >= 0 && age <= TIMELY_WINDOW_DAYS * 86_400_000;
  });
  if (current.length === 0) {
    return {
      proposals: [],
      errors: input.news.length > 0 ? [`no news source within ${TIMELY_WINDOW_DAYS} days`] : [],
      rejected: [],
      truncations: [],
      summary: null,
      model: config.model,
      pageDecisions: [],
      undecided: [],
    };
  }

  const timelyClusterSelection = input.map.clusters;
  const contextTruncations: string[] = [];
  // Every cluster's evidence is citable: the model attaches a timely note to
  // whichever topic the story touches, and a story about Tulum is not served by
  // a catalogue that only accepted the two strongest local clusters.
  const evidence = new Map<string, DraftEvidence>();
  for (const cluster of timelyClusterSelection) {
    for (const row of input.evidenceByCluster.get(cluster.slug) ?? []) evidence.set(row.id, row);
  }
  // The business's own facts are citable too: a timely note usually links the
  // story to what the business actually does. The news item is itself evidence.
  for (const id of input.knowledgeEvidenceIds) {
    evidence.set(id, { id, kind: "knowledge_fact", query: null, position: null, impressions: null, volume: null, url: null });
  }

  const currentUrls = new Set(current.map((item) => item.url));
  // Findings never make an undated or old source new: every cited source must
  // resolve to a current news item in this payload. They stay a separate list
  // of model findings, not literal source quotes.
  const marketFindings = (input.marketFindings ?? []).filter((finding) =>
    finding.statement.trim().length > 0 &&
    finding.sourceIds.length > 0 &&
    finding.sources.length > 0 &&
    finding.sourceIds.every((id) => finding.sources.some((source) => source.sourceId === id && currentUrls.has(source.url)))
  );
  const payload = {
    ...businessPayload(input),
    // No `id` on a news item: its id is a URL, not a stored evidence id, and
    // offering one invited the model to cite something the catalogue rejects.
    // The story is cited through sourceUrl instead.
    news: current.map(({ id: _id, ...item }) => item),
    marketFindings: marketFindings.map((finding) => ({
      findingId: finding.findingId,
      statement: finding.statement,
      sourceIds: finding.sourceIds,
      sources: finding.sources.map((source) => ({
        sourceId: source.sourceId,
        url: source.url,
        title: source.title,
        publishedAt: source.publishedAt,
      })),
    })),
    knowledgeEvidence: input.knowledgeEvidenceIds,
    localClusters: timelyClusterSelection.map((cluster) => ({
      slug: cluster.slug,
      name: cluster.name,
      marketScope: cluster.marketScope,
      demand: cluster.metrics,
      evidence: input.evidenceByCluster.get(cluster.slug) ?? [],
    })),
  };
  const system = [
    "You are an SEO strategist reviewing this week's news for one business.",
    "Write in the business's language, given in locale.language.",
    "If your summary says there is an opportunity, you must return it as a proposal. If you return no proposals, the summary must say why there is no opportunity.",
    "Decide whether any item is a real, current opportunity for this business. A local news item that does not concern the business's market, trade or customers is not an opportunity: propose nothing.",
    "Use the business location and service area to judge whether the story is in the business's market. Judge the place the story names; do not use a fixed list of cities.",
    "A story older than 21 days is not current: do not propose it. A timely proposal must expire; set expiresAt to the date the story stops being current, at most 30 days from today.",
    "marketFindings are model-written statements from the weekly market research, not literal quotes. news items carry each source's literal title and excerpt. Keep the two separate: never present a finding's statement as a quotation from a source, and never treat a finding as a dated source on its own. A finding's cited sources are listed with sourceIds and URLs; only cite a sourceUrl that appears in news.",
    "Use only the supplied evidence ids in evidenceIds; never put a URL there. The story goes in sourceUrl. Return exactly one JSON object: { summary: string, proposals: [{ lane, kind, title, summary, whyNow, topicSlug, target: { url, newAsset, section }, action, expectedOutcome, effort, confidence, confidenceReason, evidenceIds: string[], expiresAt, sourceUrl }] }.",
    "lane must be timely. kind is article, update or business. Every proposal needs at least one evidenceId and one sourceUrl from the supplied news.",
  ].join("\n");

  try {
    const parsed = await chatJson({
      config,
      system,
      user: JSON.stringify(payload),
      temperature: 0.2,
      attempts: 2,
      timeoutMs: 180_000,
      jsonMode: false,
    });
    const record = asRecord(parsed);
    const currentByUrl = new Map(current.map((item) => [item.url, item]));
    const proposalKey = Array.isArray(record.proposals) ? "proposals" : "proposal";
    const originalRows = Array.isArray(record.proposals)
      ? record.proposals
      : Array.isArray(record.proposal)
        ? record.proposal
        : record.proposal && typeof record.proposal === "object"
          ? [record.proposal]
          : null;
    const validRows: unknown[] = [];
    const timelyRejected: Array<{ title: string; reason: string }> = [];
    for (const raw of originalRows ?? []) {
      const row = asRecord(raw);
      const title = text(row.title) ?? "untitled";
      const sourceUrl = text(row.sourceUrl);
      const expiryText = text(row.expiresAt);
      const expiry = expiryText ? Date.parse(expiryText) : Number.NaN;
      let reason: string | null = null;
      if (text(row.lane) !== "timely") reason = "timely proposal has an invalid lane";
      else if (!sourceUrl || !currentByUrl.has(sourceUrl)) reason = "timely proposal sourceUrl does not identify supplied current news";
      else if (!expiryText || !Number.isFinite(expiry) || expiry <= input.now.getTime() ||
          expiry > input.now.getTime() + 30 * 86_400_000) {
        reason = "timely proposal requires a valid expiry within 30 days";
      }
      if (reason) timelyRejected.push({ title: title.slice(0, 120), reason });
      else validRows.push(raw);
    }
    const timelyInput = originalRows === null
      ? parsed
      : { ...record, [proposalKey]: validRows };
    // Only evidence actually included in the timely payload is eligible to cite.
    const suppliedSlugs = new Set(timelyClusterSelection.map((cluster) => cluster.slug));
    const parsedBatch = parseProposals(
      timelyInput, input, evidence,
      input.map.clusters.filter((cluster) => suppliedSlugs.has(cluster.slug)),
      new Set(), { requireDecisions: false }
    );
    if (parsedBatch.payloadError) {
      return {
        proposals: [], errors: [parsedBatch.payloadError], rejected: [],
        truncations: [...contextTruncations, ...parsedBatch.truncations], summary: null, model: config.model,
        pageDecisions: [], undecided: [],
      };
    }
    const timely = parsedBatch.proposalSources.map(({ proposal, sourceUrl }) => {
      const source = sourceUrl ? currentByUrl.get(sourceUrl) : undefined;
      return {
        ...proposal,
        sources: source ? [{ title: source.title, url: source.url, publishedAt: source.publishedAt }] : [],
      };
    });
    return {
      proposals: timely,
      errors: [],
      rejected: [...timelyRejected, ...parsedBatch.rejected],
      truncations: [...contextTruncations, ...parsedBatch.truncations],
      summary: text(asRecord(parsed).summary)?.slice(0, 400) ?? null,
      model: config.model,
      pageDecisions: parsedBatch.decisions,
      undecided: parsedBatch.undecided,
    };
  } catch (error) {
    return {
      proposals: [],
      errors: [
        `timely: ${error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300)}`,
      ],
      rejected: [],
      truncations: [],
      summary: null,
      model: config.model,
      pageDecisions: [],
      undecided: [],
    };
  }
}

/**
 * Technical findings get their own call. In the cluster batch the model
 * consistently spent its proposal budget on content, so crawl defects were
 * never proposed even when they were the cheapest work on the board.
 */
export async function draftTechnicalProposals(input: DraftInput): Promise<DraftResult> {
  const config = contentWriterConfig();
  if (!config) {
    return {
      proposals: [], errors: ["No model account is configured (host LLM chain or CONTENT_LLM_API_KEY)"], rejected: [],
      truncations: [], summary: null, model: null, pageDecisions: [], undecided: [],
    };
  }
  const findings = input.technicalEvidence ?? [];
  if (findings.length === 0) {
    return {
      proposals: [], errors: [], rejected: [], truncations: [], summary: null,
      model: config.model, pageDecisions: [], undecided: [],
    };
  }
  const allowedEvidence = new Map(findings.map((row) => [row.id, row]));
  const payload = {
    ...businessPayload(input),
    findings: findings.map((row) => ({
      evidenceId: row.id,
      issue: row.issue ?? row.kind,
      url: row.url,
      pages: row.pages ?? 1,
    })),
  };
  const system = [
    "You are an SEO engineer reviewing crawl findings for one site.",
    "Write in the business's language, given in locale.language.",
    "Each finding is a defect with an evidence id, a sample URL and how many pages share it. A defect on many pages is one delivery, not many.",
    "Decide which findings are worth a proposal. A defect that blocks indexing, wastes crawl budget, splits signals or breaks navigation is worth proposing; a cosmetic one is not. It is correct to propose nothing, but say why in the summary.",
    "Use only the supplied evidence ids. Return exactly one JSON object: { summary: string, proposals: [{ lane, kind, title, summary, whyNow, target: { url, newAsset, section }, action, expectedOutcome, effort, confidence, confidenceReason, evidenceIds: string[] }] }.",
    "lane must be technical and kind must be technical. target.url is the affected URL, newAsset is false. effort is small, medium, large or unknown. confidence is high, medium or low with a reason.",
    "Do not invent a defect that is not in the findings, and do not turn a crawl defect into a content brief.",
  ].join("\n");
  try {
    const parsed = await chatJson({
      config,
      system,
      user: JSON.stringify(payload),
      temperature: 0.2,
      attempts: 2,
      timeoutMs: 180_000,
      jsonMode: false,
    });
    const parsedBatch = parseProposals(parsed, input, allowedEvidence, input.map.clusters, new Set(), { requireDecisions: false });
    const errors = parsedBatch.payloadError
      ? [parsedBatch.payloadError]
      : [];
    const proposals = parsedBatch.proposals.filter((proposal) => {
      if (!proposal.target.url) {
        parsedBatch.rejected.push({ title: proposal.title, reason: "technical proposal has no target URL" });
        return false;
      }
      return true;
    });
    return {
      proposals,
      errors,
      rejected: parsedBatch.rejected,
      truncations: parsedBatch.truncations,
      summary: text(asRecord(parsed).summary)?.slice(0, 400) ?? null,
      model: config.model,
      pageDecisions: parsedBatch.decisions,
      undecided: parsedBatch.undecided,
    };
  } catch (error) {
    return {
      proposals: [],
      errors: [`technical: ${error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300)}`],
      rejected: [],
      truncations: [],
      summary: null,
      model: config.model,
      pageDecisions: [],
      undecided: [],
    };
  }
}

/**
 * The monthly pass drafts content, AEO and technical work. Timely work belongs
 * to the weekly sweep, which has this week's news; drafting it here as well
 * produced a second timely lane from month-old bundle sources.
 */
export async function draftProposals(input: DraftInput): Promise<DraftResult> {
  const clusters = await draftClusterProposals(input);
  const technical = await draftTechnicalProposals(input);
  return {
    proposals: [...clusters.proposals, ...technical.proposals],
    errors: [...clusters.errors, ...technical.errors],
    rejected: [...clusters.rejected, ...technical.rejected],
    truncations: [...clusters.truncations, ...technical.truncations],
    summary:
      [
        clusters.summary ? `Content and AEO: ${clusters.summary}` : null,
        technical.summary ? `Technical: ${technical.summary}` : null,
      ]
        .filter(Boolean)
        .join("\n\n") || null,
    model: clusters.model ?? technical.model,
    pageDecisions: clusters.pageDecisions,
    undecided: clusters.undecided,
  };
}
