/**
 * The operator instructions an accepted monthly initiative carries into its
 * delivery task.
 *
 * The agent that builds the page reads a prompt about one URL. An initiative is
 * bigger than that: it is an outcome across several pages, with a done-when, a
 * measure and a date the review will look at it again. Without this block the
 * agent builds the first page and the other pages of the initiative are never
 * touched, and nothing in the task says what "done" means.
 *
 * The editorial rules come from the owner's own business knowledge, so they are
 * the tenant's data rather than a rule in the code. A knowledge fact carries
 * `publicationUse` for whether a *claim* may appear on the site; these
 * instructions are not published copy — they tell the writer what to avoid and
 * how to sound — so every stored fact of these three fields is forwarded as an
 * instruction. `prohibitedClaims` is a list of claims not to make, so gating it
 * on publication use would invert its meaning.
 */
import type { PrismaClient } from "@prisma/client";

import { knowledgeFieldList, knowledgeFieldText } from "@/lib/projects/business-knowledge-facts";
import { businessKnowledgeFields, readBusinessKnowledgeSplit } from "@/lib/site/context";
import {
  brandscriptStoryFromSplit,
  buildStorySlice,
  formatStorySlice,
  readStoryQueriesByPage,
  trustedBrandscriptStory,
  type StorySlice,
} from "@/lib/brandscript/story";

/** The initiative fields the brief needs; a superset of what the table stores is fine. */
export type InitiativeBriefInput = {
  title: string;
  outcome: string;
  pages: string[];
  doneWhen: string;
  successMeasure: string;
  reviewDate: Date | string;
  size?: string;
};

/** One date format for a brief that may be read in any language. */
function dayKey(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString().slice(0, 10);
}

/**
 * Blank strings are separators and stay; absent sections are dropped so the
 * block has no dangling heading or empty line at either end.
 */
function lines(...parts: Array<string | null | false>): string[] {
  const kept = parts.filter((part): part is string => typeof part === "string");
  while (kept.length > 0 && kept[0] === "") kept.shift();
  while (kept.length > 0 && kept[kept.length - 1] === "") kept.pop();
  return kept;
}

/**
 * The rules every tenant gets, regardless of what its knowledge document holds.
 * Each one answers a failure the review found in published copy, so they are
 * defaults rather than per-site configuration.
 */
export const SHARED_WRITING_RULES = [
  "Answer the question on the page. A reader who came for an answer must not be handed the research and told to work it out.",
  "Do not write anything that creates doubt about the business. When a detail cannot be confirmed, say what the business does and invite the reader to ask rather than repeating the uncertainty as a claim.",
  "Use a number only when a trusted source in the brief, the page or the business facts supports it. Never publish figures taken from unreleased catalogue or inventory data.",
];

/**
 * The installed editorial rules: the owner's voice, the claims to avoid and,
 * when stored, what the audience worries about.
 */
export function editorialRules(fields: Record<string, unknown> | null | undefined): string[] {
  const voice = knowledgeFieldText(fields, "voice");
  const prohibited = knowledgeFieldList(fields, "prohibitedClaims");
  const concerns = knowledgeFieldList(fields, "concerns");
  return [
    voice ? `Write in the owner's voice: ${voice}` : null,
    prohibited.length > 0 ? `Do not make these claims: ${prohibited.join("; ")}` : null,
    concerns.length > 0 ? `The reader's own concerns, to answer rather than avoid: ${concerns.join("; ")}` : null,
  ].filter((rule): rule is string => Boolean(rule));
}

/**
 * The block the delivery prompt prints under `OPERATOR INSTRUCTIONS`.
 *
 * The header itself belongs to the prompt builder; this returns the body only,
 * so a page, article and component lane all render it once.
 */
export function composeInitiativeInstructions(
  initiative: InitiativeBriefInput,
  fields: Record<string, unknown> | null | undefined,
  options: { story?: StorySlice | null; queries?: string[] } = {},
): string {
  const pages = initiative.pages.map((page) => page.trim()).filter(Boolean);
  const rules = editorialRules(fields);
  const story =
    options.story ??
    (fields?.brandscript
      ? buildStorySlice({
          story: trustedBrandscriptStory(fields),
          trustedFields: fields,
          queries: options.queries,
        })
      : null);
  const storyLines = formatStorySlice(story);
  return lines(
    "This task delivers one accepted monthly initiative. Deliver the whole initiative, not only its first page.",
    "",
    "INITIATIVE",
    initiative.title,
    initiative.size ? `Size: ${initiative.size}` : null,
    "",
    "OUTCOME",
    initiative.outcome,
    "",
    "PAGES",
    ...(pages.length > 0
      ? pages.map((page) => `- ${page}`)
      : ["The review named no specific page. Choose the pages the outcome needs and say why in design-notes.md."]),
    "",
    "DONE WHEN",
    initiative.doneWhen.trim() || "When the outcome above is true on every page listed.",
    "",
    "SUCCESS MEASURE",
    initiative.successMeasure.trim() || "The review named no measure; report what evidence would show the outcome.",
    "",
    "REVIEW DATE",
    dayKey(initiative.reviewDate),
    "",
    ...(storyLines.length > 0 ? [...storyLines, ""] : []),
    "EDITORIAL RULES",
    ...(rules.length > 0 ? rules : ["No editorial rules are stored for this business; follow the rules below."]),
    "",
    "WRITING RULES",
    ...SHARED_WRITING_RULES,
  ).join("\n");
}

export type InitiativeBriefDb = Pick<PrismaClient, "businessKnowledgeDocument"> &
  Partial<Pick<PrismaClient, "site" | "keyword">>;

/**
 * Every editorial rule a project's work carries: the owner's own knowledge
 * first, then the shared defaults every tenant gets. Used both for the task
 * instructions and for the platform's initiative brief, so a rule cannot be in
 * one and missing from the other.
 */
export async function projectEditorialRules(
  db: InitiativeBriefDb,
  projectId: string | null | undefined,
): Promise<string[]> {
  const reader = (db as { businessKnowledgeDocument?: { findUnique?: unknown } }).businessKnowledgeDocument;
  const fields = reader?.findUnique ? await businessKnowledgeFields(db, projectId) : null;
  return [...editorialRules(fields), ...SHARED_WRITING_RULES];
}

/**
 * The same block, read from the project's accepted business knowledge.
 */
export async function initiativeOperatorInstructions(
  db: InitiativeBriefDb,
  projectId: string | null | undefined,
  initiative: InitiativeBriefInput,
): Promise<string> {
  const reader = (db as { businessKnowledgeDocument?: { findUnique?: unknown } }).businessKnowledgeDocument;
  if (!projectId || !reader?.findUnique) {
    const fields = await businessKnowledgeFields(db, projectId);
    return composeInitiativeInstructions(initiative, fields);
  }
  const split = await readBusinessKnowledgeSplit(db as never, projectId);
  const fields = split?.trustedFields ?? {};
  const story = brandscriptStoryFromSplit(split);
  if (story.status === "none") return composeInitiativeInstructions(initiative, fields);
  const pages = initiative.pages.map((page) => page.trim()).filter(Boolean);
  let queries: string[] = [];
  const siteReader = db.site?.findFirst;
  if (typeof siteReader === "function") {
    try {
      const site = (await siteReader.call(db.site, {
        where: { projectId },
        select: { id: true },
        orderBy: { createdAt: "asc" },
      })) as { id?: unknown } | null;
      if (typeof site?.id === "string") {
        const byPage = await readStoryQueriesByPage(db, site.id, pages);
        queries = pages.flatMap((page) => byPage.get(page) ?? []);
      }
    } catch {
      // Queries are optional evidence for matching a segment; no failure here.
    }
  }
  const slice = buildStorySlice({
    story,
    trustedFields: fields,
    queries,
  });
  return composeInitiativeInstructions(initiative, fields, { story: slice });
}
