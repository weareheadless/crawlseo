/**
 * The feed's decision, before any post exists.
 *
 * One call reads what the account has published, what is queued, and what material
 * is available, and decides what this feed needs next — in order, with a shape and
 * a link policy per post, or a hold. It writes no copy and finds no angle: those are
 * the desk's and Cicero's, and a manager that wrote them would be executing its own
 * brief instead of running a feed.
 *
 * Nothing here calls a model or a render. It builds the question and checks the
 * answer, so the decision can be run and read before anything expensive triggers.
 */

export type FeedPost = {
  subject: string;
  shape: string;
  pageUrl: string;
  publishedAt: string | null;
};

export type QueuedPost = {
  subject: string;
  shape: string;
  /** ISO 8601: a post the Page already holds for a time. */
  scheduledFor: string;
};

export type ManagerMaterial = {
  /** Research findings, with what each is about. */
  findings: Array<{ theme: string; summary: string; confidence?: number }>;
  /** Pages the site has, so a subject can say whether it has one to send people to. */
  pages: Array<{ url: string; title: string }>;
  /** What the business is, from its own profile. */
  brand: string;
  audience: string;
};

export type ManagerInput = {
  feed: FeedPost[];
  queued: QueuedPost[];
  material: ManagerMaterial;
  /** How many posts the decision may propose. */
  slots?: number;
  today: string;
};

export type Decision = {
  subject: string;
  /** Why this, why now, for this feed. */
  reason: string;
  shape: "reel" | "carousel" | "photo_led" | "figure" | "let_the_maker_decide";
  link: "page" | "source" | "none";
  pageUrl: string;
  /** The finding or page this comes from, copied exactly. */
  from: string;
};

export type ManagerResult =
  | { hold: false; decisions: Decision[] }
  | { hold: true; reason: string };

export const SYSTEM = `You run the social account for one business. You are given what it
has published, in order, with the shape each post took; what is already queued; and
the material available — research findings, the site's pages, what the business is
and who it serves.

Decide what this feed needs next. Not what could be posted: what should be, in what
order, and why. The test is what a reader who saw the last several posts would think,
and whether the next one adds something or repeats the same note in a new voice.

Read the business from its profile. A shape is a decision about this business, not a
house style: some businesses are photographs, some are explanations, some are one
number, some are a person talking. Do not assume a video suits anyone; a post that
suits this business beats a format that is fashionable.

A post does not have to link anywhere. Link to a page when one answers the question,
to the source when the value is the finding itself, to nothing when the post stands
alone. Never invent a page or a source.

Hold when the feed needs silence or when what you would post is thinner than what is
already there. Holding is a decision, not a failure; say what would make the next
week worth posting.

Return one JSON object and nothing else:
{"hold": false,
 "decisions": [
   {"subject": "what it is about",
    "reason": "why this, why now, for this feed",
    "shape": "reel|carousel|photo_led|figure|let_the_maker_decide",
    "link": "page|source|none",
    "page_url": "the page it sends people to, or empty",
    "from": "the finding or page this comes from, copied exactly"}]}

or {"hold": true, "reason": "one sentence, and what would change it"}.`;

const SHAPES = new Set(["reel", "carousel", "photo_led", "figure", "let_the_maker_decide"]);
const LINKS = new Set(["page", "source", "none"]);

/** The question, as text. Nothing is called; this is what a model would be asked. */
export function managerBrief(input: ManagerInput): string {
  const feed = input.feed.length
    ? input.feed
        .map((post) => `- ${post.publishedAt ?? ""} ${post.shape || "unknown"}: ${post.subject}${post.pageUrl ? ` (${post.pageUrl})` : ""}`)
        .join("\n")
    : "- nothing yet";
  const queued = input.queued.length
    ? input.queued.map((post) => `- ${post.scheduledFor} ${post.shape}: ${post.subject}`).join("\n")
    : "- nothing queued";
  const findings = input.material.findings.length
    ? input.material.findings
        .map((item) => `- ${item.theme}: ${item.summary}${item.confidence !== undefined ? ` (confidence ${item.confidence})` : ""}`)
        .join("\n")
    : "- none";
  const pages = input.material.pages.length
    ? input.material.pages.map((page) => `- ${page.title}: ${page.url}`).join("\n")
    : "- none";

  return [
    `The business: ${input.material.brand}`,
    `The people it serves: ${input.material.audience}`,
    `Today: ${input.today}`,
    ``,
    `What it has published, newest first:`,
    feed,
    ``,
    `Already queued:`,
    queued,
    ``,
    `Research findings available:`,
    findings,
    ``,
    `The site's pages:`,
    pages,
    ``,
    `Propose at most ${input.slots ?? 3} posts. Link only to a page listed above, or to a source a finding cites. Hold if the feed needs it.`,
  ].join("\n");
}

/** The answer, checked for the things that are mechanical: shapes, links, pages. */
export function parseDecision(
  value: unknown,
  input: ManagerInput,
): { result: ManagerResult; dropped: string[] } {
  const dropped: string[] = [];
  const body = (value ?? {}) as Record<string, unknown>;
  if (body.hold === true) {
    return { result: { hold: true, reason: String(body.reason ?? "").trim() }, dropped };
  }
  if (body.hold !== false) throw new Error("the manager did not answer hold: true or false");

  const pages = new Set(input.material.pages.map((page) => page.url));
  const decisions: Decision[] = [];
  for (const item of Array.isArray(body.decisions) ? body.decisions : []) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const subject = String(row.subject ?? "").trim();
    const shape = String(row.shape ?? "").trim();
    const link = String(row.link ?? "").trim();
    const pageUrl = String(row.page_url ?? "").trim();
    if (!subject) continue;
    if (!SHAPES.has(shape)) {
      dropped.push(`${subject}: unknown shape ${shape}`);
      continue;
    }
    if (!LINKS.has(link)) {
      dropped.push(`${subject}: unknown link ${link}`);
      continue;
    }
    // A link to a page that does not exist is the one thing this can check for
    // certain; a source link is the finding's own and is checked downstream.
    if (link === "page" && !pages.has(pageUrl)) {
      dropped.push(`${subject}: no such page ${pageUrl}`);
      continue;
    }
    decisions.push({
      subject,
      reason: String(row.reason ?? "").trim(),
      shape: shape as Decision["shape"],
      link: link as Decision["link"],
      pageUrl: link === "page" ? pageUrl : "",
      from: String(row.from ?? "").trim(),
    });
    if (decisions.length >= (input.slots ?? 3)) break;
  }
  if (decisions.length === 0) {
    throw new Error("the manager proposed no usable post and did not hold");
  }
  return { result: { hold: false, decisions }, dropped };
}
