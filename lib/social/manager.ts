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
  /** The idea it carried, so a town with five posts is not five identical lines. */
  angle?: string;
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
  /** Things it can say one at a time: services, topics, rules. Not only numbers. */
  points?: string[];
  /** What each page teaches, in the page's own words. */
  teaches?: string[];
  /**
   * Photographs the site actually holds, with what each shows. Without these the
   * manager can only choose shapes that text fills, which is why every week came
   * back as prose.
   */
  photographs?: Array<{ url: string; shows: string; pageUrl: string }>;
};

export type ManagerInput = {
  /** Numbers the material can actually state, from crawled pages. */
  facts?: import("./facts").Fact[];
  feed: FeedPost[];
  queued: QueuedPost[];
  material: ManagerMaterial;
  /** How many posts the decision may propose. */
  slots?: number;
  /** The shape mix the week should reach for; a report, not a rejection. */
  targets?: string[];
  today: string;
};

export type Decision = {
  subject: string;
  /** Why this, why now, for this feed. */
  reason: string;
  shape: "reel" | "carousel" | "photo_led" | "figure" | "let_the_maker_decide";
  link: "page" | "source" | "none";
  pageUrl: string;
  /** Why this post sends nobody anywhere. Required when link is none. */
  noLinkReason: string;
  /** When it should run: a date, or the slot it belongs behind. */
  when: string;
  /** The finding or page this comes from, copied exactly. */
  from: string;
};

export type ManagerResult =
  | { hold: false; decisions: Decision[]; needs: string[] }
  | { hold: true; reason: string };

export const SYSTEM = `You run the social account for one business. You are given what it
has published, in order, with the shape each post took; what is already queued; and
the material available — research findings, the site's pages, what the business is
and who it serves.

Decide what this feed needs next. Not what could be posted: what should be, in what
order, and why. The test is what a reader who saw the last several posts would think,
and whether the next one adds something or repeats the same note in a new voice.

What its pages teach is given as steps and rules. Some of those are a real method and
some are a description of the product wearing a method's clothes — "each lamp is made
by hand" is not a step in making one. Judge which is which; a video needs a sequence
someone could follow or watch, not a list of proud sentences.

Read the business from its profile. A shape is a decision about this business, not a
house style: some businesses are photographs, some are explanations, some are one
number, some are a person talking. Do not assume a video suits anyone; a post that
suits this business beats a format that is fashionable.

A post does not have to link anywhere. Link to a page when one answers the question,
to the source when the value is the finding itself, to nothing when the post stands
alone. Never invent a page or a source. A post with no link sends nobody to the site,
so it has to say why that is right this time — "no_link_reason" is required and is
checked.

Say when each post should run: a date, or the post it belongs behind. A set of
decisions with no order is a list of ideas.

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
    "no_link_reason": "required when link is none: why this post sends nobody to the site",
    "when": "YYYY-MM-DD, or the post it should follow",
    "from": "the finding or page this comes from, copied exactly"}],
 "needs": ["optional: material that does not exist yet"]}

or {"hold": true, "reason": "one sentence, and what would change it"}.

"needs" is a list of strings, optional: what has to be written or found before a post
you would otherwise make.`;

import { canCarry } from "./facts";

const SHAPES = new Set(["reel", "carousel", "photo_led", "figure", "let_the_maker_decide"]);
const LINKS = new Set(["page", "source", "none"]);

/** The question, as text. Nothing is called; this is what a model would be asked. */
export function managerBrief(input: ManagerInput): string {
  const feed = input.feed.length
    ? input.feed
        .map((post) => `- ${post.publishedAt ?? ""} ${post.shape || "unknown"}: ${post.subject}${post.angle ? ` — ${post.angle}` : ""}${post.pageUrl ? ` (${post.pageUrl})` : ""}`)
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
  // The numbers, so a shape is chosen against material that exists. Grouped by the
  // page they came from, because a post is usually one page's facts.
  const byPage = new Map<string, import("./facts").Fact[]>();
  for (const fact of input.facts ?? []) {
    const list = byPage.get(fact.sourceUrl) ?? [];
    if (list.length < 6) list.push(fact);
    byPage.set(fact.sourceUrl, list);
  }
  const photographs = (input.material.photographs ?? []).length
    ? input.material.photographs!
        .slice(0, 12)
        .map((photo) => `- ${photo.shows || "picture"} — ${photo.url} (on ${photo.pageUrl})`)
        .join("\n")
    : "- none found";

  const facts = byPage.size
    ? [...byPage.entries()]
        .slice(0, 12)
        .map(
          ([url, list]) =>
            `- ${url}\n` +
            list
              .map((f) => `   · ${f.kind === "measure" ? "" : `[${f.kind}] `}${f.text}${f.asOf ? ` (${f.asOf.slice(0, 4)})` : ""}`)
              .join("\n"),
        )
        .join("\n")
    : "- none found";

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
    `Numbers found on those pages, so a shape is chosen against material that exists:`,
    facts,
    ``,
    `Photographs the site holds, and what each shows:`,
    photographs,
    ``,
    input.material.teaches?.length
      ? `What its pages teach:\n` + input.material.teaches.map((line) => `- ${line}`).join("\n") + "\n"
      : "",
    `Things this business can say one at a time (services, topics, rules):`,
    (input.material.points ?? []).length ? (input.material.points ?? []).slice(0, 20).map((point) => `- ${point}`).join("\n") : "- none listed",
    ``,
    `Propose ${input.slots ?? 3} posts — a week of them, and reach for this mix of shapes
where the material allows: ${(input.targets ?? ["reel", "carousel", "photo_led"]).join(", ")}. Each shape must be one the
material can carry: a figure needs a dated number, a carousel three distinct points,
a reel two facts that move or a sequence of steps and rules, a photo_led a picture of
the subject. A technique, a process or a set of rules is a video: it is the only
motion many businesses have, and it is not a lesser post. If a good post needs
material that does not exist yet, say so in "needs" rather than inventing it. Link
only to a page listed above, or to a source a finding cites. Hold only if the feed
needs silence.`,
  ].join("\n");
}

/** The answer, checked for the things that are mechanical: shapes, links, pages. */
export function parseDecision(
  value: unknown,
  input: ManagerInput,
): { result: ManagerResult; dropped: string[] } {
  const dropped: string[] = [];
  const needs: string[] = [];
  const body = (value ?? {}) as Record<string, unknown>;
  if (body.hold === true) {
    return { result: { hold: true, reason: String(body.reason ?? "").trim() }, dropped };
  }
  if (body.hold !== false) throw new Error("the manager did not answer hold: true or false");

  const pages = new Set(input.material.pages.map((page) => page.url));
  const decisions: Decision[] = [];
  for (const item of Array.isArray(body.needs) ? body.needs : []) {
    const line = String(item ?? "").trim();
    if (line) needs.push(line);
  }
  for (const item of Array.isArray(body.decisions) ? body.decisions : []) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const subject = String(row.subject ?? "").trim();
    const shape = String(row.shape ?? "").trim();
    const link = String(row.link ?? "").trim();
    const pageUrl = String(row.page_url ?? "").trim();
    const noLinkReason = String(row.no_link_reason ?? "").trim();
    const when = String(row.when ?? "").trim();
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
    // A post that sends nobody to the site has to say why, or "no link" is free.
    if (link === "none" && noLinkReason.length < 20) {
      dropped.push(`${subject}: no link and no reason for it`);
      continue;
    }
    if (!when) {
      dropped.push(`${subject}: no time or order`);
      continue;
    }
    // A shape is a promise the material has to keep. When it cannot, the post is
    // not dropped — the maker decides what can be made — but the manager is told
    // why, because "figure" chosen over prose is exactly the mistake this prevents.
    let chosenShape = shape as Decision["shape"];
    if (
      chosenShape === "let_the_maker_decide" ||
      !canCarry(chosenShape, input.facts ?? [], (input.material.photographs ?? []).length, input.material.points ?? []).ok
    ) {
      // A decision without a shape is not a decision a lane can act on. Where the
      // ideal shape cannot be built, take the best one that can, and record what
      // was given up — an open shape is how a thin week hides.
      const photos = (input.material.photographs ?? []).length;
      const verdict = canCarry(chosenShape, input.facts ?? [], photos, input.material.points ?? []);
      const fallback = (["carousel", "photo_led", "figure", "reel"] as const).find(
        (candidate) => canCarry(candidate, input.facts ?? [], photos, input.material.points ?? []).ok,
      );
      if (fallback) {
        dropped.push(`${subject}: ${chosenShape} not buildable (${verdict.reason}); using ${fallback}`);
        chosenShape = fallback;
      } else {
        // Nothing can carry it yet. The post is not dropped: it is the brief for
        // what has to exist before this week can be posted.
        needs.push(`${subject}: ${verdict.reason}`);
      }
    }
    decisions.push({
      subject,
      reason: String(row.reason ?? "").trim(),
      shape: chosenShape,
      link: link as Decision["link"],
      pageUrl: link === "page" ? pageUrl : "",
      noLinkReason,
      when,
      from: String(row.from ?? "").trim(),
    });
    if (decisions.length >= (input.slots ?? 3)) break;
  }
  // A week is read as one thing. Three posts of the same shape, or a week that sends
  // nobody to the site, is a defect whether or not each post is good: this reports
  // it rather than letting a lane execute it silently.
  const shapes = decisions.map((decision) => decision.shape);
  for (const shape of new Set(shapes)) {
    if (shapes.filter((candidate) => candidate === shape).length > Math.max(1, Math.floor(shapes.length / 2))) {
      dropped.push(`the week is ${shapes.filter((s) => s === shape).length} ${shape} posts out of ${shapes.length}: mix the shapes`);
    }
  }
  if (decisions.length > 1 && decisions.every((decision) => decision.link === "none")) {
    dropped.push("no post this week sends anyone to the site");
  }
  if (decisions.length === (input.slots ?? 3) && !decisions.some((decision) => decision.link === "page")) {
    dropped.push("the week links to the site nowhere");
  }
  // A picture post is under-used because the site's own pictures are mostly
  // described by their alt text; report it rather than forcing one.
  if ((input.material.photographs ?? []).length > 3 && !decisions.some((decision) => decision.shape === "photo_led")) {
    dropped.push(`no photo-led post this week, though ${(input.material.photographs ?? []).length} photographs were available`);
  }

  if (decisions.length < (input.slots ?? 3) && needs.length === 0) {
    dropped.push(`only ${decisions.length} of ${input.slots ?? 3} posts could be planned`);
  }
  if (decisions.length === 0) {
    throw new Error("the manager proposed no usable post and did not hold");
  }
  return { result: { hold: false, decisions, needs }, dropped };
}
