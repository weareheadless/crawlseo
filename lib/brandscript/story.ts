import type { PrismaClient } from "@prisma/client";

import { knowledgeFactMeta } from "@/lib/projects/business-knowledge-facts";
import { readBusinessKnowledgeSplit } from "@/lib/site/context";
import {
  jobStageRole,
  loadJobMap,
  storyMapPathKey,
  type JobMap,
  type StoryMapRole,
} from "@/lib/research/job-map";

/**
 * The one reader of a site's brandscript and the story labels around it.
 *
 * The record has two possible trust states and every surface must show the
 * difference without guessing:
 *
 * - `trusted`: an owner-accepted (or owner-written) brandscript. It may be
 *   stated as the business's story.
 * - `unconfirmed`: an AI draft in the working revision. It is shown only as
 *   "draft story, unconfirmed" — useful context, never an owner fact.
 * - `none`: no brandscript exists.
 *
 * A card's segment and role come from the job map: the job targeting the
 * card's page first, then the card's own job. The full story attribution
 * (including demand evidence) is computed in `lib/research/story-pages.ts` at
 * plan refresh; a page no job targets stays valid with a null label here.
 * Old stored stories may still carry `searchStages`; they are ignored.
 */

export type BrandscriptValueShape = {
  oneLiner: string;
  segments: Array<{
    key: string;
    name: string;
    desire: string;
    problem: { external: string; internal: string; philosophical: string };
    villain?: string;
    empathy: string;
    proof: string[];
    plan: string[];
    directCta: string;
    transitionalCta?: string;
    stakes: string;
    success: string;
  }>;
};

export type BrandscriptSegmentShape = BrandscriptValueShape["segments"][number];

export const SB7_ELEMENTS = [
  { key: "hero_clear", label: "Hero clear", question: "Does the first screen make clear who the page is for and what they get?" },
  { key: "internal_problem_named", label: "Internal problem named", question: "Does the page name the internal problem the customer feels, not only the external one?" },
  { key: "empathy_and_proof", label: "Empathy + proof", question: "Does it show empathy for that problem and support the claim with trusted proof?" },
  { key: "three_step_plan", label: "3-step plan", question: "Does it offer a clear three-step plan?" },
  { key: "one_direct_cta", label: "One direct CTA", question: "Is there one clear direct call to action?" },
  { key: "stakes", label: "Stakes", question: "Does it name what is at stake if the customer does nothing?" },
  { key: "success", label: "Success", question: "Does it show what success looks like after working with the business?" },
] as const;

export type Sb7Element = (typeof SB7_ELEMENTS)[number]["key"];
export const SB7_ELEMENT_KEYS = SB7_ELEMENTS.map((row) => row.key) as Sb7Element[];

export function isSb7Element(value: unknown): value is Sb7Element {
  return typeof value === "string" && (SB7_ELEMENT_KEYS as string[]).includes(value);
}

export function sb7ElementLabel(element: Sb7Element): string {
  return SB7_ELEMENTS.find((row) => row.key === element)?.label ?? element;
}

export type BrandscriptStoryStatus = "trusted" | "unconfirmed" | "none";
export type BrandscriptStorySource = "owner_accepted" | "ai_draft" | "none";

export type BrandscriptStory = {
  status: BrandscriptStoryStatus;
  source: BrandscriptStorySource;
  /** The exact label a prompt or UI must show for this state. */
  label: string;
  value: BrandscriptValueShape | null;
  provenanceNote: string | null;
};

export const BRANDSCRIPT_LABELS = {
  trusted: "owner-accepted brandscript (trusted)",
  unconfirmed: "draft story, unconfirmed",
  none: "no brandscript",
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function textList(value: unknown): string[] {
  if (typeof value === "string") return value.trim() ? [value.trim()] : [];
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim())).map((entry) => entry.trim())
    : [];
}

function parseBrandscriptValue(raw: unknown): BrandscriptValueShape | null {
  if (!isRecord(raw)) return null;
  const oneLiner = text(raw.oneLiner);
  const rawSegments = Array.isArray(raw.segments) ? raw.segments : [];
  if (!oneLiner || rawSegments.length === 0) return null;
  const segments: BrandscriptSegmentShape[] = [];
  for (const item of rawSegments) {
    if (!isRecord(item)) continue;
    const key = text(item.key);
    const name = text(item.name);
    if (!key || !name) continue;
    const problem = isRecord(item.problem) ? item.problem : {};
    const plan = textList(item.plan);
    const segment: BrandscriptSegmentShape = {
      key,
      name,
      desire: text(item.desire),
      problem: {
        external: text(problem.external),
        internal: text(problem.internal),
        philosophical: text(problem.philosophical),
      },
      ...(text(item.villain) ? { villain: text(item.villain) } : {}),
      empathy: text(item.empathy),
      proof: textList(item.proof),
      plan,
      directCta: text(item.directCta),
      ...(text(item.transitionalCta) ? { transitionalCta: text(item.transitionalCta) } : {}),
      stakes: text(item.stakes),
      success: text(item.success),
    };
    segments.push(segment);
  }
  return segments.length > 0 ? { oneLiner, segments } : null;
}

function factValue(entry: unknown): unknown {
  if (isRecord(entry) && "value" in entry) return entry.value;
  return entry;
}

function factProvenanceNote(entry: unknown): string | null {
  if (!isRecord(entry) || !isRecord(entry.provenance)) return null;
  const quote = entry.provenance.quote;
  return typeof quote === "string" && quote.trim() ? quote.trim() : null;
}

function storyFromField(entry: unknown, status: "trusted" | "unconfirmed"): BrandscriptStory | null {
  if (!entry) return null;
  const meta = knowledgeFactMeta(entry);
  if (meta.publicationUse === "prohibited") return null;
  const value = parseBrandscriptValue(factValue(entry));
  if (!value) return null;
  return {
    status,
    source: status === "trusted" ? "owner_accepted" : "ai_draft",
    label: status === "trusted" ? BRANDSCRIPT_LABELS.trusted : BRANDSCRIPT_LABELS.unconfirmed,
    value,
    provenanceNote: factProvenanceNote(entry),
  };
}

export const NO_BRANDSCRIPT_STORY: BrandscriptStory = {
  status: "none",
  source: "none",
  label: BRANDSCRIPT_LABELS.none,
  value: null,
  provenanceNote: null,
};

/** Read a brandscript from an already-split field record (trusted first). */
export function brandscriptStoryFromSplit(split: {
  trustedFields?: Record<string, unknown> | null;
  unconfirmedFields?: Record<string, unknown> | null;
} | null | undefined): BrandscriptStory {
  if (!split) return NO_BRANDSCRIPT_STORY;
  const trusted = storyFromField(split.trustedFields?.brandscript, "trusted");
  if (trusted) return trusted;
  const unconfirmed = storyFromField(split.unconfirmedFields?.brandscript, "unconfirmed");
  if (unconfirmed) return unconfirmed;
  return NO_BRANDSCRIPT_STORY;
}

/** Read a brandscript from one field record, treating every entry as trusted. */
export function trustedBrandscriptStory(fields: Record<string, unknown> | null | undefined): BrandscriptStory {
  const story = storyFromField(fields?.brandscript, "trusted");
  return story ?? NO_BRANDSCRIPT_STORY;
}

export type BrandscriptStoryDb = {
  businessKnowledgeDocument?: Pick<PrismaClient, "businessKnowledgeDocument">["businessKnowledgeDocument"];
};

/**
 * Read the project's brandscript with its trust state. The accepted/owner
 * brandscript always wins; an AI draft in the working revision is returned
 * only when no trusted brandscript exists, explicitly labelled unconfirmed.
 */
export async function readBrandscriptStory(
  db: BrandscriptStoryDb,
  projectId: string | null | undefined,
): Promise<BrandscriptStory> {
  if (!projectId || !db.businessKnowledgeDocument?.findUnique) return NO_BRANDSCRIPT_STORY;
  const split = await readBusinessKnowledgeSplit(
    db as Pick<PrismaClient, "businessKnowledgeDocument">,
    projectId,
  );
  return brandscriptStoryFromSplit(split);
}

export function storyJobSlug(recommendationDecision: unknown): string | null {
  if (!isRecord(recommendationDecision)) return null;
  const slug = recommendationDecision.topicSlug;
  return typeof slug === "string" && slug.trim() ? slug.trim() : null;
}

export type TrustedStorySegment = {
  key: string;
  name: string;
  desire: string;
  externalProblem: string;
};

/** The trusted story's segments as a job-map input (never the unconfirmed draft). */
export function trustedStorySegments(
  story: BrandscriptStory | null | undefined
): TrustedStorySegment[] | null {
  if (!story || story.status !== "trusted") return null;
  const segments = story.value?.segments ?? [];
  if (segments.length === 0) return null;
  return segments.map((segment) => ({
    key: segment.key,
    name: segment.name,
    desire: segment.desire,
    externalProblem: segment.problem.external,
  }));
}

export type StoryContext = {
  story: BrandscriptStory;
  /** Trusted business fields that were read with the story. */
  trustedFields: Record<string, unknown>;
  /** The stored job map and its story map, when one exists. */
  jobMap: JobMap | null;
};

export type StoryContextDb = BrandscriptStoryDb & {
  siteProfile?: Pick<PrismaClient, "siteProfile">["siteProfile"];
};

/**
 * Load the brandscript plus the stored job map. Missing readers or a missing
 * map simply leave the map null; the card stays valid with a null story label.
 */
export async function loadStoryContext(
  db: StoryContextDb,
  input: { projectId: string | null | undefined; siteId?: string | null },
): Promise<StoryContext> {
  let story: BrandscriptStory = NO_BRANDSCRIPT_STORY;
  let trustedFields: Record<string, unknown> = {};
  if (input.projectId && db.businessKnowledgeDocument?.findUnique) {
    const split = await readBusinessKnowledgeSplit(
      db as Pick<PrismaClient, "businessKnowledgeDocument">,
      input.projectId,
    );
    story = brandscriptStoryFromSplit(split);
    trustedFields = split?.trustedFields ?? {};
  }
  let jobMap: JobMap | null = null;
  if (input.siteId && db.siteProfile?.findUnique) {
    try {
      jobMap = await loadJobMap(
        db as Pick<PrismaClient, "siteProfile">,
        input.siteId,
      );
    } catch {
      // The story map is optional evidence for a label; never fail a board read.
    }
  }
  return { story, trustedFields, jobMap };
}

export type StoryLabelSource = "page-map" | "job-map";

export type StoryLabel = {
  segmentKey: string | null;
  segmentName: string | null;
  role: StoryMapRole | null;
  source: StoryLabelSource | null;
  /** Human-readable label, e.g. "remote-investor · offer". */
  label: string | null;
  /** Story labels are information for a reader, never a gate or filter. */
  informationalOnly: true;
};

export function storyLabelText(segmentKey: string | null, role: StoryMapRole | null): string | null {
  const parts = [segmentKey, role].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(" · ") : null;
}

export type StoryMapTarget = {
  segmentKey: string | null;
  segmentName: string | null;
  role: StoryMapRole | null;
  source: StoryLabelSource;
};

/**
 * Resolve a card target against the job map: the job targeting the card's page
 * first, then the card's own job. Priority is read from the trusted story's
 * current segment order, so a reorder in WAH needs no map refresh. Only a
 * trusted story answers; an untrusted draft drives nothing.
 */
export function storyMapTargetForCard(input: {
  story: BrandscriptStory | null | undefined;
  jobMap?: JobMap | null;
  pageUrl?: string | null;
  newPage?: boolean | null;
  jobSlug?: string | null;
}): StoryMapTarget | null {
  if (input.story?.status !== "trusted") return null;
  const segments = input.story.value?.segments ?? [];
  if (segments.length === 0) return null;
  const byKey = new Map(segments.map((segment) => [segment.key, segment]));
  if (!input.newPage && input.pageUrl && input.jobMap) {
    const pageKey = storyMapPathKey(input.pageUrl);
    const targeting = pageKey
      ? input.jobMap.jobs.filter((job) => job.page && storyMapPathKey(job.page) === pageKey)
      : [];
    if (targeting.length > 0) {
      const keys = new Set(targeting.flatMap((job) => job.segments ?? []));
      const key = segments.find((segment) => keys.has(segment.key))?.key ?? null;
      return {
        segmentKey: key,
        segmentName: key ? byKey.get(key)?.name ?? null : null,
        role: jobStageRole(targeting[0]!.stage),
        source: "page-map",
      };
    }
  }
  const slug = input.jobSlug?.trim();
  if (slug && input.jobMap) {
    const job = input.jobMap.jobs.find((entry) => entry.slug === slug);
    if (job) {
      // A job's slot is its highest-priority segment in the current story order.
      const keys = Array.isArray(job.segments) ? job.segments : [];
      const key = segments.find((segment) => keys.includes(segment.key))?.key ?? null;
      return {
        segmentKey: key,
        segmentName: key ? byKey.get(key)?.name ?? null : null,
        role: jobStageRole(job.stage),
        source: "job-map",
      };
    }
  }
  return null;
}

export function matchCardStory(input: {
  story: BrandscriptStory | null | undefined;
  jobMap?: JobMap | null;
  pageUrl?: string | null;
  newPage?: boolean | null;
  jobSlug?: string | null;
}): StoryLabel | null {
  const target = storyMapTargetForCard(input);
  if (!target) return null;
  return {
    segmentKey: target.segmentKey,
    segmentName: target.segmentName,
    role: target.role,
    source: target.source,
    label: storyLabelText(target.segmentKey, target.role),
    informationalOnly: true,
  };
}

export type StorySlice = {
  status: BrandscriptStoryStatus;
  label: string;
  oneLiner: string | null;
  answerFirst: boolean;
  segmentKey: string | null;
  segmentName: string | null;
  matchedBy: "provided" | "page-map" | "job-map" | "none";
  /** The segment slice to write from, or null when nothing matched. */
  segment: {
    key: string;
    name: string;
    desire?: string;
    problem?: BrandscriptSegmentShape["problem"];
    villain?: string;
    empathy?: string;
    proof?: string[];
    plan?: string[];
    directCta?: string;
    transitionalCta?: string;
    stakes?: string;
    success?: string;
  } | null;
  /** All segments when no single segment could be matched, for context only. */
  allSegments?: Array<{ key: string; name: string; desire: string; directCta: string; transitionalCta?: string }>;
  cta: { kind: "direct" | "transitional"; text: string } | null;
  proofPool: string[];
  prohibitedClaims: string[];
  checklist: ReadonlyArray<{ element: Sb7Element; label: string; question: string }>;
  note: string;
};

function trustedFieldList(fields: Record<string, unknown> | null | undefined, key: string): string[] {
  const entry = fields?.[key];
  const value =
    entry && typeof entry === "object" && !Array.isArray(entry) && "value" in (entry as Record<string, unknown>)
      ? (entry as Record<string, unknown>).value
      : entry;
  if (typeof value === "string") return value.trim() ? [value.trim()] : [];
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((item) => item.trim())
    : [];
}

function dedupe(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/** The trusted proof facts a writer may cite. Draft proof lines are never trusted. */
export function trustedProofPool(
  trustedFields: Record<string, unknown> | null | undefined,
  story: BrandscriptStory,
  segment?: BrandscriptSegmentShape | null,
): string[] {
  const facts = [
    ...trustedFieldList(trustedFields, "verifiedTrustEvidence"),
    ...trustedFieldList(trustedFields, "ownerStatements"),
  ];
  if (story.status === "trusted" && segment) facts.push(...segment.proof);
  return dedupe(facts);
}

export function buildStorySlice(input: {
  story: BrandscriptStory;
  trustedFields?: Record<string, unknown> | null;
  segmentKey?: string | null;
  /** Resolve the segment from the story map when no explicit key is given. */
  jobMap?: JobMap | null;
  pageUrl?: string | null;
  newPage?: boolean | null;
  jobSlug?: string | null;
  answerFirst?: boolean;
}): StorySlice {
  const { story } = input;
  const answerFirst = input.answerFirst === true;
  const prohibitedClaims = trustedFieldList(input.trustedFields, "prohibitedClaims");
  const segments = story.value?.segments ?? [];
  let segment: BrandscriptSegmentShape | null = null;
  let matchedBy: StorySlice["matchedBy"] = "none";
  if (input.segmentKey) {
    segment = segments.find((entry) => entry.key === input.segmentKey) ?? null;
    if (segment) matchedBy = "provided";
  }
  if (!segment) {
    const target = storyMapTargetForCard({
      story,
      jobMap: input.jobMap,
      pageUrl: input.pageUrl,
      newPage: input.newPage,
      jobSlug: input.jobSlug,
    });
    if (target?.segmentKey) {
      segment = segments.find((entry) => entry.key === target.segmentKey) ?? null;
      if (segment) matchedBy = target.source;
    }
  }
  const proofPool = trustedProofPool(input.trustedFields, story, segment);
  const cta =
    segment && answerFirst
      ? segment.transitionalCta
        ? { kind: "transitional" as const, text: segment.transitionalCta }
        : null
      : segment?.directCta
        ? { kind: "direct" as const, text: segment.directCta }
        : null;
  let slice: StorySlice["segment"] = null;
  if (segment) {
    if (answerFirst) {
      // Answer-first pages take only the light story: guide proof + transitional CTA.
      slice = {
        key: segment.key,
        name: segment.name,
        proof: story.status === "trusted" ? segment.proof : [],
        ...(segment.transitionalCta ? { transitionalCta: segment.transitionalCta } : {}),
      };
    } else {
      slice = {
        key: segment.key,
        name: segment.name,
        desire: segment.desire,
        problem: segment.problem,
        ...(segment.villain ? { villain: segment.villain } : {}),
        empathy: segment.empathy,
        proof: story.status === "trusted" ? segment.proof : [],
        plan: segment.plan,
        directCta: segment.directCta,
        ...(segment.transitionalCta ? { transitionalCta: segment.transitionalCta } : {}),
        stakes: segment.stakes,
        success: segment.success,
      };
    }
  }
  return {
    status: story.status,
    label: story.label,
    oneLiner: story.value?.oneLiner ?? null,
    answerFirst,
    segmentKey: segment?.key ?? null,
    segmentName: segment?.name ?? null,
    matchedBy,
    segment: slice,
    ...(story.value && !segment
      ? {
          allSegments: story.value.segments.map((entry) => ({
            key: entry.key,
            name: entry.name,
            desire: entry.desire,
            directCta: entry.directCta,
            ...(entry.transitionalCta ? { transitionalCta: entry.transitionalCta } : {}),
          })),
        }
      : {}),
    cta,
    proofPool,
    prohibitedClaims,
    checklist: SB7_ELEMENTS.map((row) => ({ element: row.key, label: row.label, question: row.question })),
    note: answerFirst
      ? "Answer-first page: keep the answer on top and carry only the guide proof and transitional CTA; do not turn it into a sales page."
      : story.status === "unconfirmed"
        ? "Draft story, unconfirmed: use it as a proposal only; never state it as an owner-accepted fact. The proof pool below is the trusted facts a writer may cite."
        : "Owner-accepted story: write to this segment. Cite only the trusted proof pool; never make a prohibited claim.",
  };
}

/** Format a story slice as plain instruction lines for a writer/agent prompt. */
export function formatStorySlice(slice: StorySlice | null | undefined): string[] {
  if (!slice || slice.status === "none") return [];
  const lines: string[] = [];
  lines.push("STORY SLICE");
  lines.push(
    slice.status === "trusted"
      ? "Owner-accepted brandscript (trusted)."
      : "Draft story, unconfirmed — a proposal only, not an owner-accepted fact.",
  );
  if (slice.oneLiner) lines.push(`One-liner: ${slice.oneLiner}`);
  if (slice.segment) {
    lines.push(`Segment: ${slice.segment.key} — ${slice.segment.name} (matched by ${slice.matchedBy})`);
    if (slice.answerFirst) {
      lines.push("Mode: answer-first (answer on top; light story only: guide proof + transitional CTA).");
      if (slice.segment.proof?.length) lines.push(`Guide proof: ${slice.segment.proof.join("; ")}`);
      lines.push(
        slice.cta?.kind === "transitional"
          ? `Transitional CTA: ${slice.cta.text}`
          : "Transitional CTA: none declared for this segment; keep the page answer-first with no hard sell.",
      );
    } else {
      if (slice.segment.desire) lines.push(`Desire: ${slice.segment.desire}`);
      if (slice.segment.problem) {
        lines.push(
          `Problem: external: ${slice.segment.problem.external}; internal: ${slice.segment.problem.internal}; philosophical: ${slice.segment.problem.philosophical}`,
        );
      }
      if (slice.segment.villain) lines.push(`Villain: ${slice.segment.villain}`);
      if (slice.segment.empathy) lines.push(`Empathy: ${slice.segment.empathy}`);
      if (slice.segment.plan?.length) lines.push(`Plan: ${slice.segment.plan.join(" -> ")}`);
      if (slice.cta?.kind === "direct") lines.push(`Direct CTA: ${slice.cta.text}`);
      if (slice.segment.stakes) lines.push(`Stakes: ${slice.segment.stakes}`);
      if (slice.segment.success) lines.push(`Success: ${slice.segment.success}`);
      if (slice.segment.proof?.length) lines.push(`Story proof (trusted): ${slice.segment.proof.join("; ")}`);
    }
  } else if (slice.allSegments?.length) {
    lines.push(
      "No page or job mapped this work to a segment; segments available as context (do not invent a different story): " +
        slice.allSegments.map((entry) => `${entry.key} — ${entry.name}`).join("; "),
    );
  }
  if (slice.proofPool.length > 0) {
    lines.push("TRUSTED PROOF POOL");
    for (const proof of slice.proofPool) lines.push(`- ${proof}`);
  } else {
    lines.push("TRUSTED PROOF POOL: empty — do not invent proof; keep proof slots empty.");
  }
  if (slice.prohibitedClaims.length > 0) {
    lines.push(`Prohibited claims: ${slice.prohibitedClaims.join("; ")}`);
  }
  return lines;
}

/** A deterministic score for the 7-row checklist once a reviewer marks each row. */
export function scoreSb7Checklist(passed: Partial<Record<Sb7Element, boolean>>): {
  score: number;
  total: number;
  missing: Sb7Element[];
} {
  const missing = SB7_ELEMENT_KEYS.filter((element) => passed[element] !== true);
  return { score: SB7_ELEMENT_KEYS.length - missing.length, total: SB7_ELEMENT_KEYS.length, missing };
}
