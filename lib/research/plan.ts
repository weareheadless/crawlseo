import { chatJson } from "@/lib/ai/chat";
import { contentWriterConfig } from "@/lib/ai-seo/writer";
import type { FirstPartyVoice } from "@/lib/research/first-party-voice";
import {
  DEMAND_TREND_PROMPT_PER_DIRECTION,
  DEMAND_TREND_THRESHOLD_PCT,
  type DemandTrends,
} from "@/lib/research/trend-delta";
import type { SiteBrief } from "@/lib/site/brief";

/**
 * The research plan: the questions a run will answer, before it collects anything.
 *
 * A run used to start from `topics` and expand each one into a few query
 * variants. That produces the same shape for every tenant: "topic", "topic
 * problems", "topic news". It cannot say why the question matters, what decision
 * it informs, or when the answer would be wrong.
 *
 * A plan is a bounded list of decision questions, each with a lens, a source
 * plan, a market/segment, a horizon and a success measure. The model proposes
 * the questions; code enforces the contract and the budget. The tenant's own
 * charter (business facts, audience, market, competitors, season, prior
 * findings) is what makes the plan different for every tenant, not a branch in
 * the code.
 *
 * This module does not collect evidence or write findings. It is the first
 * stage of `runResearchRun`, and the plan is stored on the run so a later
 * reader can see what the run intended to learn.
 */

export const RESEARCH_PLAN_SCHEMA_VERSION = "research-plan/1" as const;

export const RESEARCH_LENSES = [
  "demand",
  "voice",
  "competitor",
  "market",
  "offer",
  "channel",
  "aeo",
  "local",
  "risk",
] as const;

export type ResearchLens = (typeof RESEARCH_LENSES)[number];

export const RESEARCH_SOURCES = [
  "first_party",
  "news",
  "community",
  "competitor",
  "demand",
  "ai_answers",
  "calendar",
] as const;

export type ResearchSourceKind = (typeof RESEARCH_SOURCES)[number];

export const RESEARCH_HORIZONS = ["30d", "90d", "180d"] as const;
export type ResearchHorizon = (typeof RESEARCH_HORIZONS)[number];

/**
 * The capability catalogue. One entry is one kind of market research, not a
 * separate pipeline: every lens writes the same finding shape and feeds the
 * same demand handoff. The plan chooses the lenses that fit the tenant.
 */
export const RESEARCH_LENS_CATALOG: ReadonlyArray<{
  key: ResearchLens;
  label: string;
  question: string;
  finds: string;
  sources: ResearchSourceKind[];
  feeds: string;
}> = [
  {
    key: "demand",
    label: "Demand radar",
    question: "Where is demand moving, and when does it peak?",
    finds: "Rising and falling topics, new query forms, seasonality, regional differences, and demand that is about to arrive.",
    sources: ["first_party", "news", "demand", "calendar"],
    feeds: "Keyword research, timely content, pre-season pages, hub pages.",
  },
  {
    key: "voice",
    label: "Buyer voice",
    question: "What are buyers trying to do, and what stops them?",
    finds: "Jobs to be done, pains, objections, triggers, alternatives, decision criteria, and the exact words buyers use.",
    sources: ["community", "first_party", "competitor"],
    feeds: "Article angles, FAQs, landing-page copy, ads, demand forms.",
  },
  {
    key: "competitor",
    label: "Competitor motion",
    question: "What are competitors doing that changes the choice?",
    finds: "New pages, offers, pricing, positioning, launches, content velocity, and the domains entering the results.",
    sources: ["competitor", "demand", "news"],
    feeds: "Comparison content, offer positioning, service pages, gap opportunities.",
  },
  {
    key: "market",
    label: "Market pulse",
    question: "What changed in the market, regulation or calendar?",
    finds: "News, regulation, local events, economic signals, and the dates that make a topic timely.",
    sources: ["news", "calendar", "first_party"],
    feeds: "Timely lane, why-now, expiry, risk notes.",
  },
  {
    key: "offer",
    label: "Offer-market fit",
    question: "Which offer fits which demand, and where is the margin?",
    finds: "Offer/segment fit, underpriced or overlooked offers, capacity constraints, and gaps between what buyers want and what is sold.",
    sources: ["first_party", "competitor", "community", "demand"],
    feeds: "Business opportunities, service pages, packages, positioning.",
  },
  {
    key: "channel",
    label: "Channel shift",
    question: "Where is attention moving, and in what format?",
    finds: "Search features, video and social demand, local directories, communities, and formats that win attention.",
    sources: ["first_party", "competitor", "community", "ai_answers"],
    feeds: "Content format, distribution, social, AEO/GEO.",
  },
  {
    key: "aeo",
    label: "AI visibility",
    question: "What do AI answers say, and who do they cite?",
    finds: "Brand and competitor citations, missing entities, answer formats, and questions the AI answers without the site.",
    sources: ["ai_answers", "first_party", "competitor"],
    feeds: "AEO/GEO opportunities, entity pages, FAQ and schema.",
  },
  {
    key: "local",
    label: "Local ecosystem",
    question: "Which local events, partners and places create demand?",
    finds: "Events, associations, venues, tourism cycles, local media, and partnership or link opportunities.",
    sources: ["news", "calendar", "community", "first_party"],
    feeds: "Local landing pages, events content, partnerships, links.",
  },
  {
    key: "risk",
    label: "Risk and contradiction",
    question: "What could make this plan wrong or unsafe?",
    finds: "Conflicting sources, stale claims, compliance and reputation risk, and assumptions that need an owner answer.",
    sources: ["news", "first_party", "community"],
    feeds: "Knowledge corrections, avoid/repair opportunities, investigation requests.",
  },
];

export const RESEARCH_PLAN_MAX_QUESTIONS = 8;
export const RESEARCH_PLAN_MIN_QUESTIONS = 3;
export const RESEARCH_PLAN_MAX_QUERIES = 12;
export const RESEARCH_PLAN_MAX_QUERIES_PER_QUESTION = 5;
/** A whyNow longer than this is cut at a sentence or word boundary, not rejected. */
export const RESEARCH_PLAN_MAX_WHYNOW_CHARS = 300;

export type ResearchQuestion = {
  id: string;
  lens: ResearchLens;
  question: string;
  whyNow: string;
  segment: string | null;
  horizon: ResearchHorizon;
  sources: ResearchSourceKind[];
  queries: string[];
  competitors: string[];
  decision: string;
  successMeasure: string;
};

export type ResearchPlan = {
  schemaVersion: typeof RESEARCH_PLAN_SCHEMA_VERSION;
  siteId: string;
  domain: string;
  generatedAt: string;
  language: string;
  market: string | null;
  audience: string | null;
  questions: ResearchQuestion[];
  exclusions: string[];
  notes: string | null;
};

export type ResearchPlanSignalQuery = {
  query: string;
  clicks: number;
  impressions: number;
  position: number | null;
};

export type ResearchPlanSignalPage = {
  url: string;
  clicks: number;
  impressions: number;
};

export type ResearchPlanSignals = {
  topQueries: ResearchPlanSignalQuery[];
  topQueryCount: number;
  topPages: ResearchPlanSignalPage[];
  topPageCount: number;
  crawl: {
    pagesFound: number;
    issuesFound: number;
    healthScore: number | null;
    finishedAt: string | null;
  } | null;
  competitors: string[];
  priorFindings: Array<{
    type: string;
    theme: string;
    summary: string;
    createdAt: string;
  }>;
  /**
   * Demand deltas from keyword evidence the system already bought, and the
   * site's own customer words from its last crawl. Both are optional: a caller
   * that has neither (or a stored fixture) still produces a valid prompt, and the
   * plan then says it has no trend and no passage instead of inventing them.
   */
  demandTrends?: DemandTrends;
  firstPartyVoice?: FirstPartyVoice;
  now: Date;
};

export type ResearchPlanPolicy = {
  cadence: string;
  goals: string[];
  exclusions: string[];
  recencyDays: number;
  monthlyBudget: number;
};

export type ResearchPlanContext = {
  location: string | null;
  audienceCountries: string[];
  audienceLanguages: string[];
};

export type BuildResearchPlanInput = {
  brief: SiteBrief;
  context: ResearchPlanContext;
  policy: ResearchPlanPolicy;
  signals: ResearchPlanSignals;
  /**
   * Questions a run was created with. They constrain the plan: every one must be
   * answered by at least one plan question, in the tenant's language. Semantic
   * coverage is the model's job; code only carries them into the prompt.
   */
  requiredQuestions?: string[];
};

export class ResearchPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResearchPlanError";
  }
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim())).map((entry) => entry.trim())
    : [];
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalized(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Cut a written field at a boundary instead of mid-word.
 *
 * A sentence end inside the limit wins; otherwise the last word boundary. Never
 * returns a fragment that is shorter than half the limit, so a model that writes
 * one enormous sentence still gets a readable cut rather than a stub.
 */
export function trimAtBoundary(value: string, limit: number): string {
  if (value.length <= limit) return value;
  const window = value.slice(0, limit);
  const sentence = Math.max(window.lastIndexOf(". "), window.lastIndexOf("! "), window.lastIndexOf("? "));
  if (sentence > limit / 2) return value.slice(0, sentence + 1).trim();
  const word = window.lastIndexOf(" ");
  return (word > limit / 2 ? value.slice(0, word) : window).trim();
}

/** A percentage the plan can read: signed, one decimal, or named as unknown. */
function trendChangeLabel(changePct: number | null): string {
  if (changePct === null || !Number.isFinite(changePct)) return "change unknown";
  return `${changePct > 0 ? "+" : ""}${changePct.toFixed(1)}%`;
}

/**
 * The prompt is built from the tenant's own charter. Nothing tenant-specific
 * lives in this module: the facts, market, audience, competitors and signals
 * arrive as data.
 */
export function buildResearchPlanPrompt(input: BuildResearchPlanInput): {
  system: string;
  user: string;
} {
  const { brief, context, policy, signals } = input;
  const facts = brief.facts
    .map((fact) => `- ${fact.field} (${fact.status}, ${fact.kind}): ${fact.value.slice(0, 600)}`)
    .join("\n");
  const unconfirmedFacts = (brief.unconfirmedFacts ?? [])
    .map((fact) => `- ${fact.field} (${fact.status}, ${fact.kind}): ${fact.value.slice(0, 600)}`)
    .join("\n");
  const withheld = brief.withheldFields.length
    ? `The owner withheld ${brief.withheldFields.length} fact field(s) from model use: ${brief.withheldFields.join(", ")}. Do not infer them.`
    : "No fact fields were withheld.";
  const topQueries = signals.topQueries
    .map((row) => `- "${row.query}" · clicks ${row.clicks} · impressions ${row.impressions} · position ${row.position?.toFixed(1) ?? "unknown"}`)
    .join("\n");
  const topPages = signals.topPages
    .map((row) => `- ${row.url} · clicks ${row.clicks} · impressions ${row.impressions}`)
    .join("\n");
  const prior = signals.priorFindings
    .map((finding) => `- [${finding.type}] ${finding.theme}: ${finding.summary.slice(0, 240)} (${finding.createdAt.slice(0, 10)})`)
    .join("\n");
  // A trend line is arithmetic already done by `readDemandTrends`: a direction,
  // a percentage and the two periods. The model reads it; it does not recompute it.
  const demandTrends = signals.demandTrends;
  // Both directions are shown, up to the same number of lines each. Listing
  // rising forms first and then slicing would hide every falling form on a site
  // with many rising ones, which is a selection the plan never asked for.
  const trendForms = [
    ...[...(demandTrends?.rising ?? [])].sort((a, b) => Number(b.priorVolume === 0) - Number(a.priorVolume === 0)).slice(0, DEMAND_TREND_PROMPT_PER_DIRECTION),
    ...(demandTrends?.falling ?? []).slice(0, DEMAND_TREND_PROMPT_PER_DIRECTION),
  ];
  const trendLines = trendForms
    .map((form) =>
      `- ${form.direction} ${form.priorVolume === 0 ? "from zero (no percentage)" : trendChangeLabel(form.changePct)} · "${form.query}" · ${form.locale ?? "unknown locale"} · ${form.basis === "measurement_delta" ? "estimate revision" : "monthly estimate"} · ${form.priorPeriod ? `${form.priorPeriod} → ` : ""}${form.period ?? "period unknown"} · ${form.priorVolume ?? "?"} → ${form.recentVolume ?? "?"} searches/month · ${form.yearAgo ? `${form.yearAgo.period}: ${form.yearAgo.volume}` : "no year-ago comparison"}`);
  const trendTrimmed =
    (demandTrends?.rising.length ?? 0) > DEMAND_TREND_PROMPT_PER_DIRECTION ||
    (demandTrends?.falling.length ?? 0) > DEMAND_TREND_PROMPT_PER_DIRECTION
      ? `Showing the ${DEMAND_TREND_PROMPT_PER_DIRECTION} largest movements in each direction; the counts above name the rest.`
      : null;
  // "No comparable trend" must not be said when comparable forms were measured
  // and simply moved inside the threshold: that is a fact, and it is not the
  // same fact as "we have nothing to compare".
  const trendBody = trendLines.length > 0
    ? trendLines
    : (demandTrends?.flat.length ?? 0) > 0
      ? [
          `${demandTrends?.flat.length} comparable form(s) moved within ±${DEMAND_TREND_THRESHOLD_PCT}%. No rising or falling form was measured; do not claim a trend.`,
        ]
      : ["No comparable trend yet; do not claim a trend."];
  const voicePassages = (signals.firstPartyVoice?.passages ?? []).slice(0, 5);
  const month = `${signals.now.getUTCFullYear()}-${String(signals.now.getUTCMonth() + 1).padStart(2, "0")}`;
  const catalogue = RESEARCH_LENS_CATALOG.map((lens) =>
    `- ${lens.key} (${lens.label}): ${lens.question} It finds ${lens.finds} It feeds ${lens.feeds} Sources: ${lens.sources.join(", ")}.`
  ).join("\n");

  const user = [
    "## The business",
    `Domain: ${brief.domain}`,
    `Language: ${brief.language}`,
    `Market: ${brief.market ?? "not stated"}`,
    `Audience market: ${brief.audienceMarket ?? "not stated"}`,
    `Location: ${context.location ?? "not stated"}`,
    `Audience: ${brief.audience ?? "not stated"}`,
    `Audience markets: ${context.audienceCountries.join(", ") || "not stated"}`,
    `Audience languages: ${context.audienceLanguages.join(", ") || "not stated"}`,
    `Configured topics: ${brief.topics.join("; ") || "none"}`,
    `Goals: ${policy.goals.join("; ") || "none"}`,
    `Cadence: ${policy.cadence}`,
    `Recency window: ${policy.recencyDays} days`,
    `Monthly research budget: ${policy.monthlyBudget}`,
    `Exclusions: ${policy.exclusions.join("; ") || "none"}`,
    "",
    "### Facts from the business knowledge document",
    facts || "No usable facts. Do not invent business facts; ask questions that can be answered from the market or the site.",
    "",
    "### Unconfirmed facts — do not state as fact",
    unconfirmedFacts || "None.",
    withheld,
    "",
    "## First-party signals",
    `Top queries, last 28 days (showing ${signals.topQueries.length} of ${signals.topQueryCount}):`,
    topQueries || "No query data.",
    "",
    `Top pages, last 28 days (showing ${signals.topPages.length} of ${signals.topPageCount}):`,
    topPages || "No page data.",
    "",
    signals.crawl
      ? `Latest crawl: ${signals.crawl.pagesFound} pages, ${signals.crawl.issuesFound} issues, health ${signals.crawl.healthScore ?? "unknown"}, finished ${signals.crawl.finishedAt ?? "unknown"}.`
      : "No completed crawl.",
    "",
    "## Demand trend (paid keyword measurements)",
    ...trendBody,
    ...(trendTrimmed ? [trendTrimmed] : []),
    `Demand forms compared: ${demandTrends?.measured ?? 0}; with no comparable history: ${demandTrends?.withoutHistory ?? 0}.`,
    ...(demandTrends?.notes ?? []),
    "",
    "## First-party voice",
    ...(voicePassages.length > 0
      ? [
          ...voicePassages.map((passage) => `- "${passage.text}" — ${passage.url}`),
          "These passages come from the site's own pages. Some are the customer's words and some are the business's; quote them only as written, and never attribute a business statement to a customer.",
        ]
      : ["No testimonial or review passage was found in the site's own pages. Do not invent one."]),
    // When there is no passage the line above already says it; the reader's notes
    // (pages read, passages capped) only add context when there is text to quote.
    ...(voicePassages.length > 0 ? (signals.firstPartyVoice?.notes ?? []) : []),
    "",
    "## Competitors",
    signals.competitors.length ? signals.competitors.join(", ") : "None recorded. Do not invent competitors.",
    "",
    "## What earlier runs already found",
    prior || "No earlier findings.",
    "",
    "## The research lenses",
    catalogue,
    "",
    "## The plan rules",
    `The current month is ${month}. Plan for this tenant, in its language and market.`,
    `Produce between ${RESEARCH_PLAN_MIN_QUESTIONS} and ${RESEARCH_PLAN_MAX_QUESTIONS} questions.`,
    "Every question must inform a decision this business can actually make in the next cycle. State the decision and how success will be measured.",
    "At least one question must use the demand lens and at least one must use the voice lens.",
    "Prefer a specific tension (a segment, offer, place, season or competitor) over a broad topic.",
    "Do not ask what the site already answers; do not ask a question whose answer would not change any action.",
    "Do not invent facts, figures, sources, dates, events or competitors. If a fact is unknown, ask for it or leave it out.",
    "Queries must be short search phrases in the buyers' language, 0 to 5 per question, deduplicated.",
    "At most two questions may name the demand source (paid keyword/SERP data); the rest must use free or first-party sources.",
    `At most ${RESEARCH_PLAN_MAX_QUERIES} queries in the whole plan.`,
    "Use only the sources listed for each lens. Use calendar for seasonality and events; use ai_answers only for AI visibility.",
    "Sources the runner can collect today: news, community and competitor. first_party is the site's own crawl and facts. demand is the monthly paid bundle, not this run. ai_answers and calendar are planned capabilities with no provider yet: a question may need them, but its evidence will be reported as a gap rather than invented.",
    "At least one question per run must use news, community or competitor, so the run has collectable evidence.",
    "A why-now must name a real timing signal (season, event, regulation, competitor move, demand shift), not 'it is important'.",
    "",
    ...(input.requiredQuestions && input.requiredQuestions.length > 0
      ? [
          "## Questions this run must answer",
          "The run was created with these questions. Every one must be answered by at least one plan question, in the tenant's language: keep the intent, not the wording.",
          ...input.requiredQuestions.map((question) => `- ${question}`),
          "",
        ]
      : []),
    "## Output",
    "Return one JSON object. No prose, no markdown fence.",
    JSON.stringify({
      questions: [
        {
          id: "q1",
          lens: "demand | voice | competitor | market | offer | channel | aeo | local | risk",
          question: "A decision question specific to this business.",
          whyNow: "The real timing signal.",
          segment: "The audience segment, or null.",
          horizon: "30d | 90d | 180d",
          sources: ["first_party", "news", "community", "competitor", "demand", "ai_answers", "calendar"],
          queries: ["short buyer phrase"],
          competitors: ["only names from the competitor list"],
          decision: "What the owner will decide after reading the answer.",
          successMeasure: "The measurable outcome that would prove the decision right.",
        },
      ],
      notes: "Optional: one sentence on what this plan deliberately leaves out.",
    }, null, 2),
  ].join("\n");

  return {
    system:
      "You are a senior market research strategist for a multi-tenant SEO operating system. " +
      "You design research that a business owner can act on. You do not invent facts. " +
      "You produce decision questions, not generic topics. The tenant's charter is data; never assume another tenant's business.",
    user,
  };
}

type ParsedQuestion = {
  question: ResearchQuestion | null;
  reasons: string[];
};

function parseQuestion(raw: unknown, index: number): ParsedQuestion {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { question: null, reasons: [`question ${index + 1} is not an object`] };
  }
  const row = raw as Record<string, unknown>;
  const id = clean(row.id).slice(0, 24) || `q${index + 1}`;
  const lens = clean(row.lens) as ResearchLens;
  if (!RESEARCH_LENSES.includes(lens)) {
    return { question: null, reasons: [`${id}: unknown lens "${lens}"`] };
  }
  const question = clean(row.question);
  if (question.length < 10) return { question: null, reasons: [`${id}: question is too short`] };
  if (question.length > 400) return { question: null, reasons: [`${id}: question is longer than 400 characters`] };
  const rawWhyNow = clean(row.whyNow);
  if (rawWhyNow.length < 5) return { question: null, reasons: [`${id}: whyNow is too short`] };
  // A long whyNow is a written field, not a wrong decision. Cutting it at a
  // sentence or word boundary keeps the question and is reported; dropping the
  // whole question over a character budget loses a decision the owner needed.
  const whyNow = trimAtBoundary(rawWhyNow, RESEARCH_PLAN_MAX_WHYNOW_CHARS);
  const decision = clean(row.decision);
  if (decision.length < 10) return { question: null, reasons: [`${id}: decision is too short`] };
  if (decision.length > 400) return { question: null, reasons: [`${id}: decision is longer than 400 characters`] };
  const successMeasure = clean(row.successMeasure);
  if (successMeasure.length < 5) return { question: null, reasons: [`${id}: successMeasure is too short`] };
  if (successMeasure.length > 300) return { question: null, reasons: [`${id}: successMeasure is longer than 300 characters`] };
  const horizon = clean(row.horizon) as ResearchHorizon;
  if (!RESEARCH_HORIZONS.includes(horizon)) {
    return { question: null, reasons: [`${id}: unknown horizon "${horizon}"`] };
  }
  const reasons: string[] = [];
  if (whyNow.length < rawWhyNow.length) {
    reasons.push(`${id}: whyNow was trimmed to ${RESEARCH_PLAN_MAX_WHYNOW_CHARS} characters at a sentence boundary`);
  }
  const rawSources = strings(row.sources);
  const sources = [...new Set(rawSources)]
    .filter((source): source is ResearchSourceKind => (RESEARCH_SOURCES as readonly string[]).includes(source));
  if (sources.length === 0) return { question: null, reasons: [`${id}: no supported source`] };
  const unsupportedSources = rawSources.filter((source) => !(RESEARCH_SOURCES as readonly string[]).includes(source));
  if (unsupportedSources.length) reasons.push(`${id}: dropped unsupported source(s) ${unsupportedSources.join(", ")}`);
  const rawQueries = strings(row.queries);
  const queries = [...new Set(rawQueries)]
    .filter((query) => query.length >= 2 && query.length <= 70)
    .slice(0, RESEARCH_PLAN_MAX_QUERIES_PER_QUESTION);
  const rejectedQueries = rawQueries.length - queries.length;
  if (rejectedQueries > 0) reasons.push(`${id}: dropped ${rejectedQueries} invalid or excess query phrase(s)`);
  const rawCompetitors = strings(row.competitors);
  const competitors = [...new Set(rawCompetitors
    .map((competitor) => competitor.toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").trim())
    .filter(Boolean))]
    .slice(0, 5);
  if (rawCompetitors.length > 5) reasons.push(`${id}: kept 5 of ${rawCompetitors.length} competitor names`);
  const segment = clean(row.segment);
  if (segment.length > 200) reasons.push(`${id}: segment is longer than 200 characters and was left empty`);
  return {
    question: {
      id,
      lens,
      question,
      whyNow,
      segment: segment && segment.length <= 200 ? segment : null,
      horizon,
      sources,
      queries,
      competitors,
      decision,
      successMeasure,
    },
    reasons,
  };
}

export type ParseResearchPlanResult = {
  plan: ResearchPlan;
  dropped: string[];
};

/**
 * Parse and validate the model's plan. Shape and budget only: whether a
 * question is a good question is the model's judgement, not code's.
 */
export function parseResearchPlan(
  raw: unknown,
  meta: {
    siteId: string;
    domain: string;
    language: string;
    market: string | null;
    audience: string | null;
    exclusions: string[];
    generatedAt?: Date;
  },
): ParseResearchPlanResult {
  const decoded = raw as { questions?: unknown; notes?: unknown } | null;
  if (!decoded || !Array.isArray(decoded.questions)) {
    throw new ResearchPlanError("The research plan did not contain a questions array");
  }
  const dropped: string[] = [];
  const candidates: ResearchQuestion[] = [];
  const seenIds = new Set<string>();
  const seenQuestions = new Set<string>();
  let demandQuestions = 0;

  for (const [index, entry] of decoded.questions.entries()) {
    const parsed = parseQuestion(entry, index);
    if (!parsed.question) {
      dropped.push(...parsed.reasons);
      continue;
    }
    const candidate = parsed.question;
    dropped.push(...parsed.reasons);
    if (seenIds.has(candidate.id)) {
      dropped.push(`${candidate.id}: duplicate id`);
      continue;
    }
    const key = normalized(candidate.question);
    if (seenQuestions.has(key)) {
      dropped.push(`${candidate.id}: duplicate question`);
      continue;
    }
    if (candidate.lens === "demand") demandQuestions += 1;
    seenIds.add(candidate.id);
    seenQuestions.add(key);
    candidates.push(candidate);
  }

  // Query budget. A decision question is worth more than its third query, so a
  // plan that asks for more than the budget keeps every question and trims the
  // queries that do not fit, naming each one. One query is reserved for every
  // later question so the first question cannot spend the budget on itself.
  const questions: ResearchQuestion[] = [];
  let queryCount = 0;
  for (const [index, candidate] of candidates.entries()) {
    const laterNeedingOne = candidates
      .slice(index + 1)
      .filter((row) => row.queries.length > 0).length;
    const allowance = Math.max(0, RESEARCH_PLAN_MAX_QUERIES - queryCount - laterNeedingOne);
    const kept = candidate.queries.slice(0, allowance);
    if (kept.length === 0 && candidate.queries.length > 0) {
      // Unreachable while the question cap is below the query budget; a question
      // that collects nothing is still not something to keep silently.
      dropped.push(`${candidate.id}: dropped because the ${RESEARCH_PLAN_MAX_QUERIES}-query budget was already spent`);
      continue;
    }
    if (kept.length < candidate.queries.length) {
      const leftOut = candidate.queries.slice(kept.length).map((query) => `"${query}"`).join(", ");
      dropped.push(`${candidate.id}: kept ${kept.length} of ${candidate.queries.length} queries for the ${RESEARCH_PLAN_MAX_QUERIES}-query budget; left out ${leftOut}`);
    }
    queryCount += kept.length;
    questions.push({ ...candidate, queries: kept });
  }
  if (questions.length > RESEARCH_PLAN_MAX_QUESTIONS) {
    dropped.push(`kept ${RESEARCH_PLAN_MAX_QUESTIONS} of ${questions.length} questions`);
    questions.splice(RESEARCH_PLAN_MAX_QUESTIONS);
  }

  if (questions.length < RESEARCH_PLAN_MIN_QUESTIONS) {
    throw new ResearchPlanError(
      `The research plan had ${questions.length} usable question(s); ${RESEARCH_PLAN_MIN_QUESTIONS} are required. ${dropped.slice(0, 3).join("; ")}`,
    );
  }
  if (demandQuestions > 2) {
    throw new ResearchPlanError("The research plan asked for paid demand data on more than two questions");
  }
  if (!questions.some((question) => question.lens === "voice")) {
    throw new ResearchPlanError("The research plan has no buyer-voice question");
  }

  const notes = clean((decoded as { notes?: unknown }).notes);
  if (notes.length > 400) dropped.push("notes were longer than 400 characters and were left out");

  return {
    plan: {
      schemaVersion: RESEARCH_PLAN_SCHEMA_VERSION,
      siteId: meta.siteId,
      domain: meta.domain,
      generatedAt: (meta.generatedAt ?? new Date()).toISOString(),
      language: meta.language,
      market: meta.market,
      audience: meta.audience,
      questions,
      exclusions: meta.exclusions,
      notes: notes && notes.length <= 400 ? notes : null,
    },
    dropped,
  };
}

/**
 * Ask the model for a plan, reject a bad shape once with the reason, and never
 * fall back to a deterministic plan: a guessed plan is worse than a run that
 * says it could not plan.
 */
export async function buildResearchPlan(input: BuildResearchPlanInput): Promise<{
  plan: ResearchPlan;
  dropped: string[];
  model: string | null;
  attempts: number;
}> {
  const config = contentWriterConfig();
  if (!config) throw new ResearchPlanError("No model account is configured (host LLM chain or CONTENT_LLM_API_KEY)");
  const prompt = buildResearchPlanPrompt(input);
  let lastError: Error | null = null;
  let usedModel: string | null = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const raw = await chatJson({
        config,
        system: prompt.system,
        user: attempt === 1
          ? prompt.user
          : `${prompt.user}\n\nThe previous answer was rejected: ${lastError?.message ?? "invalid shape"}. Return a corrected JSON object.`,
        temperature: 0.3,
        attempts: 3,
        onAttempt: (record) => {
          if (record.status === "ok") usedModel = record.model ?? null;
        },
      });
      const parsed = parseResearchPlan(raw, {
        siteId: input.brief.siteId,
        domain: input.brief.domain,
        language: input.brief.language,
        market: input.brief.market,
        audience: input.brief.audience,
        exclusions: input.policy.exclusions,
      });
      return { ...parsed, model: usedModel ?? config.model, attempts: attempt };
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (attempt === 2) break;
    }
  }
  throw lastError instanceof ResearchPlanError
    ? lastError
    : new ResearchPlanError(`The research plan could not be produced: ${lastError?.message ?? "unknown error"}`);
}

/**
 * The plan's queries, in question order, with the question they came from.
 *
 * This is the only place a run's query set is built now. A query that an
 * exclusion removes is reported; a duplicate is not a loss (two questions may
 * share a phrase) and is silently kept once. The contract already caps the plan
 * at 12 queries; the cap here is a second fence for a stored plan that predates
 * the contract.
 */
export type PlannedQuery = {
  query: string;
  questionId: string;
  lens: ResearchLens;
  sources: ResearchSourceKind[];
};

export function plannedQueries(
  plan: ResearchPlan,
  exclusions: string[] = [],
): { queries: PlannedQuery[]; dropped: string[] } {
  const normalize = (value: string) => value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const excluded = exclusions.map(normalize).filter(Boolean);
  const seen = new Set<string>();
  const queries: PlannedQuery[] = [];
  const dropped: string[] = [];
  for (const question of plan.questions) {
    for (const query of question.queries) {
      const key = normalize(query);
      if (!key) {
        dropped.push(`${question.id}: empty query`);
        continue;
      }
      if (seen.has(key)) continue;
      if (excluded.some((term) => ` ${key} `.includes(` ${term} `))) {
        dropped.push(`${question.id}: "${query}" matches an exclusion`);
        continue;
      }
      seen.add(key);
      queries.push({ query, questionId: question.id, lens: question.lens, sources: question.sources });
    }
  }
  if (queries.length > RESEARCH_PLAN_MAX_QUERIES) {
    for (const query of queries.slice(RESEARCH_PLAN_MAX_QUERIES)) {
      dropped.push(`${query.questionId}: "${query.query}" exceeds the ${RESEARCH_PLAN_MAX_QUERIES}-query cap`);
    }
    queries.length = RESEARCH_PLAN_MAX_QUERIES;
  }
  return { queries, dropped };
}

/**
 * Read a plan that was stored on a run. Returns null rather than a partial plan
 * when the shape is not one this code wrote: the runner then plans again instead
 * of collecting against a guess. A stored plan must still satisfy the contract it
 * was stored under, so a code change that tightens the contract re-plans instead
 * of silently mixing versions.
 */
export function readStoredResearchPlan(value: unknown): ResearchPlan | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row.schemaVersion !== RESEARCH_PLAN_SCHEMA_VERSION) return null;
  const siteId = clean(row.siteId);
  const domain = clean(row.domain);
  const generatedAt = clean(row.generatedAt);
  const language = clean(row.language);
  if (!siteId || !domain || !generatedAt || !language) return null;
  if (!Array.isArray(row.questions)) return null;
  const questions: ResearchQuestion[] = [];
  for (const raw of row.questions.slice(0, RESEARCH_PLAN_MAX_QUESTIONS)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const question = raw as Record<string, unknown>;
    const id = clean(question.id);
    const lens = clean(question.lens) as ResearchLens;
    const text = clean(question.question);
    const whyNow = clean(question.whyNow);
    const decision = clean(question.decision);
    const successMeasure = clean(question.successMeasure);
    const horizon = clean(question.horizon) as ResearchHorizon;
    const sources = strings(question.sources)
      .filter((source): source is ResearchSourceKind => (RESEARCH_SOURCES as readonly string[]).includes(source));
    if (!id || !text || !whyNow || !decision || !successMeasure) return null;
    if (!RESEARCH_LENSES.includes(lens) || !RESEARCH_HORIZONS.includes(horizon)) return null;
    if (sources.length === 0) return null;
    questions.push({
      id,
      lens,
      question: text,
      whyNow,
      segment: clean(question.segment) || null,
      horizon,
      sources,
      queries: strings(question.queries),
      competitors: strings(question.competitors),
      decision,
      successMeasure,
    });
  }
  if (questions.length < RESEARCH_PLAN_MIN_QUESTIONS) return null;
  return {
    schemaVersion: RESEARCH_PLAN_SCHEMA_VERSION,
    siteId,
    domain,
    generatedAt,
    language,
    market: clean(row.market) || null,
    audience: clean(row.audience) || null,
    questions,
    exclusions: strings(row.exclusions),
    notes: clean(row.notes) || null,
  };
}
